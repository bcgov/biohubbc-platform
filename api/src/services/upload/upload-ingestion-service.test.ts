import { S3Client } from '@aws-sdk/client-s3';
import chai, { expect } from 'chai';
import dayjs from 'dayjs';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { v4 } from 'uuid';
import { getMockDBConnection } from '../../__mocks__/db';
import { IDBConnection } from '../../database/db';
import { HTTP401 } from '../../errors/http-error';
import { Artifact, ArtifactStatusEnum } from '../../models/artifact';
import { ArtifactSecurity } from '../../models/artifact-security';
import { ProcessStatusStatusEnum } from '../../models/process-status';
import { SecurityStatusEnum } from '../../models/security-status';
import { Upload, UploadStatusEnum } from '../../models/upload';
import { UploadArchive } from '../../models/upload-archive';
import { ICreateSubmission, ISubmissionModel } from '../../repositories/submission-repository';
import { TeamService } from '../access-policy/team-service';
import { SubmissionService } from '../submission-service';
import { TicketService } from '../ticket-service';
import { UserService } from '../user-service';
import { ArtifactSecurityService } from './artifact-security-service';
import { ArtifactService } from './artifact-service';
import { SubmissionUploadService } from './submission-upload-service';
import { UploadArchiveService } from './upload-archive-service';
import { UploadIngestionService } from './upload-ingestion-service';
import { UploadService } from './upload-service';

chai.use(sinonChai);

/**
 * Builds the pending artifact row returned when an upload's archive artifact is inserted.
 *
 * @param {string} artifactId The inserted artifact's id.
 * @return {*}  {Artifact} The artifact record.
 */
const pendingArtifact = (artifactId: string): Artifact => ({
  artifact_id: artifactId,
  artifact_status: ArtifactStatusEnum.PENDING,
  bucket: 'test-bucket',
  object_key: `uploads/${artifactId}/archive.zip`,
  byte_size: null,
  checksum_sha256: null,
  uploaded_at: null,
  format: 'zip'
});

describe('UploadIngestionService', () => {
  let mockConnection: IDBConnection;
  let service: UploadIngestionService;

  const mockSubmission: ICreateSubmission = {
    uuid: v4(),
    system_user_id: 1,
    contributor_id: 1,
    name: 'Test Submission',
    description: 'Test Description',
    comment: 'Test Comment',
    default_blueprint_id: 7,
    series_id: null
  };

  const mockBlueprintId = 7;
  const mockHumanSubmitterSystemUserId = 42;

  beforeEach(() => {
    mockConnection = getMockDBConnection({ systemUserId: () => 1 });
    service = new UploadIngestionService(mockConnection);
    sinon.stub(SubmissionUploadService.prototype, 'resolveBlueprintIdForUpload').resolves(mockBlueprintId);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('createSubmissionArchiveUpload', () => {
    it("stores the first upload's resolved Blueprint as the new submission's default", async () => {
      const resolve = sinon.stub(SubmissionUploadService.prototype, 'resolveBlueprintIdForNewSubmission').resolves(9);
      const start = sinon.stub(service, 'startArchiveUpload').resolves({} as any);

      await service.createSubmissionArchiveUpload({
        contributorId: 3,
        bytes: 5_000_000,
        name: 'Name',
        description: 'Description',
        comment: 'Comment',
        blueprintId: 9
      });

      expect(resolve).to.have.been.calledOnceWithExactly(9);
      expect(start).to.have.been.calledOnce;
      expect(start.firstCall.args[1]).to.include({ contributor_id: 3, default_blueprint_id: 9 });
      expect(start.firstCall.args[3]).to.equal(9);
    });

    it('files the new submission in the requested series', async () => {
      sinon.stub(SubmissionUploadService.prototype, 'resolveBlueprintIdForNewSubmission').resolves(9);
      const start = sinon.stub(service, 'startArchiveUpload').resolves({} as any);

      await service.createSubmissionArchiveUpload({
        contributorId: 3,
        bytes: 5_000_000,
        name: 'Name',
        description: 'Description',
        comment: 'Comment',
        seriesId: 12
      });

      expect(start).to.have.been.calledOnce;
      expect(start.firstCall.args[1]).to.include({ contributor_id: 3, series_id: 12 });
    });

    for (const seriesId of [undefined, null]) {
      it(`files the new submission in no series when seriesId is ${seriesId}`, async () => {
        sinon.stub(SubmissionUploadService.prototype, 'resolveBlueprintIdForNewSubmission').resolves(9);
        const start = sinon.stub(service, 'startArchiveUpload').resolves({} as any);

        await service.createSubmissionArchiveUpload({
          contributorId: 3,
          bytes: 5_000_000,
          name: 'Name',
          description: 'Description',
          comment: 'Comment',
          seriesId
        });

        expect(start).to.have.been.calledOnce;
        expect(start.firstCall.args[1].series_id).to.be.null;
      });
    }

    it('does not create a submission when the requested Blueprint cannot be resolved', async () => {
      const error = new Error('Requested Blueprint is not available');
      sinon.stub(SubmissionUploadService.prototype, 'resolveBlueprintIdForNewSubmission').rejects(error);
      const start = sinon.stub(service, 'startArchiveUpload');

      try {
        await service.createSubmissionArchiveUpload({
          contributorId: 3,
          bytes: 5_000_000,
          name: 'Name',
          description: 'Description',
          comment: 'Comment',
          blueprintId: 99
        });
        expect.fail('Expected failure');
      } catch (actual) {
        expect(actual).to.equal(error);
      }
      expect(start).not.to.have.been.called;
    });
  });

  describe('startArchiveUpload', () => {
    for (const archiveFormat of [undefined, 'tar', 'tar.gz'] as const) {
      it(`creates a draft upload without a ticket and presigned URLs for ${
        archiveFormat ?? 'default tar'
      }`, async () => {
        const mockSubmissionId = 123;
        const mockUploadId = 'upload-456';
        const mockArtifactId = 'artifact-789';
        const mockUploadArchiveId = 'upload-archive-999';
        const mockS3UploadId = 's3-upload-111';
        const mockBytes = 5_000_000;

        const insertSubmissionStub = sinon
          .stub(SubmissionService.prototype, 'insertSubmissionRecord')
          .resolves({ submission_id: mockSubmissionId });
        sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
          uuid: mockSubmission.uuid
        } as ISubmissionModel);
        sinon.stub(UploadService.prototype, 'insertUpload').resolves({ upload_id: mockUploadId });
        const createTicketStub = sinon.stub(TicketService.prototype, 'createTicket');
        const insertSubmissionUploadStub = sinon
          .stub(SubmissionUploadService.prototype, 'insertSubmissionUpload')
          .resolves({ submission_upload_id: 'submission-upload-id-1' });
        sinon.stub(ArtifactService.prototype, 'insertArtifact').resolves(pendingArtifact(mockArtifactId));
        sinon
          .stub(UploadArchiveService.prototype, 'insertUploadArchive')
          .resolves({ upload_archive_id: mockUploadArchiveId });

        const mockPresigned = {
          uploadId: mockS3UploadId,
          presignedUrls: [
            { partNumber: 1, url: 'https://s3-url-1', partSizeBytes: 5_000_000 },
            { partNumber: 2, url: 'https://s3-url-2', partSizeBytes: 100_000 }
          ],
          partCount: 2
        };
        sinon.stub(UploadIngestionService.dependencies, 'generateMultipartUploadPresignedUrls').resolves(mockPresigned);

        sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: mockUploadId });

        const result = await service.startArchiveUpload(
          mockBytes,
          mockSubmission,
          [mockHumanSubmitterSystemUserId, 43],
          null,
          archiveFormat
        );
        expect(result.key).to.equal(
          `submissions/${mockSubmissionId}/uploads/${mockUploadId}.${archiveFormat ?? 'tar'}`
        );
        expect(ArtifactService.prototype.insertArtifact).to.have.been.calledWith(
          sinon.match({
            format: archiveFormat ?? 'tar',
            byte_size: mockBytes,
            object_key: result.key
          })
        );
        expect(UploadIngestionService.dependencies.generateMultipartUploadPresignedUrls).to.have.been.calledWith({
          key: result.key,
          bytes: mockBytes,
          contentType: archiveFormat === 'tar.gz' ? 'application/gzip' : 'application/x-tar'
        });
        expect(insertSubmissionStub).to.have.been.calledWith(mockSubmission, [mockHumanSubmitterSystemUserId, 43]);
        expect(createTicketStub).not.to.have.been.called;
        expect(insertSubmissionUploadStub).to.have.been.calledWith(
          sinon.match({
            submission_id: mockSubmissionId,
            upload_id: mockUploadId,
            ticket_id: null,
            status: 'draft',
            blueprint_id: mockBlueprintId,
            comment: mockSubmission.comment
          }),
          mockSubmission.system_user_id,
          [mockHumanSubmitterSystemUserId, 43]
        );
        expect(result.submissionUuid).to.equal(mockSubmission.uuid);
        expect(result.uploadId).to.equal(mockUploadId);
        expect(result.uploadArchiveId).to.equal(mockUploadArchiveId);
        expect(result.s3UploadId).to.equal(mockS3UploadId);
        expect(result.partCount).to.equal(mockPresigned.partCount);
        expect(result.presignedUrls).to.deep.equal(mockPresigned.presignedUrls);
        expect(result.presignedUrls[0].partSizeBytes).to.equal(mockPresigned.presignedUrls[0].partSizeBytes);
      });
    }

    it('should grant upload access to only the authenticated user when no submitter is provided', async () => {
      sinon.stub(SubmissionService.prototype, 'insertSubmissionRecord').resolves({ submission_id: 123 });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: mockSubmission.uuid
      } as ISubmissionModel);
      const startForSubmissionStub = sinon.stub(service, '_startArchiveUploadForSubmission').resolves({} as any);

      await service.startArchiveUpload(5_000_000, mockSubmission);

      expect(SubmissionService.prototype.insertSubmissionRecord).to.have.been.calledWith(mockSubmission, []);
      expect(startForSubmissionStub).to.have.been.calledOnceWithExactly({
        bytes: 5_000_000,
        submissionId: 123,
        submissionUuid: mockSubmission.uuid,
        submitterSystemUserIds: [],
        comment: mockSubmission.comment,
        requestedBlueprintId: undefined,
        archiveFormat: 'tar'
      });
    });

    it('should throw if submission creation fails', async () => {
      sinon
        .stub(SubmissionService.prototype, 'insertSubmissionRecord')
        .rejects(new Error('Database error: submission insert failed'));

      try {
        await service.startArchiveUpload(5_000_000, mockSubmission, [mockHumanSubmitterSystemUserId]);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('submission insert failed');
      }
    });

    it('should throw if upload creation fails', async () => {
      sinon.stub(SubmissionService.prototype, 'insertSubmissionRecord').resolves({ submission_id: 123 });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: mockSubmission.uuid
      } as ISubmissionModel);
      sinon.stub(UploadService.prototype, 'insertUpload').rejects(new Error('Database error: upload insert failed'));

      try {
        await service.startArchiveUpload(5_000_000, mockSubmission, [mockHumanSubmitterSystemUserId]);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('upload insert failed');
      }
    });

    it('should throw if artifact creation fails', async () => {
      sinon.stub(SubmissionService.prototype, 'insertSubmissionRecord').resolves({ submission_id: 123 });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: mockSubmission.uuid
      } as ISubmissionModel);
      sinon.stub(UploadService.prototype, 'insertUpload').resolves({ upload_id: 'upload-456' });
      sinon
        .stub(SubmissionUploadService.prototype, 'insertSubmissionUpload')
        .resolves({ submission_upload_id: 'submission-upload-id-1' });
      sinon
        .stub(ArtifactService.prototype, 'insertArtifact')
        .rejects(new Error('Database error: artifact insert failed'));

      try {
        await service.startArchiveUpload(5_000_000, mockSubmission, [mockHumanSubmitterSystemUserId]);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('artifact insert failed');
      }
    });

    it('should throw if presigned URL generation fails', async () => {
      sinon.stub(SubmissionService.prototype, 'insertSubmissionRecord').resolves({ submission_id: 123 });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: mockSubmission.uuid
      } as ISubmissionModel);
      sinon.stub(UploadService.prototype, 'insertUpload').resolves({ upload_id: 'upload-456' });
      sinon
        .stub(SubmissionUploadService.prototype, 'insertSubmissionUpload')
        .resolves({ submission_upload_id: 'submission-upload-id-1' });
      sinon.stub(ArtifactService.prototype, 'insertArtifact').resolves(pendingArtifact('artifact-789'));
      sinon
        .stub(UploadArchiveService.prototype, 'insertUploadArchive')
        .resolves({ upload_archive_id: 'upload-archive-999' });
      sinon
        .stub(UploadIngestionService.dependencies, 'generateMultipartUploadPresignedUrls')
        .rejects(new Error('S3 error: failed to generate presigned URLs'));

      try {
        await service.startArchiveUpload(5_000_000, mockSubmission, [mockHumanSubmitterSystemUserId]);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('presigned URLs');
      }
    });
  });

  describe('startArchiveUploadForExistingSubmissionByUuid', () => {
    const submitters = [
      { guid: '42-guid', identifier: 'jsmith', identitySource: 'IDIR' },
      { guid: '43-guid', identifier: 'adoe', identitySource: 'BCEIDBUSINESS' }
    ];
    let ensureSystemUserStub: sinon.SinonStub;
    let addTeamMembersStub: sinon.SinonStub;

    beforeEach(() => {
      sinon.stub(SubmissionService.prototype, 'assertSubmissionContributorWriteAccess').resolves();
      addTeamMembersStub = sinon.stub(TeamService.prototype, 'addTeamMembers').resolves();
      ensureSystemUserStub = sinon.stub(UserService.prototype, 'ensureSystemUser');
      ensureSystemUserStub.withArgs('42-guid', 'jsmith', 'IDIR').resolves({ system_user_id: 42 });
      ensureSystemUserStub.withArgs('43-guid', 'adoe', 'BCEIDBUSINESS').resolves({ system_user_id: 43 });
    });

    it('adds the caller and submitters to the draft upload team, and no one to the submission team or a ticket', async () => {
      const submissionUuid = mockSubmission.uuid;
      const existingSubmissionId = 456;
      const ownerSystemUserId = 99;
      const mockUploadId = 'upload-append-1';
      const mockArtifactId = 'artifact-append-1';
      const mockUploadArchiveId = 'upload-archive-append-1';
      const mockS3UploadId = 's3-append-1';
      const mockBytes = 3_000_000;

      sinon
        .stub(SubmissionService.prototype, 'getSubmissionIdByUUID')
        .resolves({ submission_id: existingSubmissionId });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: submissionUuid,
        system_user_id: ownerSystemUserId,
        comment: 'Append upload comment'
      } as ISubmissionModel);
      sinon.stub(UploadService.prototype, 'insertUpload').resolves({ upload_id: mockUploadId });
      const createTicketStub = sinon.stub(TicketService.prototype, 'createTicket');
      const insertSubmissionUploadStub = sinon
        .stub(SubmissionUploadService.prototype, 'insertSubmissionUpload')
        .resolves({ submission_upload_id: 'submission-upload-append-1' });
      sinon.stub(ArtifactService.prototype, 'insertArtifact').resolves(pendingArtifact(mockArtifactId));
      sinon
        .stub(UploadArchiveService.prototype, 'insertUploadArchive')
        .resolves({ upload_archive_id: mockUploadArchiveId });
      sinon.stub(UploadIngestionService.dependencies, 'generateMultipartUploadPresignedUrls').resolves({
        uploadId: mockS3UploadId,
        presignedUrls: [{ partNumber: 1, url: 'https://s3-url-append', partSizeBytes: mockBytes }],
        partCount: 1
      });
      sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: mockUploadId });

      // The human initiating this upload is distinct from both the authenticated contributor
      // service account and the original submission owner.
      const appendingSystemUserId = 42;

      const result = await service.startArchiveUploadForExistingSubmissionByUuid({
        bytes: mockBytes,
        archiveFormat: 'tar.gz',
        submissionUuid,
        submitters
      });

      expect(addTeamMembersStub).not.to.have.been.called;
      expect(createTicketStub).not.to.have.been.called;
      expect(insertSubmissionUploadStub).to.have.been.calledWith(
        sinon.match({
          submission_id: existingSubmissionId,
          upload_id: mockUploadId,
          ticket_id: null,
          status: 'draft',
          comment: 'Append upload comment'
        }),
        1,
        [appendingSystemUserId, 43]
      );
      expect(result.submissionUuid).to.equal(submissionUuid);
      expect(result.uploadId).to.equal(mockUploadId);
      expect(result.key).to.equal(`submissions/${existingSubmissionId}/uploads/${mockUploadId}.tar.gz`);
      expect(ArtifactService.prototype.insertArtifact).to.have.been.calledWith(sinon.match({ format: 'tar.gz' }));
      expect(UploadIngestionService.dependencies.generateMultipartUploadPresignedUrls).to.have.been.calledWith({
        key: result.key,
        bytes: mockBytes,
        contentType: 'application/gzip'
      });
    });

    it('grants append-upload access to only the authenticated user when no submitter is provided', async () => {
      const submissionUuid = mockSubmission.uuid;
      const existingSubmissionId = 456;
      const startForSubmissionStub = sinon.stub(service, '_startArchiveUploadForSubmission').resolves({} as any);

      sinon
        .stub(SubmissionService.prototype, 'getSubmissionIdByUUID')
        .resolves({ submission_id: existingSubmissionId });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: submissionUuid,
        system_user_id: 99,
        comment: null
      } as ISubmissionModel);

      await service.startArchiveUploadForExistingSubmissionByUuid({ bytes: 3_000_000, submissionUuid });

      expect(addTeamMembersStub).not.to.have.been.called;
      expect(startForSubmissionStub).to.have.been.calledOnceWithExactly({
        bytes: 3_000_000,
        submissionId: existingSubmissionId,
        submissionUuid,
        submitterSystemUserIds: [],
        comment: null,
        requestedBlueprintId: undefined,
        archiveFormat: undefined
      });
    });

    it('forwards the resolved submitters and the requested Blueprint', async () => {
      sinon.stub(SubmissionService.prototype, 'getSubmissionIdByUUID').resolves({ submission_id: 456 });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: mockSubmission.uuid,
        comment: null
      } as ISubmissionModel);
      const startForSubmissionStub = sinon.stub(service, '_startArchiveUploadForSubmission').resolves({} as any);

      await service.startArchiveUploadForExistingSubmissionByUuid({
        bytes: 3_000_000,
        submissionUuid: mockSubmission.uuid,
        submitters: [submitters[0]],
        blueprintId: 7
      });

      expect(ensureSystemUserStub).to.have.been.calledOnceWith('42-guid', 'jsmith', 'IDIR');
      expect(addTeamMembersStub).not.to.have.been.called;
      expect(startForSubmissionStub).to.have.been.calledOnceWithExactly({
        bytes: 3_000_000,
        submissionId: 456,
        submissionUuid: mockSubmission.uuid,
        submitterSystemUserIds: [42],
        comment: null,
        requestedBlueprintId: 7,
        archiveFormat: undefined
      });
    });

    it('does not add team members or start an upload when submitter resolution fails', async () => {
      sinon.stub(SubmissionService.prototype, 'getSubmissionIdByUUID').resolves({ submission_id: 456 });
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: mockSubmission.uuid
      } as ISubmissionModel);
      const error = new Error('Failed to resolve submitter');
      ensureSystemUserStub.withArgs('42-guid', 'jsmith', 'IDIR').rejects(error);
      const startForSubmissionStub = sinon.stub(service, '_startArchiveUploadForSubmission');

      try {
        await service.startArchiveUploadForExistingSubmissionByUuid({
          bytes: 3_000_000,
          submissionUuid: mockSubmission.uuid,
          submitters
        });
        expect.fail('Expected submitter resolution failure');
      } catch (error_) {
        expect(error_).to.equal(error);
      }

      expect(addTeamMembersStub).not.to.have.been.called;
      expect(startForSubmissionStub).not.to.have.been.called;
    });
  });

  describe('completeArchiveUpload', () => {
    const mockParams = {
      uploadId: 'upload-456',
      s3UploadId: 's3-upload-111',
      key: 'submissions/submission-123/uploads/upload-456.tar',
      parts: [
        { PartNumber: 1, ETag: 'etag-1' },
        { PartNumber: 2, ETag: 'etag-2' }
      ]
    };

    const mockUpload: Upload = {
      upload_id: 'upload-456',
      s3_upload_id: 's3-upload-111',
      upload_status: UploadStatusEnum.PENDING,
      record_end_date: dayjs().add(30, 'minute').toISOString(),
      create_user: 1
    };

    const mockSecurityRecords: ArtifactSecurity[] = [
      {
        artifact_security_id: 'artifact-security-1',
        artifact_id: 'artifact-1',
        security: SecurityStatusEnum.PENDING
      },
      {
        artifact_security_id: 'artifact-security-2',
        artifact_id: 'artifact-2',
        security: SecurityStatusEnum.PENDING
      }
    ];

    const mockUploadArchiveRecords: UploadArchive[] = [
      {
        upload_archive_id: 'upload-archive-1',
        archive_status: ProcessStatusStatusEnum.BLOCKED,
        artifact_id: 'artifact-1',
        upload_id: 'upload-456'
      },
      {
        upload_archive_id: 'upload-archive-2',
        archive_status: ProcessStatusStatusEnum.BLOCKED,
        artifact_id: 'artifact-2',
        upload_id: 'upload-456'
      }
    ];

    const mockSubmissionUploadId = 'submission-upload-id-1';
    const mockTicketId = '11111111-1111-1111-1111-111111111111';
    let createTicketStub: sinon.SinonStub;
    let submitDraftStub: sinon.SinonStub;

    beforeEach(() => {
      sinon
        .stub(UploadIngestionService.dependencies, 'publishMalwareScanJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon.stub(SubmissionUploadService.prototype, 'getSubmissionUploadByUploadId').resolves({
        submission_upload_id: mockSubmissionUploadId,
        submission_id: 123,
        upload_id: 'upload-456',
        status: 'draft',
        ticket_id: null
      } as any);
      sinon.stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId').resolves({
        uuid: mockSubmission.uuid
      } as ISubmissionModel);
      createTicketStub = sinon.stub(TicketService.prototype, 'createTicket').resolves({
        ticket_id: mockTicketId,
        team_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
      } as any);
      submitDraftStub = sinon.stub(SubmissionUploadService.prototype, 'submitDraftSubmissionUpload').resolves();
    });

    it('should complete upload successfully, submit the draft with a ticket, and enqueue security artifacts', async () => {
      sinon.stub(UploadService.prototype, 'getUpload').resolves(mockUpload);

      sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: 'upload-456' });

      sinon.stub(ArtifactService.prototype, 'updateArtifactsByUploadId').resolves();

      sinon.stub(ArtifactSecurityService.prototype, 'insertArtifactSecurityByUploadId').resolves(mockSecurityRecords);

      sinon.stub(UploadArchiveService.prototype, 'updateUploadArchivesByUploadId').resolves(mockUploadArchiveRecords);

      const s3ClientStub = { send: sinon.stub().resolves({ ETag: 'etag' }) };
      sinon
        .stub(UploadIngestionService.dependencies, 'getSecurityS3Client')
        .returns(s3ClientStub as unknown as S3Client);
      sinon.stub(UploadIngestionService.dependencies, 'getSecurityObjectStoreBucketName').returns('security-bucket');

      await service.completeArchiveUpload(mockParams);

      expect(createTicketStub).to.have.been.calledOnceWith({
        subject: 'New Submission',
        description: `Submission ID: 123. Submission UUID: ${mockSubmission.uuid}. Upload UUID: upload-456`,
        priority: 'medium'
      });
      expect(submitDraftStub).to.have.been.calledOnceWithExactly(mockSubmissionUploadId, mockTicketId);
      expect(createTicketStub).to.have.been.calledAfter(s3ClientStub.send);
      expect(submitDraftStub).to.have.been.calledAfter(createTicketStub);

      const publishStub = UploadIngestionService.dependencies.publishMalwareScanJob as sinon.SinonStub;
      expect(publishStub.callCount).to.equal(mockSecurityRecords.length);
      expect(publishStub.firstCall.args[1]).to.deep.equal({ artifactSecurityId: 'artifact-security-1' });
      expect(publishStub.secondCall.args[1]).to.deep.equal({ artifactSecurityId: 'artifact-security-2' });
      expect(s3ClientStub.send).to.have.been.calledOnce;
    });

    it('should throw HTTP401 and leave the upload a draft if upload s3_upload_id does not match', async () => {
      const invalidUpload = {
        ...mockUpload,
        s3_upload_id: 'wrong-s3-id'
      };
      sinon.stub(UploadService.prototype, 'getUpload').resolves(invalidUpload);

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected HTTP401 error not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(HTTP401);
        expect((err as HTTP401).message).to.equal('Access Denied');
      }

      expect(createTicketStub).not.to.have.been.called;
      expect(submitDraftStub).not.to.have.been.called;
    });

    it('should throw HTTP401 if upload is not in PENDING status', async () => {
      const invalidUpload = {
        ...mockUpload,
        upload_status: UploadStatusEnum.COMPLETED
      };
      sinon.stub(UploadService.prototype, 'getUpload').resolves(invalidUpload);

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected HTTP401 error not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(HTTP401);
        expect((err as HTTP401).message).to.equal('Access Denied');
      }
    });

    it('should throw HTTP401 if upload record_end_date has passed', async () => {
      const expiredUpload = {
        ...mockUpload,
        record_end_date: dayjs().subtract(5, 'minute').toISOString()
      };
      sinon.stub(UploadService.prototype, 'getUpload').resolves(expiredUpload);

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected HTTP401 error not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(HTTP401);
        expect((err as HTTP401).message).to.equal('Access Denied');
      }
    });

    it('should throw if upload status update fails', async () => {
      sinon.stub(UploadService.prototype, 'getUpload').resolves(mockUpload);

      sinon.stub(UploadService.prototype, 'updateUpload').rejects(new Error('Database error: upload update failed'));

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('upload update failed');
      }
    });

    it('should throw if artifact status update fails', async () => {
      sinon.stub(UploadService.prototype, 'getUpload').resolves(mockUpload);

      sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: 'upload-456' });

      sinon
        .stub(ArtifactService.prototype, 'updateArtifactsByUploadId')
        .rejects(new Error('Database error: artifact update failed'));

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('artifact update failed');
      }
    });

    it('should throw if artifact security insert fails', async () => {
      sinon.stub(UploadService.prototype, 'getUpload').resolves(mockUpload);

      sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: 'upload-456' });

      sinon.stub(ArtifactService.prototype, 'updateArtifactsByUploadId').resolves();

      sinon
        .stub(ArtifactSecurityService.prototype, 'insertArtifactSecurityByUploadId')
        .rejects(new Error('Database error: artifact security insert failed'));

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('artifact security insert failed');
      }
    });

    it('should throw if upload archive update fails', async () => {
      sinon.stub(UploadService.prototype, 'getUpload').resolves(mockUpload);

      sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: 'upload-456' });

      sinon.stub(ArtifactService.prototype, 'updateArtifactsByUploadId').resolves();

      sinon.stub(ArtifactSecurityService.prototype, 'insertArtifactSecurityByUploadId').resolves();

      sinon
        .stub(UploadArchiveService.prototype, 'updateUploadArchivesByUploadId')
        .rejects(new Error('Database error: update upload archive failed'));

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('update upload archive failed');
      }
    });

    it('should throw if S3 multipart completion fails and should NOT open a ticket or publish malware jobs', async () => {
      sinon.stub(UploadService.prototype, 'getUpload').resolves(mockUpload);

      sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: 'upload-456' });

      sinon.stub(ArtifactService.prototype, 'updateArtifactsByUploadId').resolves();

      sinon.stub(ArtifactSecurityService.prototype, 'insertArtifactSecurityByUploadId').resolves(mockSecurityRecords);

      sinon.stub(UploadArchiveService.prototype, 'updateUploadArchivesByUploadId').resolves(mockUploadArchiveRecords);

      const fakeS3Client: Pick<S3Client, 'send'> = {
        send: sinon.stub().rejects(new Error('S3 API error: Access Denied'))
      };

      sinon.stub(UploadIngestionService.dependencies, 'getSecurityS3Client').returns(fakeS3Client as S3Client);
      sinon.stub(UploadIngestionService.dependencies, 'getSecurityObjectStoreBucketName').returns('security-bucket');

      try {
        await service.completeArchiveUpload(mockParams);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.include('S3 API error');

        // Verify no ticket was opened and no malware jobs were published since S3 failed first
        expect(createTicketStub).not.to.have.been.called;
        expect(submitDraftStub).not.to.have.been.called;
        const publishStub = UploadIngestionService.dependencies.publishMalwareScanJob as sinon.SinonStub;
        expect(publishStub.called).to.be.false;
      }
    });

    describe('when publishMalwareScanJob throws', () => {
      beforeEach(() => {
        // Parent beforeEach pre-stubs publishMalwareScanJob to resolve;
        // restore that stub and re-stub to reject so the publisher throws.
        (UploadIngestionService.dependencies.publishMalwareScanJob as sinon.SinonStub).restore();
        sinon
          .stub(UploadIngestionService.dependencies, 'publishMalwareScanJob')
          .rejects(new Error('pg-boss unavailable'));
      });

      it('throws when publishMalwareScanJob throws', async () => {
        sinon.stub(UploadService.prototype, 'getUpload').resolves(mockUpload);
        sinon.stub(UploadService.prototype, 'updateUpload').resolves({ upload_id: 'upload-456' });
        sinon.stub(ArtifactService.prototype, 'updateArtifactsByUploadId').resolves();
        sinon.stub(ArtifactSecurityService.prototype, 'insertArtifactSecurityByUploadId').resolves(mockSecurityRecords);
        sinon.stub(UploadArchiveService.prototype, 'updateUploadArchivesByUploadId').resolves(mockUploadArchiveRecords);

        const s3ClientStub = { send: sinon.stub().resolves({ ETag: 'etag' }) };
        sinon
          .stub(UploadIngestionService.dependencies, 'getSecurityS3Client')
          .returns(s3ClientStub as unknown as S3Client);
        sinon.stub(UploadIngestionService.dependencies, 'getSecurityObjectStoreBucketName').returns('security-bucket');

        try {
          await service.completeArchiveUpload(mockParams);
          expect.fail('expected completeArchiveUpload to throw');
        } catch (error) {
          expect((error as Error).message).to.equal('pg-boss unavailable');
        }
      });
    });
  });
});
