import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../../__mocks__/db';
import { IDBConnection } from '../../database/db';
import { ApiConflictError, ApiGeneralError, ApiNotFoundError } from '../../errors/api-error';
import { HTTP400, HTTP409 } from '../../errors/http-error';
import { Blueprint } from '../../models/blueprint';
import { CreateSubmissionUpload, SubmissionUpload, UpdateSubmissionUpload } from '../../models/submission-upload';
import { SubmissionUploadProcessingStatus } from '../../models/submission-upload-processing-status';
import { SubmissionValidationRecord } from '../../models/submission-validation';
import { BlueprintRepository } from '../../repositories/blueprint-repository';
import { ISubmissionModel } from '../../repositories/submission-repository';
import { SubmissionUploadProcessingStatusRepository } from '../../repositories/upload/submission-upload-processing-status-repository';
import { SubmissionUploadRepository } from '../../repositories/upload/submission-upload-repository';
import { TeamService } from '../access-policy/team-service';
import { BlueprintService } from '../blueprint-service';
import { SubmissionUploadReconciliationService } from '../reconciliation/submission-upload-reconciliation-service';
import { SubmissionFeatureSecurityService } from '../submission-feature-security-service';
import { SubmissionFeatureService } from '../submission-feature-service';
import { SubmissionService } from '../submission-service';
import { SubmissionValidationService } from '../submission-validation-service';
import { SubmissionUploadService } from './submission-upload-service';

chai.use(sinonChai);

describe('SubmissionUploadService', () => {
  let mockDBConnection: IDBConnection;
  let service: SubmissionUploadService;
  const blueprintScope = { submissionId: 7, submissionUploadId: '11111111-1111-4111-8111-111111111111' };
  const blueprintUpload: SubmissionUpload = {
    submission_upload_id: blueprintScope.submissionUploadId,
    submission_id: 7,
    upload_id: '22222222-2222-4222-8222-222222222222',
    team_id: '33333333-3333-4333-8333-333333333333',
    status: 'indexed',
    decision: 'pending',
    ticket_id: '44444444-4444-4444-8444-444444444444',
    blueprint_id: 1
  };
  const blueprint: Blueprint = {
    blueprint_id: 1,
    name: 'Wildlife',
    version_number: 1,
    description: null,
    is_default: true,
    parent_blueprint_id: null,
    record_effective_date: '2026-09-01',
    record_end_date: null
  };

  beforeEach(() => {
    mockDBConnection = getMockDBConnection();
    service = new SubmissionUploadService(mockDBConnection);
    sinon
      .stub(SubmissionFeatureService.prototype, 'getActivatedSubmissionFeatureCountBySubmissionUploadId')
      .resolves(0);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('listSubmissionUploadsBySubmissionUuid', () => {
    it('lists the uploads of the submission the UUID identifies', async () => {
      const lookup = sinon.stub(SubmissionService.prototype, 'getSubmissionIdByUUID').resolves({ submission_id: 17 });
      const list = sinon.stub(SubmissionUploadRepository.prototype, 'listAdminSubmissionUploads').resolves([]);
      const count = sinon.stub(SubmissionUploadRepository.prototype, 'countAdminSubmissionUploads').resolves(0);
      const pagination = { page: 1, limit: 10, sort: 'create_date', order: 'desc' as const };

      const result = await service.listSubmissionUploadsBySubmissionUuid('submission-uuid', pagination);

      expect(lookup).to.have.been.calledOnceWithExactly('submission-uuid');
      expect(list).to.have.been.calledOnceWithExactly(17, pagination);
      expect(count).to.have.been.calledOnceWithExactly(17);
      expect(result.uploads).to.eql([]);
      expect(result.pagination.total).to.equal(0);
    });

    it("returns each upload's identifier, status, decision and creation date only", async () => {
      sinon.stub(SubmissionService.prototype, 'getSubmissionIdByUUID').resolves({ submission_id: 17 });
      sinon.stub(SubmissionUploadRepository.prototype, 'listAdminSubmissionUploads').resolves([
        {
          submission_upload_id: '11111111-1111-1111-1111-111111111111',
          upload_id: '22222222-2222-2222-2222-222222222222',
          status: 'indexed',
          decision: 'pending',
          ticket_id: '33333333-3333-3333-3333-333333333333',
          comment: 'reviewer note',
          create_date: '2026-11-27T12:00:00.000Z',
          create_user: 4,
          submitted_by_identifier: 'submitter'
        }
      ]);
      sinon.stub(SubmissionUploadRepository.prototype, 'countAdminSubmissionUploads').resolves(1);

      const result = await service.listSubmissionUploadsBySubmissionUuid('submission-uuid', { page: 1, limit: 10 });

      expect(result.uploads).to.eql([
        {
          submission_upload_id: '11111111-1111-1111-1111-111111111111',
          status: 'indexed',
          decision: 'pending',
          create_date: '2026-11-27T12:00:00.000Z'
        }
      ]);
    });

    it('lists nothing when no submission has the UUID', async () => {
      sinon
        .stub(SubmissionService.prototype, 'getSubmissionIdByUUID')
        .rejects(new ApiNotFoundError('Submission not found'));
      const list = sinon.stub(SubmissionUploadRepository.prototype, 'listAdminSubmissionUploads');

      try {
        await service.listSubmissionUploadsBySubmissionUuid('missing-uuid', {
          page: 1,
          limit: 10,
          sort: 'create_date',
          order: 'desc'
        });
        expect.fail('Expected ApiNotFoundError');
      } catch (error_) {
        expect(error_).to.be.instanceOf(ApiNotFoundError);
      }

      expect(list).not.to.have.been.called;
    });
  });

  describe('listAdminSubmissionUploads', () => {
    it('preserves totals for a requested page beyond the last upload', async () => {
      const list = sinon.stub(SubmissionUploadRepository.prototype, 'listAdminSubmissionUploads').resolves([]);
      const count = sinon.stub(SubmissionUploadRepository.prototype, 'countAdminSubmissionUploads').resolves(11);
      const pagination = { page: 3, limit: 10, sort: 'create_date', order: 'desc' as const };

      const result = await service.listAdminSubmissionUploads(17, pagination);

      expect(list).to.have.been.calledOnceWithExactly(17, pagination);
      expect(count).to.have.been.calledOnceWithExactly(17);
      expect(result).to.eql({
        uploads: [],
        pagination: {
          total: 11,
          per_page: 10,
          current_page: 3,
          last_page: 2,
          sort: 'create_date',
          order: 'desc'
        }
      });
    });

    it('returns a valid empty first page for a submission without uploads', async () => {
      sinon.stub(SubmissionUploadRepository.prototype, 'listAdminSubmissionUploads').resolves([]);
      sinon.stub(SubmissionUploadRepository.prototype, 'countAdminSubmissionUploads').resolves(0);
      const result = await service.listAdminSubmissionUploads(17, { page: 1, limit: 10 });
      expect(result.uploads).to.eql([]);
      expect(result.pagination.total).to.equal(0);
      expect(result.pagination.last_page).to.equal(1);
    });
  });

  describe('getAdminSubmissionUploadList', () => {
    it('passes the filters to the page and the count and preserves totals beyond the last page', async () => {
      const list = sinon.stub(SubmissionUploadRepository.prototype, 'getAdminSubmissionUploadList').resolves([]);
      const count = sinon.stub(SubmissionUploadRepository.prototype, 'getAdminSubmissionUploadCount').resolves(11);
      const filters = { keyword: 'moose' };
      const pagination = { page: 3, limit: 10, sort: 'create_date', order: 'desc' as const };

      const result = await service.getAdminSubmissionUploadList(filters, pagination);

      expect(list).to.have.been.calledOnceWithExactly(filters, pagination);
      expect(count).to.have.been.calledOnceWithExactly(filters);
      expect(result).to.eql({
        uploads: [],
        pagination: { total: 11, per_page: 10, current_page: 3, last_page: 2, sort: 'create_date', order: 'desc' }
      });
    });
  });

  describe('getSubmissionUpload', () => {
    it('should return a single submission_upload record', async () => {
      const fakeSubmissionUpload: SubmissionUpload = {
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      };

      const stub = sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUpload')
        .resolves(fakeSubmissionUpload);

      const result = await service.getSubmissionUpload('artifact-1');

      expect(stub).to.have.been.calledWith('artifact-1');
      expect(result).to.eql(fakeSubmissionUpload);
    });

    it('should throw an error if repository fails', async () => {
      sinon.stub(SubmissionUploadRepository.prototype, 'getSubmissionUpload').throws(new Error('DB Error'));

      try {
        await service.getSubmissionUpload('artifact-1');
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.equal('DB Error');
      }
    });
  });

  describe('getSubmissionUploadBySubmissionId', () => {
    const submissionUpload: SubmissionUpload = {
      submission_upload_id: 'artifact-1',
      submission_id: 17,
      upload_id: 'upload-1',
      team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      status: 'uploaded',
      decision: 'pending',
      ticket_id: '11111111-1111-1111-1111-111111111111',
      blueprint_id: 1
    };

    it('returns an upload belonging to the submission ID', async () => {
      const getSubmissionUploadStub = sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .resolves(submissionUpload);

      expect(await service.getSubmissionUploadBySubmissionId(17, 'artifact-1')).to.eql(submissionUpload);
      expect(getSubmissionUploadStub).to.have.been.calledOnceWith(17, 'artifact-1');
    });

    it('throws when the repository cannot find a matching submission upload', async () => {
      sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .rejects(new ApiNotFoundError('Submission upload not found'));

      try {
        await service.getSubmissionUploadBySubmissionId(18, 'artifact-1');
        expect.fail('Expected ApiNotFoundError');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }
    });
  });

  describe('getSubmissionUploadWithLock', () => {
    it('should return a single submission_upload record', async () => {
      const stub = sinon.stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 123,
        upload_id: 'upload-1',
        team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });

      const result = await service.getSubmissionUploadWithLock('artifact-1');

      expect(stub).to.have.been.calledWith('artifact-1');
      expect(result).to.deep.equal({
        submission_upload_id: 'artifact-1',
        submission_id: 123,
        upload_id: 'upload-1',
        team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
    });

    it('should throw an error if repository fails', async () => {
      sinon.stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadWithLock').throws(new Error('Query failed'));

      try {
        await service.getSubmissionUploadWithLock('artifact-1');
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.equal('Query failed');
      }
    });
  });

  describe('getSubmissionUploadsBySubmissionId', () => {
    it('should return all submission_upload records', async () => {
      const mockSubmissionId = 1;
      const fakeSubmissionUploads: SubmissionUpload[] = [
        {
          submission_upload_id: 'artifact-1',
          submission_id: mockSubmissionId,
          upload_id: 'upload-1',
          team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          status: 'uploaded',
          decision: 'pending',
          ticket_id: '11111111-1111-1111-1111-111111111111',
          blueprint_id: 1
        },
        {
          submission_upload_id: 'artifact-2',
          submission_id: mockSubmissionId,
          upload_id: 'upload-2',
          team_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
          status: 'uploaded',
          decision: 'pending',
          ticket_id: '22222222-2222-2222-2222-222222222222',
          blueprint_id: 1
        }
      ];

      const stub = sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadsBySubmissionId')
        .resolves(fakeSubmissionUploads);

      const result = await service.getSubmissionUploadsBySubmissionId(mockSubmissionId);

      expect(stub).to.have.been.calledWith();
      expect(result).to.eql(fakeSubmissionUploads);
    });

    it('should throw an error if repository fails', async () => {
      sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadsBySubmissionId')
        .throws(new Error('DB Error'));

      try {
        await service.getSubmissionUploadsBySubmissionId(1);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.equal('DB Error');
      }
    });
  });

  describe('insertSubmissionUpload', () => {
    it('should insert a new submission_upload record and return its ID', async () => {
      const fakeInput: CreateSubmissionUpload = {
        submission_id: 1,
        upload_id: 'upload-1',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        status: 'uploaded',
        blueprint_id: 7
      };

      const createTeam = sinon.stub(TeamService.prototype, 'createTeam').resolves({
        team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        name: 'Submission Upload Team upload-1',
        description: null,
        member_count: 1
      });
      const stub = sinon
        .stub(SubmissionUploadRepository.prototype, 'insertSubmissionUpload')
        .resolves({ submission_upload_id: 'artifact-new' });
      const setLockTimeout = sinon.spy(SubmissionUploadRepository.prototype, 'setSubmissionUploadLockTimeout');
      const lockUploads = sinon
        .stub(SubmissionUploadRepository.prototype, 'lockSubmissionUploadsForSubmissionId')
        .resolves();
      const lockSubmission = sinon
        .stub(SubmissionService.prototype, 'lockSubmissionFeatureStateForSubmissionId')
        .resolves();
      const insertProcessingStatus = sinon
        .stub(SubmissionUploadProcessingStatusRepository.prototype, 'insertSubmissionUploadProcessingStatus')
        .resolves(buildProcessingStatus('artifact-new', 'uploaded'));

      const result = await service.insertSubmissionUpload(fakeInput, 2, [2]);

      expect(createTeam).to.have.been.calledOnceWith(
        sinon.match({
          system_user_ids: [2]
        })
      );
      expect(stub).to.have.been.calledWith({
        ...fakeInput,
        team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
      });
      expect(lockUploads).to.have.been.calledOnceWith(1);
      expect(lockSubmission).to.have.been.calledOnceWith(1);
      expect(setLockTimeout).to.have.been.calledBefore(lockUploads);
      expect(lockUploads).to.have.been.calledBefore(lockSubmission);
      expect(insertProcessingStatus).to.have.been.calledOnceWith('artifact-new', 'uploaded');
      expect(stub).to.have.been.calledBefore(insertProcessingStatus);
      expect(result).to.eql({ submission_upload_id: 'artifact-new' });
    });

    it('should throw an error if repository fails', async () => {
      const fakeInput: CreateSubmissionUpload = {
        submission_id: 1,
        upload_id: 'upload-1',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        status: 'uploaded',
        blueprint_id: 7
      };

      sinon.stub(TeamService.prototype, 'createTeam').resolves({
        team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        name: 'Submission Upload Team upload-1',
        description: null,
        member_count: 0
      });
      sinon.stub(SubmissionUploadRepository.prototype, 'lockSubmissionUploadsForSubmissionId').resolves();
      sinon.stub(SubmissionService.prototype, 'lockSubmissionFeatureStateForSubmissionId').resolves();
      sinon.stub(SubmissionUploadRepository.prototype, 'insertSubmissionUpload').throws(new Error('Insert failed'));

      try {
        await service.insertSubmissionUpload(fakeInput, 2);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.equal('Insert failed');
      }
    });
  });

  describe('applySubmissionUploadApproval', () => {
    it('waits for the upload row without the limit a request has', async () => {
      const setLockTimeout = sinon.spy(SubmissionUploadRepository.prototype, 'setSubmissionUploadLockTimeout');
      const lockUpload = sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadWithLock')
        .resolves(blueprintUpload);

      await service.applySubmissionUploadApproval(blueprintUpload.submission_upload_id);

      expect(lockUpload).to.have.been.calledOnce;
      expect(setLockTimeout).not.to.have.been.called;
    });

    it('activates nothing when the rules of the published features cannot be copied', async () => {
      const approving: SubmissionUpload = { ...blueprintUpload, decision: 'approving' };
      sinon.stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadWithLock').resolves(approving);
      sinon
        .stub(SubmissionValidationService.prototype, 'getSubmissionValidationBySubmissionUploadId')
        .resolves({ status: 'completed' } as SubmissionValidationRecord);
      sinon.stub(SubmissionService.prototype, 'lockSubmissionFeatureStateForSubmissionId').resolves();
      sinon
        .stub(SubmissionFeatureSecurityService.prototype, 'copySubmissionFeatureSecurityToSuccessors')
        .rejects(new ApiConflictError('Security rules cannot be copied'));
      const activate = sinon.stub(
        SubmissionUploadReconciliationService.prototype,
        'activateSubmissionUploadReconciliation'
      );
      const decide = sinon.stub(SubmissionUploadRepository.prototype, 'updateSubmissionUploadDecision');

      try {
        await service.applySubmissionUploadApproval(approving.submission_upload_id);
        expect.fail('Expected ApiConflictError');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
      }

      expect(activate).not.to.have.been.called;
      expect(decide).not.to.have.been.called;
    });
  });

  describe('resolveBlueprintIdForNewSubmission', () => {
    it('uses a supplied blueprint_id when it is available', async () => {
      sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(5);
      const defaultStub = sinon.stub(BlueprintRepository.prototype, 'findDefaultBlueprintId');

      const result = await service.resolveBlueprintIdForNewSubmission(5);

      expect(result).to.equal(5);
      expect(defaultStub).not.to.have.been.called;
    });

    it('throws HTTP400 when a supplied blueprint_id is not available', async () => {
      sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(null);

      try {
        await service.resolveBlueprintIdForNewSubmission(999);
        expect.fail('Expected HTTP400');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP400);
      }
    });

    it('falls back to the system default Blueprint when none is supplied', async () => {
      sinon.stub(BlueprintRepository.prototype, 'findDefaultBlueprintId').resolves(1);

      expect(await service.resolveBlueprintIdForNewSubmission()).to.equal(1);
    });

    it('throws when none is supplied and no system default Blueprint exists', async () => {
      sinon.stub(BlueprintRepository.prototype, 'findDefaultBlueprintId').resolves(null);

      try {
        await service.resolveBlueprintIdForNewSubmission(null);
        expect.fail('Expected ApiGeneralError');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiGeneralError);
      }
    });
  });

  describe('resolveBlueprintIdForUpload', () => {
    it('uses a supplied blueprint_id that is available but is not the submission default', async () => {
      sinon
        .stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ default_blueprint_id: 3 } as ISubmissionModel);
      const activeStub = sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(5);
      const defaultStub = sinon.stub(SubmissionService.prototype, 'findSubmissionDefaultBlueprintId');

      const result = await service.resolveBlueprintIdForUpload(1, 5);

      expect(result).to.equal(5);
      expect(activeStub).to.have.been.calledOnceWith(5);
      expect(defaultStub).not.to.have.been.called;
    });

    it('accepts a supplied blueprint_id that is the submission default without checking its availability', async () => {
      const submissionStub = sinon
        .stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ default_blueprint_id: 3 } as ISubmissionModel);
      const activeStub = sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(null);

      const result = await service.resolveBlueprintIdForUpload(1, 3);

      expect(result).to.equal(3);
      expect(submissionStub).to.have.been.calledOnceWithExactly(1);
      expect(activeStub).not.to.have.been.called;
    });

    it('throws HTTP400 when a supplied blueprint_id is neither the submission default nor available', async () => {
      sinon
        .stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ default_blueprint_id: 3 } as ISubmissionModel);
      sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(null);

      try {
        await service.resolveBlueprintIdForUpload(1, 999);
        expect.fail('Expected HTTP400');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP400);
      }
    });

    it('does not treat a missing submission default as matching an unavailable blueprint_id', async () => {
      sinon
        .stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ default_blueprint_id: null } as ISubmissionModel);
      sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(null);

      try {
        await service.resolveBlueprintIdForUpload(1, 999);
        expect.fail('Expected HTTP400');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP400);
      }
    });

    it('uses the submission default Blueprint without checking its availability when none is supplied', async () => {
      const defaultStub = sinon.stub(SubmissionService.prototype, 'findSubmissionDefaultBlueprintId').resolves(3);
      const activeStub = sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById');

      const result = await service.resolveBlueprintIdForUpload(1);

      expect(result).to.equal(3);
      expect(defaultStub).to.have.been.calledOnceWithExactly(1);
      expect(activeStub).not.to.have.been.called;
    });

    it('throws when neither the submission nor the system has a default Blueprint', async () => {
      sinon.stub(SubmissionService.prototype, 'findSubmissionDefaultBlueprintId').resolves(null);

      try {
        await service.resolveBlueprintIdForUpload(1, null);
        expect.fail('Expected ApiGeneralError');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiGeneralError);
      }
    });
  });

  describe('updateSubmissionUpload', () => {
    it('should update an existing submission_upload record and return its ID', async () => {
      const fakeInput: UpdateSubmissionUpload = {
        submission_id: 2,
        upload_id: 'upload-2',
        ticket_id: '22222222-2222-2222-2222-222222222222'
      };

      const stub = sinon
        .stub(SubmissionUploadRepository.prototype, 'updateSubmissionUpload')
        .resolves({ submission_upload_id: 'artifact-1' });
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });

      const result = await service.updateSubmissionUpload('artifact-1', fakeInput);

      expect(stub).to.have.been.calledWith('artifact-1', fakeInput);
      expect(result).to.eql({ submission_upload_id: 'artifact-1' });
    });

    it('should throw an error if repository fails', async () => {
      const fakeInput: UpdateSubmissionUpload = {
        submission_id: 2,
        upload_id: 'upload-2',
        ticket_id: '22222222-2222-2222-2222-222222222222'
      };

      sinon.stub(SubmissionUploadRepository.prototype, 'updateSubmissionUpload').throws(new Error('Update failed'));
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });

      try {
        await service.updateSubmissionUpload('artifact-1', fakeInput);
        expect.fail('Expected error not thrown');
      } catch (err) {
        expect((err as Error).message).to.equal('Update failed');
      }
    });

    it('rejects updates after the upload has been approved', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'indexed',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
      const guard = SubmissionFeatureService.prototype
        .getActivatedSubmissionFeatureCountBySubmissionUploadId as sinon.SinonStub;
      guard.resolves(1);
      const update = sinon.stub(SubmissionUploadRepository.prototype, 'updateSubmissionUpload');

      try {
        await service.updateSubmissionUpload('artifact-1', { ticket_id: '22222222-2222-2222-2222-222222222222' });
        expect.fail('Expected HTTP409');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP409);
      }
      expect(update).not.to.have.been.called;
    });
  });

  describe('getSubmissionUploadBlueprint', () => {
    it('returns the blueprint of an upload belonging to the submission, even when retired', async () => {
      const retiredBlueprint = { ...blueprint, record_end_date: '2026-10-01' };
      const getUpload = sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .resolves(blueprintUpload);
      const getBlueprint = sinon.stub(BlueprintService.prototype, 'getBlueprint').resolves(retiredBlueprint);

      const result = await service.getSubmissionUploadBlueprint(blueprintScope);

      expect(getUpload).to.have.been.calledOnceWithExactly(7, blueprintScope.submissionUploadId);
      expect(getBlueprint).to.have.been.calledOnceWithExactly(1);
      expect(result).to.equal(retiredBlueprint);
    });

    it('does not read a blueprint for an upload outside the submission', async () => {
      sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .rejects(new ApiNotFoundError('Submission upload not found'));
      const getBlueprint = sinon.stub(BlueprintService.prototype, 'getBlueprint');

      try {
        await service.getSubmissionUploadBlueprint(blueprintScope);
        expect.fail('Expected ApiNotFoundError');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }
      expect(getBlueprint).not.to.have.been.called;
    });
  });

  describe('deleteSubmissionUpload', () => {
    const submissionId = '11111111-1111-1111-1111-111111111111';
    const submissionUploadId = '22222222-2222-2222-2222-222222222222';
    const teamId = '33333333-3333-3333-3333-333333333333';

    beforeEach(() => {
      sinon.stub(service.submissionService, 'assertSubmissionContributorWriteAccess').resolves();
      sinon.stub(service, 'getSubmissionUploadBySubmissionUuid').resolves({
        submission_upload_id: submissionUploadId,
        submission_id: 1,
        upload_id: '44444444-4444-4444-4444-444444444444',
        team_id: teamId,
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '55555555-5555-5555-5555-555555555555',
        blueprint_id: 1,
        comment: null
      });
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: submissionUploadId,
        submission_id: 1,
        upload_id: '44444444-4444-4444-4444-444444444444',
        team_id: teamId,
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '55555555-5555-5555-5555-555555555555',
        blueprint_id: 1,
        comment: null
      });
    });

    it('soft-deletes a pending upload and retires its team without touching its decision', async () => {
      const deleteUploadStub = sinon.stub(SubmissionUploadRepository.prototype, 'deleteSubmissionUpload').resolves();
      const decisionStub = sinon.stub(SubmissionUploadRepository.prototype, 'updateSubmissionUploadDecision');
      const deleteTeamStub = sinon.stub(TeamService.prototype, 'deleteTeam').resolves();

      await service.deleteSubmissionUpload(submissionId, submissionUploadId);

      expect(service.getSubmissionUploadBySubmissionUuid).to.have.been.calledOnceWith(submissionId, submissionUploadId);
      expect(service.getSubmissionUploadWithLock).to.have.been.calledOnceWith(submissionUploadId);
      expect(service.getSubmissionUploadWithLock).to.have.been.calledBefore(deleteUploadStub);
      expect(deleteUploadStub).to.have.been.calledOnceWith(submissionUploadId);
      expect(decisionStub).not.to.have.been.called;
      expect(deleteTeamStub).to.have.been.calledOnceWith(teamId);
    });

    it('rejects a reviewed upload without deleting the upload or its team', async () => {
      (service.getSubmissionUploadWithLock as sinon.SinonStub).resolves(
        buildUpload('indexed', { submission_upload_id: submissionUploadId, team_id: teamId, decision: 'approved' })
      );
      const deleteUploadStub = sinon.stub(SubmissionUploadRepository.prototype, 'deleteSubmissionUpload');
      const deleteTeamStub = sinon.stub(TeamService.prototype, 'deleteTeam');

      try {
        await service.deleteSubmissionUpload(submissionId, submissionUploadId);
        expect.fail('Expected HTTP409');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP409);
        expect(deleteUploadStub).not.to.have.been.called;
        expect(deleteTeamStub).not.to.have.been.called;
      }
    });

    it('checks the decision on the locked row, not the earlier ownership read', async () => {
      (service.getSubmissionUploadBySubmissionUuid as sinon.SinonStub).resolves(
        buildUpload('indexed', { submission_upload_id: submissionUploadId, team_id: teamId, decision: 'pending' })
      );
      (service.getSubmissionUploadWithLock as sinon.SinonStub).resolves(
        buildUpload('indexed', { submission_upload_id: submissionUploadId, team_id: teamId, decision: 'approved' })
      );
      const deleteUploadStub = sinon.stub(SubmissionUploadRepository.prototype, 'deleteSubmissionUpload');
      const deleteTeamStub = sinon.stub(TeamService.prototype, 'deleteTeam');

      try {
        await service.deleteSubmissionUpload(submissionId, submissionUploadId);
        expect.fail('Expected HTTP409');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP409);
      }

      expect(deleteUploadStub).not.to.have.been.called;
      expect(deleteTeamStub).not.to.have.been.called;
    });

    it('rejects deletion when the upload has activated features', async () => {
      const guard = SubmissionFeatureService.prototype
        .getActivatedSubmissionFeatureCountBySubmissionUploadId as sinon.SinonStub;
      guard.resolves(1);
      const deleteUpload = sinon.stub(SubmissionUploadRepository.prototype, 'deleteSubmissionUpload');

      try {
        await service.deleteSubmissionUpload(submissionId, submissionUploadId);
        expect.fail('Expected HTTP409');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP409);
      }
      expect(deleteUpload).not.to.have.been.called;
    });
  });

  describe('soft delete immutability', () => {
    it('guards a single upload before soft deletion', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
      const remove = sinon.stub(SubmissionUploadRepository.prototype, 'softDeleteSubmissionUpload').resolves();

      await service.softDeleteSubmissionUpload('artifact-1');

      expect(remove).to.have.been.calledOnceWith('artifact-1');
    });

    it('locks and guards every upload before bulk soft deletion', async () => {
      const lock = sinon.stub(SubmissionUploadRepository.prototype, 'lockSubmissionUploadsForSubmissionId').resolves();
      const bulkGuard = sinon
        .stub(SubmissionFeatureService.prototype, 'getActivatedSubmissionFeatureCountBySubmissionId')
        .resolves(0);
      const remove = sinon
        .stub(SubmissionUploadRepository.prototype, 'softDeleteSubmissionUploadsBySubmissionId')
        .resolves(2);

      expect(await service.softDeleteSubmissionUploadsBySubmissionId(1)).to.equal(2);
      expect(lock).to.have.been.calledOnceWith(1);
      expect(bulkGuard).to.have.been.calledOnceWith(1);
      expect(remove).to.have.been.calledOnceWith(1);
    });
  });

  describe('findSubmissionUploadProcessingStatusHistory', () => {
    it('resolves ownership and history in one query and returns the history items', async () => {
      const findStub = sinon
        .stub(SubmissionUploadProcessingStatusRepository.prototype, 'findSubmissionUploadProcessingStatusHistory')
        .resolves([
          {
            submission_upload_id: 'artifact-1',
            submission_upload_status_id: 1,
            status: 'uploaded',
            create_date: '2026-09-03T00:00:00.000Z'
          },
          {
            submission_upload_id: 'artifact-1',
            submission_upload_status_id: 2,
            status: 'ingesting',
            create_date: '2026-09-03T00:01:00.000Z'
          }
        ]);

      const result = await service.findSubmissionUploadProcessingStatusHistory(17, 'artifact-1');

      expect(findStub).to.have.been.calledOnceWith(17, 'artifact-1');
      expect(result).to.eql([
        {
          submission_upload_status_id: 1,
          submission_upload_id: 'artifact-1',
          status: 'uploaded',
          create_date: '2026-09-03T00:00:00.000Z'
        },
        {
          submission_upload_status_id: 2,
          submission_upload_id: 'artifact-1',
          status: 'ingesting',
          create_date: '2026-09-03T00:01:00.000Z'
        }
      ]);
    });

    it('returns an empty history for an upload in the submission that has no processing rows', async () => {
      sinon
        .stub(SubmissionUploadProcessingStatusRepository.prototype, 'findSubmissionUploadProcessingStatusHistory')
        .resolves([
          { submission_upload_id: 'artifact-1', submission_upload_status_id: null, status: null, create_date: null }
        ]);

      const result = await service.findSubmissionUploadProcessingStatusHistory(17, 'artifact-1');

      expect(result).to.eql([]);
    });

    it('throws ApiNotFoundError when the upload is not in the submission', async () => {
      sinon
        .stub(SubmissionUploadProcessingStatusRepository.prototype, 'findSubmissionUploadProcessingStatusHistory')
        .resolves([]);

      try {
        await service.findSubmissionUploadProcessingStatusHistory(17, 'artifact-1');
        expect.fail('Expected ApiNotFoundError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiNotFoundError);
      }
    });
  });

  describe('transitionSubmissionUploadStatus', () => {
    it('ends superseded rows, updates the current status and inserts the history row in that order', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('reconciled'));
      const { endStub, updateStub, insertStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadStatus('artifact-1', 'indexing', ['reconciled']);

      expect(endStub).to.have.been.calledOnceWith('artifact-1', ['indexing', 'indexed', 'invalid', 'failed']);
      expect(updateStub).to.have.been.calledOnceWith('artifact-1', 'indexing');
      expect(insertStub).to.have.been.calledOnceWith('artifact-1', 'indexing');
      expect(endStub).to.have.been.calledBefore(updateStub);
      expect(updateStub).to.have.been.calledBefore(insertStub);
    });

    it('restarting from an earlier stage ends that stage, every later stage and the failure outcomes', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('failed'));
      const { endStub, insertStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadStatus('artifact-1', 'ingesting', ['failed']);

      expect(endStub).to.have.been.calledOnceWith('artifact-1', [
        'ingesting',
        'ingested',
        'reconciled',
        'promoted',
        'indexing',
        'indexed',
        'invalid',
        'failed'
      ]);
      expect(insertStub).to.have.been.calledOnceWith('artifact-1', 'ingesting');
    });

    it('writes nothing when the requested status equals the current status', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('ingesting'));
      const { endStub, updateStub, insertStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadStatus('artifact-1', 'ingesting', ['uploaded']);

      expect(endStub).not.to.have.been.called;
      expect(updateStub).not.to.have.been.called;
      expect(insertStub).not.to.have.been.called;
    });

    it('throws ApiConflictError and writes nothing when current status is not in the allowed set', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('indexed'));
      const { endStub, updateStub, insertStub } = stubTransitionWrites();

      try {
        await service.transitionSubmissionUploadStatus('artifact-1', 'ingesting', ['uploaded', 'ingesting']);
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }

      expect(endStub).not.to.have.been.called;
      expect(updateStub).not.to.have.been.called;
      expect(insertStub).not.to.have.been.called;
    });
  });

  describe('submitDraftSubmissionUpload', () => {
    const ticketId = '22222222-2222-2222-2222-222222222222';

    it('attaches the ticket before moving the draft to uploaded', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('draft', { ticket_id: null }));
      const ticketStub = sinon
        .stub(SubmissionUploadRepository.prototype, 'updateSubmissionUpload')
        .resolves({ submission_upload_id: 'artifact-1' });
      const { updateStub, insertStub } = stubTransitionWrites();

      await service.submitDraftSubmissionUpload('artifact-1', ticketId);

      expect(ticketStub).to.have.been.calledOnceWithExactly('artifact-1', { ticket_id: ticketId });
      expect(updateStub).to.have.been.calledOnceWithExactly('artifact-1', 'uploaded');
      expect(insertStub).to.have.been.calledOnceWithExactly('artifact-1', 'uploaded');
      expect(updateStub).to.have.been.calledAfter(ticketStub);
    });

    it('throws ApiConflictError and writes nothing when the upload is not a draft', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('uploaded'));
      const ticketStub = sinon.stub(SubmissionUploadRepository.prototype, 'updateSubmissionUpload');
      const { updateStub, insertStub } = stubTransitionWrites();

      try {
        await service.submitDraftSubmissionUpload('artifact-1', ticketId);
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }

      expect(ticketStub).not.to.have.been.called;
      expect(updateStub).not.to.have.been.called;
      expect(insertStub).not.to.have.been.called;
    });
  });

  describe('transitionSubmissionUploadToIngesting', () => {
    it('updates status from uploaded to ingesting', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('uploaded'));
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToIngesting('artifact-1');

      expect(updateStub).to.have.been.calledWith('artifact-1', 'ingesting');
    });

    it('does not update when already ingesting', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('ingesting'));
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToIngesting('artifact-1');

      expect(updateStub).not.to.have.been.called;
    });

    it('throws ApiConflictError from a later stage', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('ingested'));
      stubTransitionWrites();

      try {
        await service.transitionSubmissionUploadToIngesting('artifact-1');
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }
    });
  });

  describe('transitionSubmissionUploadToInvalid', () => {
    it('updates status from any non-terminal stage to invalid and ends only a prior invalid row', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('promoted'));
      const { endStub, updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToInvalid('artifact-1');

      expect(endStub).to.have.been.calledOnceWith('artifact-1', ['invalid']);
      expect(updateStub).to.have.been.calledWith('artifact-1', 'invalid');
    });

    it('throws ApiConflictError from indexed', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('indexed'));
      stubTransitionWrites();

      try {
        await service.transitionSubmissionUploadToInvalid('artifact-1');
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }
    });
  });

  describe('transitionSubmissionUploadToFailed', () => {
    it('updates status from any non-terminal stage to failed', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('ingested'));
      const { endStub, updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToFailed('artifact-1');

      expect(endStub).to.have.been.calledOnceWith('artifact-1', ['failed']);
      expect(updateStub).to.have.been.calledWith('artifact-1', 'failed');
    });

    it('does not update when already failed', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('failed'));
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToFailed('artifact-1');

      expect(updateStub).not.to.have.been.called;
    });

    it('throws ApiConflictError from invalid', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves(buildUpload('invalid'));
      stubTransitionWrites();

      try {
        await service.transitionSubmissionUploadToFailed('artifact-1');
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }
    });
  });

  describe('transitionSubmissionUploadToIngested', () => {
    it('updates status from ingesting to ingested', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'ingesting',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToIngested('artifact-1');
      expect(updateStub).to.have.been.calledWith('artifact-1', 'ingested');
    });

    it('throws ApiConflictError from invalid source state', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'indexed',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });

      try {
        await service.transitionSubmissionUploadToIngested('artifact-1');
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }
    });
  });

  describe('transitionSubmissionUploadToIndexing', () => {
    it('updates status from reconciled to indexing', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'reconciled',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToIndexing('artifact-1');
      expect(updateStub).to.have.been.calledWith('artifact-1', 'indexing');
    });

    it('does not update when already indexing', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'indexing',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToIndexing('artifact-1');
      expect(updateStub).not.to.have.been.called;
    });

    it('throws ApiConflictError from invalid source state', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'uploaded',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });

      try {
        await service.transitionSubmissionUploadToIndexing('artifact-1');
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }
    });
  });

  describe('transitionSubmissionUploadToIndexed', () => {
    it('updates status from indexing to indexed', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'indexing',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToIndexed('artifact-1');
      expect(updateStub).to.have.been.calledWith('artifact-1', 'indexed');
    });

    it('does not update when already indexed', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'indexed',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });
      const { updateStub } = stubTransitionWrites();

      await service.transitionSubmissionUploadToIndexed('artifact-1');
      expect(updateStub).not.to.have.been.called;
    });

    it('throws ApiConflictError from invalid source state', async () => {
      sinon.stub(service, 'getSubmissionUploadWithLock').resolves({
        submission_upload_id: 'artifact-1',
        submission_id: 1,
        upload_id: 'upload-1',
        team_id: '44444444-4444-4444-4444-444444444444',
        status: 'ingested',
        decision: 'pending',
        ticket_id: '11111111-1111-1111-1111-111111111111',
        blueprint_id: 1
      });

      try {
        await service.transitionSubmissionUploadToIndexed('artifact-1');
        expect.fail('Expected ApiConflictError not thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiConflictError);
      }
    });
  });

  describe('reindexSubmissionUpload', () => {
    const scope = { submissionId: 1, submissionUploadId: 'artifact-1' };

    /**
     * Stub the reads and writes a re-index makes, returning the given upload for both the unlocked and locked reads.
     *
     * @param {SubmissionUpload} upload Upload returned by the reads.
     * @returns Stubs for the reads, writes and queue publication.
     */
    const stubReindex = (upload: SubmissionUpload) => ({
      getStub: sinon.stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId').resolves(upload),
      lockStub: sinon.stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadWithLock').resolves(upload),
      blueprintStub: sinon.stub(SubmissionUploadRepository.prototype, 'updateSubmissionUploadBlueprint').resolves(),
      publishStub: sinon
        .stub(SubmissionUploadService.dependencies, 'publishIndexSubmissionFeaturesJob')
        .resolves({ status: 'published', jobId: 'job-1' }),
      ...stubTransitionWrites()
    });

    /**
     * Assert that a re-index is rejected with HTTP409 before anything is written or queued.
     *
     * @param {ReturnType<typeof stubReindex>} stubs Stubs returned by `stubReindex`.
     * @returns {Promise<void>} Resolves after the rejection is asserted.
     */
    const expectRejected = async (stubs: ReturnType<typeof stubReindex>): Promise<void> => {
      try {
        await service.reindexSubmissionUpload(scope, 1);
        expect.fail('Expected HTTP409 not thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP409);
      }

      expect(stubs.blueprintStub).not.to.have.been.called;
      expect(stubs.updateStub).not.to.have.been.called;
      expect(stubs.publishStub).not.to.have.been.called;
    };

    for (const status of ['indexed', 'invalid'] as const) {
      it(`returns an ${status} upload to reconciled and queues indexing with its current blueprint`, async () => {
        const stubs = stubReindex(buildUpload(status));
        const resolveStub = sinon.stub(service, 'resolveBlueprintIdForUpload');

        await service.reindexSubmissionUpload(scope, 1);

        expect(resolveStub).not.to.have.been.called;
        expect(stubs.blueprintStub).not.to.have.been.called;
        expect(stubs.updateStub).to.have.been.calledOnceWith('artifact-1', 'reconciled');
        expect(stubs.publishStub).to.have.been.calledOnceWith(mockDBConnection, { submissionUploadId: 'artifact-1' });
        expect(stubs.updateStub).to.have.been.calledBefore(stubs.publishStub);
      });
    }

    it('validates and stores a different blueprint before queueing indexing', async () => {
      const stubs = stubReindex(buildUpload('indexed'));
      const resolveStub = sinon.stub(service, 'resolveBlueprintIdForUpload').resolves(5);

      await service.reindexSubmissionUpload(scope, 5);

      expect(resolveStub).to.have.been.calledOnceWith(1, 5);
      expect(stubs.blueprintStub).to.have.been.calledOnceWith('artifact-1', 5);
      expect(stubs.blueprintStub).to.have.been.calledBefore(stubs.publishStub);
    });

    it('rejects an unusable blueprint without changing the upload', async () => {
      const stubs = stubReindex(buildUpload('indexed'));
      sinon.stub(service, 'resolveBlueprintIdForUpload').rejects(new HTTP400('Requested Blueprint is not available'));

      try {
        await service.reindexSubmissionUpload(scope, 5);
        expect.fail('Expected HTTP400 not thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP400);
      }

      expect(stubs.blueprintStub).not.to.have.been.called;
      expect(stubs.updateStub).not.to.have.been.called;
      expect(stubs.publishStub).not.to.have.been.called;
    });

    it('rejects an upload that is still processing without waiting for its row lock', async () => {
      const stubs = stubReindex(buildUpload('indexing'));

      await expectRejected(stubs);

      expect(stubs.lockStub).not.to.have.been.called;
    });

    for (const decision of ['approved', 'denied'] as const) {
      it(`rejects an upload that was ${decision}`, async () => {
        const stubs = stubReindex(buildUpload('indexed', { decision }));

        await expectRejected(stubs);
      });
    }

    it('rejects a superseded upload', async () => {
      const stubs = stubReindex(buildUpload('indexed', { successor_submission_upload_id: 'artifact-2' }));

      await expectRejected(stubs);
    });

    it('rejects an upload with activated features', async () => {
      const stubs = stubReindex(buildUpload('indexed'));
      (
        SubmissionFeatureService.prototype.getActivatedSubmissionFeatureCountBySubmissionUploadId as sinon.SinonStub
      ).resolves(1);

      await expectRejected(stubs);
    });

    it('re-indexes a failed upload that had been reconciled', async () => {
      const stubs = stubReindex(buildUpload('failed'));
      const historyStub = sinon
        .stub(SubmissionUploadProcessingStatusRepository.prototype, 'findSubmissionUploadProcessingStatusHistory')
        .resolves([
          {
            submission_upload_id: 'artifact-1',
            submission_upload_status_id: 1,
            status: 'reconciled',
            create_date: 'a'
          },
          { submission_upload_id: 'artifact-1', submission_upload_status_id: 2, status: 'failed', create_date: 'b' }
        ]);

      await service.reindexSubmissionUpload(scope, 1);

      expect(historyStub).to.have.been.calledOnceWith(1, 'artifact-1');
      expect(stubs.updateStub).to.have.been.calledOnceWith('artifact-1', 'reconciled');
      expect(stubs.publishStub).to.have.been.calledOnce;
    });

    it('rejects a failed upload that never reached reconciliation', async () => {
      const stubs = stubReindex(buildUpload('failed'));
      sinon
        .stub(SubmissionUploadProcessingStatusRepository.prototype, 'findSubmissionUploadProcessingStatusHistory')
        .resolves([
          { submission_upload_id: 'artifact-1', submission_upload_status_id: 1, status: 'ingesting', create_date: 'a' },
          { submission_upload_id: 'artifact-1', submission_upload_status_id: 2, status: 'failed', create_date: 'b' }
        ]);

      await expectRejected(stubs);
    });
  });

  describe('submission upload features', () => {
    const pagination = { page: 1, limit: 10 };

    afterEach(() => {
      sinon.restore();
    });

    it("returns a page of an upload's features after checking the upload belongs to the submission", async () => {
      const uploadStub = sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .resolves({} as Awaited<ReturnType<SubmissionUploadRepository['getSubmissionUploadBySubmissionId']>>);
      const listStub = sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionUploadFeatures').resolves([]);
      const countStub = sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionUploadFeaturesCount').resolves(0);
      const filters = { featureTypeName: 'observation' };

      const page = await new SubmissionUploadService(getMockDBConnection()).getSubmissionUploadFeaturePage(
        7,
        'upload-id',
        filters,
        pagination
      );

      expect(uploadStub).to.have.been.calledOnceWith(7, 'upload-id');
      expect(listStub).to.have.been.calledOnceWithExactly(7, 'upload-id', filters, pagination);
      expect(countStub).to.have.been.calledOnceWithExactly(7, 'upload-id', filters);
      expect(page.pagination.total).to.equal(0);
    });

    it("does not read an upload's features when the submission has no such upload", async () => {
      sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .rejects(new ApiNotFoundError('Submission upload not found'));
      const listStub = sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionUploadFeatures');

      try {
        await new SubmissionUploadService(getMockDBConnection()).getSubmissionUploadFeaturePage(
          7,
          'other',
          {},
          pagination
        );
        expect.fail('Expected ApiNotFoundError');
      } catch (error_) {
        expect(error_).to.be.instanceOf(ApiNotFoundError);
      }

      expect(listStub).not.to.have.been.called;
    });

    it("returns an upload's feature types after checking the upload belongs to the submission", async () => {
      const featureTypes = [{ feature_type_name: 'observation' }];
      const uploadStub = sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .resolves({} as Awaited<ReturnType<SubmissionUploadRepository['getSubmissionUploadBySubmissionId']>>);
      const typesStub = sinon
        .stub(SubmissionFeatureService.prototype, 'getSubmissionUploadFeatureTypes')
        .resolves(featureTypes);

      const service = new SubmissionUploadService(getMockDBConnection());

      expect(await service.getSubmissionUploadFeatureTypes(7, 'upload-id')).to.eql(featureTypes);
      expect(uploadStub).to.have.been.calledOnceWith(7, 'upload-id');
      expect(typesStub).to.have.been.calledOnceWithExactly(7, 'upload-id');
    });

    it("does not read an upload's feature types when the submission has no such upload", async () => {
      sinon
        .stub(SubmissionUploadRepository.prototype, 'getSubmissionUploadBySubmissionId')
        .rejects(new ApiNotFoundError('Submission upload not found'));
      const typesStub = sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionUploadFeatureTypes');

      try {
        await new SubmissionUploadService(getMockDBConnection()).getSubmissionUploadFeatureTypes(7, 'other');
        expect.fail('Expected ApiNotFoundError');
      } catch (error_) {
        expect(error_).to.be.instanceOf(ApiNotFoundError);
      }

      expect(typesStub).not.to.have.been.called;
    });
  });
});

/**
 * Build a locked submission upload row in the given processing status.
 *
 * @param {SubmissionUpload['status']} status Current processing status.
 * @returns {SubmissionUpload} Upload row.
 */
const buildUpload = (
  status: SubmissionUpload['status'],
  overrides: Partial<SubmissionUpload> = {}
): SubmissionUpload => ({
  submission_upload_id: 'artifact-1',
  submission_id: 1,
  upload_id: 'upload-1',
  team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  status,
  decision: 'pending',
  ticket_id: '11111111-1111-1111-1111-111111111111',
  blueprint_id: 1,
  ...overrides
});

/**
 * Build an active processing status history row.
 *
 * @param {string} submissionUploadId Owning submission upload.
 * @param {SubmissionUpload['status']} status Processing status recorded by the row.
 * @returns {SubmissionUploadProcessingStatus} History row.
 */
const buildProcessingStatus = (
  submissionUploadId: string,
  status: SubmissionUpload['status']
): SubmissionUploadProcessingStatus => ({
  submission_upload_status_id: 1,
  submission_upload_id: submissionUploadId,
  status,
  record_end_date: null,
  create_date: '2026-09-03T00:00:00.000Z'
});

/**
 * Stub the three repository writes a status transition performs.
 *
 * @returns Stubs for ending superseded rows, updating the current status and inserting the history row.
 */
const stubTransitionWrites = () => ({
  endStub: sinon
    .stub(SubmissionUploadProcessingStatusRepository.prototype, 'endActiveSubmissionUploadProcessingStatuses')
    .resolves(0),
  updateStub: sinon
    .stub(SubmissionUploadRepository.prototype, 'updateSubmissionUploadStatus')
    .resolves({ submission_upload_id: 'artifact-1' }),
  insertStub: sinon
    .stub(SubmissionUploadProcessingStatusRepository.prototype, 'insertSubmissionUploadProcessingStatus')
    .resolves(buildProcessingStatus('artifact-1', 'ingesting'))
});
