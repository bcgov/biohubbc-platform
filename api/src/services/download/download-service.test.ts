import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../../__mocks__/db';
import {
  createMockDownloadRecord,
  createMockDownloadVersion,
  createMockDownloadVersionExportListRow,
  createMockDownloadVersionStatusRecord
} from '../../__mocks__/download';
import { DOWNLOAD_NAME_MAX_LENGTH } from '../../constants/download';
import { ApiConflictError } from '../../errors/api-error';
import { HTTP400, HTTP403, HTTP404, HTTP409 } from '../../errors/http-error';
import { CreateDownload } from '../../models/download';
import { DownloadStatusEnum } from '../../models/download-status';
import { DownloadVersionFeature } from '../../models/download-version';
import { ExpressionTree } from '../../models/expression-tree';
import { DownloadRepository } from '../../repositories/download/download-repository';
import { DownloadVersionExportRepository } from '../../repositories/download/download-version-export-repository';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { TeamService } from '../access-policy/team-service';
import { ExpressionTreeService } from '../expression-tree-service';
import { ObjectStorageService } from '../object-storage/object-storage-service';
import { SubmissionService } from '../submission-service';
import { UserService } from '../user-service';
import { DownloadPolicyService } from './download-policy-service';
import { DownloadService, groupExportsByDownloadId } from './download-service';

chai.use(sinonChai);

describe('DownloadService', () => {
  // The caller's role, as every read sees it. A non-admin unless a test says otherwise.
  let isSystemAdministratorStub: sinon.SinonStub<[], Promise<boolean>>;

  beforeEach(() => {
    isSystemAdministratorStub = sinon.stub(UserService.prototype, 'isSystemAdministrator').resolves(false);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('findDownloadById', () => {
    it('reads the download at its newest approved version for a non-admin', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const stub = sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(null);

      const result = await service.findDownloadById('aaaa0000-0000-0000-0000-000000000001');

      expect(stub).to.have.been.calledOnceWithExactly('aaaa0000-0000-0000-0000-000000000001', true);
      expect(result).to.be.null;
    });

    it('reads the download at its newest version of any decision for a system admin', async () => {
      isSystemAdministratorStub.resolves(true);
      const service = new DownloadService(getMockDBConnection());
      const download = createMockDownloadRecord();

      const stub = sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(download);

      const result = await service.findDownloadById(download.download_id);

      expect(stub).to.have.been.calledOnceWithExactly(download.download_id, false);
      expect(result).to.eql(download);
    });
  });

  describe('listDownloadVersions', () => {
    const downloadId = 'aaaa0000-0000-0000-0000-000000000001';

    it('returns the page and the count without applying route-level authorization', async () => {
      const service = new DownloadService(getMockDBConnection());
      const rows = [createMockDownloadVersionStatusRecord({ download_id: downloadId })];

      const listStub = sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersions').resolves(rows);
      const countStub = sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionsCount').resolves(3);

      const result = await service.listDownloadVersions(downloadId, { page: 1, limit: 10 });

      expect(listStub).to.have.been.calledOnceWithExactly(downloadId, true, { page: 1, limit: 10 });
      expect(countStub).to.have.been.calledOnceWithExactly(downloadId, true);
      expect(result).to.eql({ versions: rows, count: 3 });
    });

    it('lists and counts versions of every decision for a system admin', async () => {
      isSystemAdministratorStub.resolves(true);
      const service = new DownloadService(getMockDBConnection());

      const listStub = sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersions').resolves([]);
      const countStub = sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionsCount').resolves(4);

      const result = await service.listDownloadVersions(downloadId);

      expect(listStub).to.have.been.calledOnceWithExactly(downloadId, false, undefined);
      expect(countStub).to.have.been.calledOnceWithExactly(downloadId, false);
      expect(result.count).to.equal(4);
    });

    it('looks the caller up once for the page and the count', async () => {
      sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersions').resolves([]);
      sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionsCount').resolves(0);

      await new DownloadService(getMockDBConnection()).listDownloadVersions(downloadId);

      expect(isSystemAdministratorStub).to.have.been.calledOnce;
    });
  });

  describe('findDownloadVersionsByTicketId', () => {
    it('returns the repository rows for the ticket without reading the caller role', async () => {
      // Verifies: a plain delegate; who receives releases is the calling service's rule
      const service = new DownloadService(getMockDBConnection());
      const ticketId = 'eeee0000-0000-0000-0000-000000000001';
      const rows = [
        {
          download_version_id: 'dddd0000-0000-0000-0000-000000000001',
          download_id: 'aaaa0000-0000-0000-0000-000000000001',
          name: 'Moose telemetry',
          status: DownloadStatusEnum.READY,
          decision: 'pending' as const,
          create_date: '2026-11-30T00:00:00.000Z',
          feature_type_counts: [{ feature_type_name: 'animal', feature_count: 12 }]
        }
      ];
      const findStub = sinon.stub(DownloadVersionRepository.prototype, 'findDownloadVersionsByTicketId').resolves(rows);

      const result = await service.findDownloadVersionsByTicketId(ticketId);

      expect(findStub).to.have.been.calledOnceWithExactly(ticketId);
      expect(result).to.equal(rows);
      expect(isSystemAdministratorStub).to.not.have.been.called;
    });
  });

  describe('getDownloadVersion', () => {
    it('returns a version belonging to the requested download', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);
      const downloadId = 'aaaa0000-0000-0000-0000-000000000001';
      const version = createMockDownloadVersionStatusRecord({ download_id: downloadId });
      sinon.stub(DownloadVersionRepository.prototype, 'getDownloadVersion').resolves(version);

      expect(await service.getDownloadVersion(downloadId, version.download_version_id)).to.eql(version);
    });

    it('returns 404 when the version belongs to another download', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);
      const version = createMockDownloadVersionStatusRecord({
        download_id: 'aaaa0000-0000-0000-0000-000000000002'
      });
      sinon.stub(DownloadVersionRepository.prototype, 'getDownloadVersion').resolves(version);

      try {
        await service.getDownloadVersion('aaaa0000-0000-0000-0000-000000000001', version.download_version_id);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP404);
      }
    });

    it('returns an approved version without reading the caller role', async () => {
      const service = new DownloadService(getMockDBConnection());
      const downloadId = 'aaaa0000-0000-0000-0000-000000000001';
      const version = createMockDownloadVersionStatusRecord({ download_id: downloadId, decision: 'approved' });
      sinon.stub(DownloadVersionRepository.prototype, 'getDownloadVersion').resolves(version);

      expect(await service.getDownloadVersion(downloadId, version.download_version_id)).to.eql(version);
      expect(isSystemAdministratorStub).not.to.have.been.called;
    });

    for (const decision of ['pending', 'denied'] as const) {
      it(`returns 404 for a ${decision} version when the caller is not a system admin`, async () => {
        const service = new DownloadService(getMockDBConnection());
        const downloadId = 'aaaa0000-0000-0000-0000-000000000001';
        const version = createMockDownloadVersionStatusRecord({ download_id: downloadId, decision });
        sinon.stub(DownloadVersionRepository.prototype, 'getDownloadVersion').resolves(version);

        try {
          await service.getDownloadVersion(downloadId, version.download_version_id);
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(HTTP404);
        }
      });

      it(`returns a ${decision} version to a system admin`, async () => {
        isSystemAdministratorStub.resolves(true);
        const service = new DownloadService(getMockDBConnection());
        const downloadId = 'aaaa0000-0000-0000-0000-000000000001';
        const version = createMockDownloadVersionStatusRecord({ download_id: downloadId, decision });
        sinon.stub(DownloadVersionRepository.prototype, 'getDownloadVersion').resolves(version);

        expect(await service.getDownloadVersion(downloadId, version.download_version_id)).to.eql(version);
      });
    }
  });

  describe('updateDownloadVersionDecision', () => {
    const downloadId = 'aaaa0000-0000-0000-0000-000000000001';
    const versionId = 'dddd0000-0000-0000-0000-000000000001';

    const stubLockedVersion = (overrides: Parameters<typeof createMockDownloadVersionStatusRecord>[0]) =>
      sinon.stub(DownloadVersionRepository.prototype, 'getDownloadVersionWithLock').resolves(
        createMockDownloadVersionStatusRecord({
          download_version_id: versionId,
          download_id: downloadId,
          ...overrides
        })
      );

    let isDeletedRequestStub: sinon.SinonStub;
    let dataRequestStatusStub: sinon.SinonStub;

    beforeEach(() => {
      // By default the download belongs to no deleted data request and to an approved one, so no decision is refused for it.
      isDeletedRequestStub = sinon.stub(DownloadRepository.prototype, 'isDownloadOfDeletedDataRequest').resolves(false);
      dataRequestStatusStub = sinon
        .stub(DownloadRepository.prototype, 'findDataRequestStatusByDownloadId')
        .resolves('approved');
    });

    // The stored decision is denied, so `denied` is a repeat and `pending` a move the rules allow: both are refused.
    for (const decision of ['pending', 'approved', 'denied', 'revoked'] as const) {
      it(`refuses ${decision} for a download of a deleted data request, after the lock and before any write`, async () => {
        const lockStub = stubLockedVersion({ decision: 'denied' });
        isDeletedRequestStub.resolves(true);
        const updateStub = sinon.stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision');

        try {
          await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
            downloadId,
            versionId,
            decision
          );
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(
            'This release belongs to a deleted data request. Its decision cannot be changed.'
          );
        }

        expect(isDeletedRequestStub).to.have.been.calledOnceWithExactly(downloadId);
        expect(lockStub).to.have.been.calledBefore(isDeletedRequestStub);
        expect(updateStub).not.to.have.been.called;
      });
    }

    for (const [stored, decision] of [
      ['approved', 'denied'],
      ['denied', 'approved'],
      ['revoked', 'approved'],
      ['revoked', 'denied'],
      ['pending', 'revoked'],
      ['denied', 'revoked']
    ] as const) {
      it(`refuses ${decision} for a ${stored} version, before the data request is read or the row written`, async () => {
        stubLockedVersion({ decision: stored, status: 'ready' });
        const updateStub = sinon.stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision');

        try {
          await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
            downloadId,
            versionId,
            decision
          );
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(
            `This release is ${stored}. It cannot be set to ${decision}. Reload the page to see its current decision.`
          );
        }

        expect(dataRequestStatusStub).not.to.have.been.called;
        expect(updateStub).not.to.have.been.called;
      });
    }

    for (const [stored, decision] of [
      ['pending', 'denied'],
      ['approved', 'revoked'],
      ['approved', 'pending'],
      ['denied', 'pending'],
      ['revoked', 'pending']
    ] as const) {
      it(`writes ${decision} for a ${stored} version without reading its data request’s status`, async () => {
        stubLockedVersion({ decision: stored, status: 'ready' });
        const updateStub = sinon
          .stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision')
          .resolves({ download_version_id: versionId, decision });

        const result = await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
          downloadId,
          versionId,
          decision
        );

        expect(result).to.eql({ download_version_id: versionId, decision });
        expect(dataRequestStatusStub).not.to.have.been.called;
        expect(updateStub).to.have.been.calledOnceWithExactly(versionId, decision);
      });
    }

    for (const requestStatus of ['requested', 'reviewed', 'denied'] as const) {
      it(`refuses approved for a version whose data request is ${requestStatus}, before the build check and any write`, async () => {
        // The build is not ready either: the request's status is what the admin is told about.
        stubLockedVersion({ decision: 'pending', status: 'processing' });
        dataRequestStatusStub.resolves(requestStatus);
        const updateStub = sinon.stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision');

        try {
          await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
            downloadId,
            versionId,
            'approved'
          );
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(
            `This release's data request is ${requestStatus}. Approve the data request before approving its release.`
          );
        }

        expect(dataRequestStatusStub).to.have.been.calledOnceWithExactly(downloadId);
        expect(updateStub).not.to.have.been.called;
      });
    }

    for (const [name, requestStatus] of [
      ['whose data request is approved', 'approved'],
      ['of a download with no data request', null]
    ] as const) {
      it(`writes approved for a built version ${name}`, async () => {
        stubLockedVersion({ decision: 'pending', status: 'ready' });
        dataRequestStatusStub.resolves(requestStatus);
        const updateStub = sinon
          .stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision')
          .resolves({ download_version_id: versionId, decision: 'approved' });

        const result = await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
          downloadId,
          versionId,
          'approved'
        );

        expect(result).to.eql({ download_version_id: versionId, decision: 'approved' });
        expect(dataRequestStatusStub).to.have.been.calledOnceWithExactly(downloadId);
        expect(updateStub).to.have.been.calledOnceWithExactly(versionId, 'approved');
      });
    }

    for (const status of ['pending', 'processing', 'failed'] as const) {
      it(`refuses approved for a version whose build is ${status}, before any write`, async () => {
        stubLockedVersion({ decision: 'pending', status });
        const updateStub = sinon.stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision');

        try {
          await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
            downloadId,
            versionId,
            'approved'
          );
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(
            'This release is not built yet. Approve it once its build is ready.'
          );
        }

        expect(updateStub).not.to.have.been.called;
      });
    }

    for (const decision of ['denied', 'pending'] as const) {
      it(`writes ${decision} for a version whose build is not ready`, async () => {
        stubLockedVersion({ decision: decision === 'denied' ? 'pending' : 'denied', status: 'processing' });
        const updateStub = sinon
          .stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision')
          .resolves({ download_version_id: versionId, decision });

        await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(downloadId, versionId, decision);

        expect(updateStub).to.have.been.calledOnceWithExactly(versionId, decision);
      });
    }

    it('locks the version, then writes a decision that differs from the stored one', async () => {
      const lockStub = stubLockedVersion({ decision: 'pending', status: 'ready' });
      const updateStub = sinon
        .stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision')
        .resolves({ download_version_id: versionId, decision: 'approved' });

      const result = await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
        downloadId,
        versionId,
        'approved'
      );

      expect(result).to.eql({ download_version_id: versionId, decision: 'approved' });
      expect(lockStub).to.have.been.calledOnceWithExactly(versionId);
      expect(dataRequestStatusStub).to.have.been.calledOnceWithExactly(downloadId);
      expect(updateStub).to.have.been.calledOnceWithExactly(versionId, 'approved');
      expect(lockStub).to.have.been.calledBefore(updateStub);
    });

    // No decision is reachable from itself, so each repeat shows the return comes before the transition check.
    for (const decision of ['pending', 'approved', 'denied', 'revoked'] as const) {
      it(`returns a stored ${decision} without writing when it is requested again`, async () => {
        // An unbuilt version of a denied request: a repeat of approved reaches neither check.
        stubLockedVersion({ decision, status: 'processing' });
        dataRequestStatusStub.resolves('denied');
        const updateStub = sinon.stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision');

        const result = await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
          downloadId,
          versionId,
          decision
        );

        expect(result).to.eql({ download_version_id: versionId, decision });
        expect(dataRequestStatusStub).not.to.have.been.called;
        expect(updateStub).not.to.have.been.called;
      });
    }

    it('returns 404 and writes nothing when the version belongs to another download', async () => {
      stubLockedVersion({ download_id: 'aaaa0000-0000-0000-0000-000000000002', decision: 'pending' });
      const updateStub = sinon.stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision');

      try {
        await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
          downloadId,
          versionId,
          'approved'
        );
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP404);
      }

      expect(updateStub).not.to.have.been.called;
    });

    it('decides a version with no ticket, and publishes no build job', async () => {
      stubLockedVersion({ decision: 'pending' });
      sinon
        .stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecision')
        .resolves({ download_version_id: versionId, decision: 'denied' });
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob');

      const result = await new DownloadService(getMockDBConnection()).updateDownloadVersionDecision(
        downloadId,
        versionId,
        'denied'
      );

      expect(result.decision).to.equal('denied');
      expect(publishStub).not.to.have.been.called;
    });
  });

  describe('listDownloadVersionFeatures', () => {
    const downloadId = 'aaaa0000-0000-0000-0000-000000000001';
    const versionId = 'dddd0000-0000-0000-0000-000000000001';
    const pagination = { page: 2, limit: 5 };
    const feature: DownloadVersionFeature = {
      submission_feature_id: 7,
      uuid: 'ffff0000-0000-0000-0000-000000000007',
      submission_id: 3,
      feature_type_name: 'observation'
    };

    const stubVersion = (status: DownloadStatusEnum, featureCount: number | null = null) =>
      sinon.stub(DownloadVersionRepository.prototype, 'getDownloadVersion').resolves(
        createMockDownloadVersionStatusRecord({
          download_id: downloadId,
          download_version_id: versionId,
          status,
          feature_count: featureCount
        })
      );

    it('refuses a version that is not ready with HTTP409 before reading its feature set', async () => {
      // Verifies: only a ready version is listed; a processing version may hold a set that has no files yet

      // Step 1: Stub a processing version and the stored-set check
      stubVersion(DownloadStatusEnum.PROCESSING);
      const hasSetStub = sinon.stub(DownloadVersionRepository.prototype, 'hasDownloadVersionFeatureSet').resolves(true);
      const service = new DownloadService(getMockDBConnection());

      // Step 2: Call the list and capture the error
      let caught: unknown;
      try {
        await service.listDownloadVersionFeatures(downloadId, versionId, pagination);
      } catch (error) {
        caught = error;
      }

      // Step 3: HTTP409, and the set was never read
      expect(caught).to.be.instanceOf(HTTP409);
      expect(hasSetStub).not.to.have.been.called;
    });

    it("lists a page of the stored set with the version's feature_count as count", async () => {
      // Verifies: the list is cut from the stored set, and the count is the version's feature_count
      // (the set's size, written by the build), not the page's length

      // Step 1: Stub a ready version of 11 features with a stored set
      stubVersion(DownloadStatusEnum.READY, 11);
      sinon.stub(DownloadVersionRepository.prototype, 'hasDownloadVersionFeatureSet').resolves(true);
      const listStub = sinon
        .stub(DownloadVersionRepository.prototype, 'listDownloadVersionFeatures')
        .resolves([feature]);
      const service = new DownloadService(getMockDBConnection());

      // Step 2: Call the list
      const result = await service.listDownloadVersionFeatures(downloadId, versionId, pagination);

      // Step 3: The page was read by version id with the caller's pagination
      expect(listStub).to.have.been.calledOnceWith(versionId, pagination);

      // Step 4: The count is the version's feature_count, not the page's length
      expect(result).to.eql({ features: [feature], count: 11 });
    });

    it('treats an empty stored set as an empty list, not as a version with no set', async () => {
      // Verifies: an empty stored set is listed, not refused (only a missing set is refused)

      // Step 1: Stub a ready version whose stored set is empty
      stubVersion(DownloadStatusEnum.READY, 0);
      sinon.stub(DownloadVersionRepository.prototype, 'hasDownloadVersionFeatureSet').resolves(true);
      sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionFeatures').resolves([]);
      const service = new DownloadService(getMockDBConnection());

      // Step 2: Call the list
      const result = await service.listDownloadVersionFeatures(downloadId, versionId, pagination);

      // Step 3: An empty page with a count of 0
      expect(result).to.eql({ features: [], count: 0 });
    });

    it('refuses a version with no stored set with HTTP409 and lists nothing', async () => {
      // Verifies: a version built before the set was stored has no feature list (AC5: no backfill)

      // Step 1: Stub a ready version with no stored set
      stubVersion(DownloadStatusEnum.READY, 2);
      sinon.stub(DownloadVersionRepository.prototype, 'hasDownloadVersionFeatureSet').resolves(false);
      const listStub = sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionFeatures');
      const service = new DownloadService(getMockDBConnection());

      // Step 2: Call the list and capture the error
      let caught: unknown;
      try {
        await service.listDownloadVersionFeatures(downloadId, versionId, pagination);
      } catch (error) {
        caught = error;
      }

      // Step 3: HTTP409, and no page was read
      expect(caught).to.be.instanceOf(HTTP409);
      expect(listStub).not.to.have.been.called;
    });
  });

  describe('getDownloadsByTeamMembership', () => {
    it('short-circuits on empty page and does not fetch exports', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const listStub = sinon
        .stub(DownloadRepository.prototype, 'getDownloadsByTeamMembership')
        .resolves({ downloads: [], count: 0 });
      const exportsStub = sinon
        .stub(DownloadVersionExportRepository.prototype, 'listDownloadVersionExportsByDownloadIds')
        .resolves([]);

      const result = await service.getDownloadsByTeamMembership(42);

      expect(listStub).to.have.been.calledOnceWithExactly(42, true, undefined);
      expect(exportsStub).not.to.have.been.called;
      expect(result).to.deep.equal({ downloads: [], count: 0 });
    });

    it('attaches exports to each download grouped by download_id', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const baseA = createMockDownloadRecord({ download_id: 'a' });
      const baseB = createMockDownloadRecord({ download_id: 'b' });

      const exportA1 = createMockDownloadVersionExportListRow({
        download_version_export_id: 'ex-a1',
        download_id: 'a',
        part_count: 2
      });
      const exportA2 = createMockDownloadVersionExportListRow({
        download_version_export_id: 'ex-a2',
        download_id: 'a',
        part_count: 0
      });
      // b has no exports — service must fall through to `[]`.

      sinon
        .stub(DownloadRepository.prototype, 'getDownloadsByTeamMembership')
        .resolves({ downloads: [baseA, baseB], count: 2 });
      sinon
        .stub(DownloadVersionExportRepository.prototype, 'listDownloadVersionExportsByDownloadIds')
        .resolves([exportA1, exportA2]);

      const result = await service.getDownloadsByTeamMembership(42);

      expect(result.count).to.equal(2);
      expect(result.downloads).to.have.length(2);
      expect(result.downloads[0].download_id).to.equal('a');
      expect(result.downloads[0].exports).to.deep.equal([exportA1, exportA2]);
      expect(result.downloads[1].download_id).to.equal('b');
      expect(result.downloads[1].exports).to.deep.equal([]);
    });

    it('preserves the download page order from the repository', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const first = createMockDownloadRecord({ download_id: 'first' });
      const second = createMockDownloadRecord({ download_id: 'second' });

      sinon
        .stub(DownloadRepository.prototype, 'getDownloadsByTeamMembership')
        .resolves({ downloads: [first, second], count: 2 });
      sinon.stub(DownloadVersionExportRepository.prototype, 'listDownloadVersionExportsByDownloadIds').resolves([]);

      const result = await service.getDownloadsByTeamMembership(42);

      expect(result.downloads.map((d) => d.download_id)).to.deep.equal(['first', 'second']);
    });

    it('passes the full set of download ids to the exports batch fetch', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const ids = ['one', 'two', 'three'];

      sinon
        .stub(DownloadRepository.prototype, 'getDownloadsByTeamMembership')
        .resolves({ downloads: ids.map((id) => createMockDownloadRecord({ download_id: id })), count: 3 });
      const exportsStub = sinon
        .stub(DownloadVersionExportRepository.prototype, 'listDownloadVersionExportsByDownloadIds')
        .resolves([]);

      await service.getDownloadsByTeamMembership(42);

      expect(exportsStub).to.have.been.calledOnceWithExactly(ids, true);
    });

    it('lists downloads and exports of every decision for a system admin', async () => {
      isSystemAdministratorStub.resolves(true);
      const service = new DownloadService(getMockDBConnection());

      const listStub = sinon
        .stub(DownloadRepository.prototype, 'getDownloadsByTeamMembership')
        .resolves({ downloads: [createMockDownloadRecord({ download_id: 'one' })], count: 1 });
      const exportsStub = sinon
        .stub(DownloadVersionExportRepository.prototype, 'listDownloadVersionExportsByDownloadIds')
        .resolves([]);

      await service.getDownloadsByTeamMembership(42, { page: 1, limit: 10 });

      expect(listStub).to.have.been.calledOnceWithExactly(42, false, { page: 1, limit: 10 });
      expect(exportsStub).to.have.been.calledOnceWithExactly(['one'], false);
    });
  });

  describe('groupExportsByDownloadId (pure helper)', () => {
    it('returns an empty map for an empty input', () => {
      expect(groupExportsByDownloadId([])).to.deep.equal(new Map());
    });

    it('groups rows by download_id preserving input order within each group', () => {
      const a1 = createMockDownloadVersionExportListRow({ download_version_export_id: 'a1', download_id: 'a' });
      const a2 = createMockDownloadVersionExportListRow({ download_version_export_id: 'a2', download_id: 'a' });
      const b1 = createMockDownloadVersionExportListRow({ download_version_export_id: 'b1', download_id: 'b' });

      const grouped = groupExportsByDownloadId([a1, a2, b1]);

      expect(grouped.get('a')).to.deep.equal([a1, a2]);
      expect(grouped.get('b')).to.deep.equal([b1]);
    });
  });

  describe('markDownloadAsDownloaded', () => {
    it('delegates to repository', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const stub = sinon.stub(DownloadRepository.prototype, 'markDownloadAsDownloaded').resolves();

      await service.markDownloadAsDownloaded('aaaa0000-0000-0000-0000-000000000001');

      expect(stub).to.have.been.calledOnceWith('aaaa0000-0000-0000-0000-000000000001');
    });
  });

  describe('createDownload', () => {
    const mockPayload: CreateDownload = {
      policyId: 'pppp0000-0000-0000-0000-000000000001',
      format: 'parquet',
      requestedBy: 42
    };

    it('delegates to downloadRepository.createDownload and returns its result', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const createDownloadStub = sinon
        .stub(DownloadRepository.prototype, 'createDownload')
        .resolves({ download_id: 'dl-uuid-1' });

      const result = await service.createDownload(mockPayload);

      expect(result).to.deep.equal({ download_id: 'dl-uuid-1' });
      expect(createDownloadStub).to.have.been.calledOnceWith(mockPayload);
    });
  });

  describe('createDownloadRequest', () => {
    const validExpression: ExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 1,
          blueprint_feature_type_property_id: 2,
          operator: 'Equals',
          value: 'moose'
        }
      ]
    };

    const basePayload = (overrides: Partial<Parameters<DownloadService['createDownloadRequest']>[0]> = {}) => ({
      name: 'My download',
      description: 'A description',
      expression: validExpression,
      requestedBy: 42,
      ...overrides
    });

    it('orchestrates expression → policy → download → team link → publish in order for an authenticated user', async () => {
      // Verifies: authenticated path links a team and runs the steps in the required order
      // ending with the worker publish.

      // Step 1: Stub each orchestration dependency in sequence
      const writeExpressionTreeStub = sinon
        .stub(ExpressionTreeService.prototype, 'writeExpressionTree')
        .resolves({ expression_id: 'expr-uuid-1' });
      const createDownloadPolicyStub = sinon
        .stub(DownloadPolicyService.prototype, 'createDownloadPolicy')
        .resolves({ policy_id: 'policy-uuid-1' });
      const createDownloadStub = sinon
        .stub(DownloadRepository.prototype, 'createDownload')
        .resolves({ download_id: 'download-uuid-1' });
      const createVersionStub = sinon
        .stub(DownloadVersionRepository.prototype, 'createDownloadVersion')
        .resolves(createMockDownloadVersion({ download_version_id: 'ver-1', download_id: 'download-uuid-1' }));
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
        status: 'published',
        jobId: 'job-1'
      });

      // Step 2: Create the service and stub its team-link helper
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);
      const linkStub = sinon.stub(service, 'linkDownloadToNewTeam').resolves();

      // Step 3: Run the authenticated create request
      const result = await service.createDownloadRequest(basePayload());

      // Step 4: Authenticated requests return the download id only
      expect(result).to.eql({ download_id: 'download-uuid-1' });

      // Step 5: Verify each dependency received the values the service decided to pass
      expect(writeExpressionTreeStub).to.have.been.calledOnceWith(validExpression);
      expect(createDownloadPolicyStub).to.have.been.calledOnceWith({
        name: 'My download',
        description: 'A description',
        expressionId: 'expr-uuid-1'
      });
      expect(createDownloadStub).to.have.been.calledOnceWith({
        policyId: 'policy-uuid-1',
        format: 'parquet',
        requestedBy: 42
      });
      expect(linkStub).to.have.been.calledOnce;
      expect(linkStub.firstCall.args[0]).to.equal('download-uuid-1');
      expect(linkStub.firstCall.args[1]).to.equal(42);

      // Step 6: Verify the worker job was queued exactly once with the new version id
      expect(publishStub).to.have.been.calledOnce;
      expect(publishStub.firstCall.args[1]).to.eql({ downloadVersionId: 'ver-1' });

      // Step 7: Verify the required call order — the team link happens after the download insert,
      // then the version is materialized and the publish fires last (version + publish ride
      // rerunDownload, after the team link).
      expect(writeExpressionTreeStub).to.have.been.calledBefore(createDownloadPolicyStub);
      expect(createDownloadPolicyStub).to.have.been.calledBefore(createDownloadStub);
      expect(createDownloadStub).to.have.been.calledBefore(linkStub);
      expect(linkStub).to.have.been.calledBefore(createVersionStub);
      expect(createVersionStub).to.have.been.calledBefore(publishStub);
    });

    it('materializes the version off the new download id and enqueues { downloadVersionId } with no pointer write', async () => {
      // Verifies: createDownloadRequest creates exactly one version off the new download_id and
      // enqueues the worker job keyed on that version id. There is no "current version" pointer
      // write — reads resolve the most-recent version and the worker job carries the version id.

      // Step 1: Stub the orchestration dependencies up to the download insert
      sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree').resolves({ expression_id: 'expr-uuid-1' });
      sinon.stub(DownloadPolicyService.prototype, 'createDownloadPolicy').resolves({ policy_id: 'policy-uuid-1' });
      const createDownloadStub = sinon
        .stub(DownloadRepository.prototype, 'createDownload')
        .resolves({ download_id: 'download-uuid-1' });

      // Step 2: Stub the version repo — createDownloadVersion returns the new version row.
      const createVersionStub = sinon
        .stub(DownloadVersionRepository.prototype, 'createDownloadVersion')
        .resolves(createMockDownloadVersion({ download_version_id: 'ver-1', download_id: 'download-uuid-1' }));

      // Step 3: Stub the team link + publish (the tail of the flow)
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);
      sinon.stub(service, 'linkDownloadToNewTeam').resolves();
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
        status: 'published',
        jobId: 'job-1'
      });

      // Step 4: Run the create request
      await service.createDownloadRequest(basePayload());

      // Step 5: Exactly one version is created, off the download_id returned by createDownload.
      expect(createVersionStub).to.have.been.calledOnceWithExactly('download-uuid-1', null, 'approved');

      // Step 6: The worker job is enqueued with the new version id — no pointer write.
      expect(publishStub).to.have.been.calledOnce;
      expect(publishStub.firstCall.args[1]).to.eql({ downloadVersionId: 'ver-1' });

      // Step 7: Ordering — download insert → version create → publish
      expect(createDownloadStub).to.have.been.calledBefore(createVersionStub);
      expect(createVersionStub).to.have.been.calledBefore(publishStub);
    });

    it('skips the team link for an anonymous request (requestedBy null)', async () => {
      // Verifies: the anonymous branch returns the download id only and does NOT link a team —
      // the UUID is the credential and any later export is a separate user-initiated action.

      // Step 1: Stub the orchestration dependencies up to the download insert
      sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree').resolves({ expression_id: 'expr-uuid-1' });
      sinon.stub(DownloadPolicyService.prototype, 'createDownloadPolicy').resolves({ policy_id: 'policy-uuid-1' });
      sinon.stub(DownloadRepository.prototype, 'createDownload').resolves({ download_id: 'download-uuid-1' });

      // Step 2: Stub the version write
      sinon
        .stub(DownloadVersionRepository.prototype, 'createDownloadVersion')
        .resolves(createMockDownloadVersion({ download_version_id: 'ver-1', download_id: 'download-uuid-1' }));
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
        status: 'published',
        jobId: 'job-1'
      });

      // Step 3: Create the service and stub the team-link helper to detect any (wrong) call
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);
      const linkStub = sinon.stub(service, 'linkDownloadToNewTeam').resolves();

      // Step 4: Run the create request with no security identity
      const result = await service.createDownloadRequest(basePayload({ requestedBy: null }));

      // Step 5: Anonymous downloads get no team — the UUID is the credential
      expect(linkStub).to.not.have.been.called;

      // Step 6: The result is the download id only
      expect(result).to.eql({ download_id: 'download-uuid-1' });

      // Step 7: The worker job is still queued exactly once, keyed on the new version id
      expect(publishStub).to.have.been.calledOnceWith(mockDBConnection, { downloadVersionId: 'ver-1' });
    });

    it('skips writeExpressionTree and creates a broad wildcard policy when expression is null', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const writeExpressionTreeStub = sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree');
      const createDownloadPolicyStub = sinon
        .stub(DownloadPolicyService.prototype, 'createDownloadPolicy')
        .resolves({ policy_id: 'policy-uuid-2' });
      sinon.stub(DownloadRepository.prototype, 'createDownload').resolves({ download_id: 'download-uuid-2' });
      sinon
        .stub(DownloadVersionRepository.prototype, 'createDownloadVersion')
        .resolves(createMockDownloadVersion({ download_version_id: 'ver-2', download_id: 'download-uuid-2' }));
      sinon.stub(service, 'linkDownloadToNewTeam').resolves();
      sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
        status: 'published',
        jobId: 'job-2'
      });

      await service.createDownloadRequest(basePayload({ expression: null }));

      expect(writeExpressionTreeStub).to.not.have.been.called;
      expect(createDownloadPolicyStub.firstCall.args[0]).to.include({ expressionId: null });
    });

    it('propagates HTTP400 from createDownloadPolicy without queuing the job', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree').resolves({ expression_id: 'expr-uuid' });
      sinon
        .stub(DownloadPolicyService.prototype, 'createDownloadPolicy')
        .rejects(new HTTP400('Unknown feature type(s)'));
      const createDownloadStub = sinon.stub(DownloadRepository.prototype, 'createDownload');
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob');

      try {
        await service.createDownloadRequest(basePayload());
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP400);
        expect(createDownloadStub).to.not.have.been.called;
        expect(publishStub).to.not.have.been.called;
      }
    });

    it('propagates errors from createDownload without linking a team or queuing the job', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree').resolves({ expression_id: 'expr-uuid' });
      sinon.stub(DownloadPolicyService.prototype, 'createDownloadPolicy').resolves({ policy_id: 'policy-uuid' });
      sinon.stub(DownloadRepository.prototype, 'createDownload').rejects(new Error('Download creation failed'));
      const linkStub = sinon.stub(service, 'linkDownloadToNewTeam').resolves();
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob');

      try {
        await service.createDownloadRequest(basePayload());
        expect.fail();
      } catch (error) {
        expect((error as Error).message).to.equal('Download creation failed');
        expect(linkStub).to.not.have.been.called;
        expect(publishStub).to.not.have.been.called;
      }
    });
  });

  describe('withdrawDownloadVersions', () => {
    it('revokes the approved and denies the pending versions of the given download, and names no other decision', async () => {
      const service = new DownloadService(getMockDBConnection());
      const updateStub = sinon.stub(DownloadVersionRepository.prototype, 'updateDownloadVersionDecisions').resolves();

      await service.withdrawDownloadVersions('download-uuid-1');

      expect(updateStub).to.have.been.calledOnceWithExactly('download-uuid-1', [
        { from_decision: 'approved', to_decision: 'revoked' },
        { from_decision: 'pending', to_decision: 'denied' }
      ]);
    });
  });

  describe('createSubmissionDownloadRequest', () => {
    it('creates a download of the submission policy, named after the submission', async () => {
      sinon
        .stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ submission_id: 14, uuid: 'uuid-14', system_user_id: 1, team_id: 'team-1', name: 'Boreal Moose' });
      const createPolicyStub = sinon
        .stub(DownloadPolicyService.prototype, 'createSubmissionDownloadPolicy')
        .resolves({ policy_id: 'policy-uuid-1' });
      const service = new DownloadService(getMockDBConnection());
      const createForPolicyStub = sinon
        .stub(service, 'createDownloadForPolicy')
        .resolves({ download_id: 'download-uuid-1' });

      const result = await service.createSubmissionDownloadRequest({ submissionId: 14, requestedBy: 42 });

      expect(createPolicyStub).to.have.been.calledOnceWithExactly({ name: 'Boreal Moose', submissionId: 14 });
      expect(createForPolicyStub).to.have.been.calledOnceWithExactly({ policyId: 'policy-uuid-1', requestedBy: 42 });
      expect(result).to.eql({ download_id: 'download-uuid-1' });
    });

    it('shortens a submission name longer than a download name allows', async () => {
      sinon
        .stub(SubmissionService.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ submission_id: 14, uuid: 'uuid-14', system_user_id: 1, team_id: 'team-1', name: 'a'.repeat(200) });
      const createPolicyStub = sinon
        .stub(DownloadPolicyService.prototype, 'createSubmissionDownloadPolicy')
        .resolves({ policy_id: 'policy-uuid-1' });
      const service = new DownloadService(getMockDBConnection());
      sinon.stub(service, 'createDownloadForPolicy').resolves({ download_id: 'download-uuid-1' });

      await service.createSubmissionDownloadRequest({ submissionId: 14, requestedBy: null });

      expect(createPolicyStub.firstCall.args[0].name).to.equal('a'.repeat(DOWNLOAD_NAME_MAX_LENGTH));
    });
  });

  describe('rerunDownload', () => {
    const DOWNLOAD_ID = 'download-uuid-1';

    it('creates a version off the download id and publishes the worker job keyed on the new version id', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const createVersionStub = sinon
        .stub(DownloadVersionRepository.prototype, 'createDownloadVersion')
        .resolves(createMockDownloadVersion({ download_version_id: 'ver-1', download_id: DOWNLOAD_ID }));
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
        status: 'published',
        jobId: 'job-1'
      });

      await service.rerunDownload(DOWNLOAD_ID, null, 'approved');

      expect(createVersionStub).to.have.been.calledOnceWithExactly(DOWNLOAD_ID, null, 'approved');
      expect(publishStub).to.have.been.calledOnceWith(mockDBConnection, { downloadVersionId: 'ver-1' });
    });

    it('creates the version before publishing the worker job', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const createVersionStub = sinon
        .stub(DownloadVersionRepository.prototype, 'createDownloadVersion')
        .resolves(createMockDownloadVersion({ download_version_id: 'ver-1', download_id: DOWNLOAD_ID }));
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
        status: 'published',
        jobId: 'job-1'
      });

      await service.rerunDownload(DOWNLOAD_ID, null, 'approved');

      expect(createVersionStub).to.have.been.calledBefore(publishStub);
    });

    it('does not publish when version creation fails', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon
        .stub(DownloadVersionRepository.prototype, 'createDownloadVersion')
        .rejects(new Error('version creation failed'));
      const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob');

      try {
        await service.rerunDownload(DOWNLOAD_ID, null, 'approved');
        expect.fail();
      } catch (error) {
        expect((error as Error).message).to.equal('version creation failed');
        expect(publishStub).to.not.have.been.called;
      }
    });

    it('returns the created version unmodified', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const mockVersion = createMockDownloadVersion({ download_version_id: 'ver-1', download_id: DOWNLOAD_ID });
      sinon.stub(DownloadVersionRepository.prototype, 'createDownloadVersion').resolves(mockVersion);
      sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
        status: 'published',
        jobId: 'job-1'
      });

      const result = await service.rerunDownload(DOWNLOAD_ID, null, 'approved');

      expect(result).to.eql(mockVersion);
    });
  });

  describe('createDownloadTeam', () => {
    it('delegates to repository', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const stub = sinon.stub(DownloadRepository.prototype, 'createDownloadTeam').resolves();

      await service.createDownloadTeam('dl-uuid', 'team-uuid');

      expect(stub).to.have.been.calledOnceWith('dl-uuid', 'team-uuid');
    });
  });

  describe('getAuthorizedDownload', () => {
    it('uses the admin flag it is given and does not look the caller up again', async () => {
      const service = new DownloadService(getMockDBConnection());
      const mockDownload = createMockDownloadRecord();
      const claimedStub = sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      const findStub = sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(mockDownload);

      const result = await service.getAuthorizedDownload(mockDownload.download_id, 99, true);

      expect(result).to.eql(mockDownload);
      expect(isSystemAdministratorStub).not.to.have.been.called;
      // A system admin skips the team check and reads the newest version of any decision.
      expect(claimedStub).not.to.have.been.called;
      expect(findStub).to.have.been.calledOnceWithExactly(mockDownload.download_id, false);
    });

    it('returns download when anonymous (no teams)', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);
      const mockDownload = createMockDownloadRecord();

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(mockDownload);
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(false);

      const result = await service.getAuthorizedDownload('aaaa0000-0000-0000-0000-000000000042', null);

      expect(result).to.eql(mockDownload);
    });

    it('returns download when user is authorized team member', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);
      const mockDownload = createMockDownloadRecord();

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(mockDownload);
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload').resolves(true);

      const result = await service.getAuthorizedDownload('aaaa0000-0000-0000-0000-000000000042', 42);

      expect(result).to.eql(mockDownload);
    });

    it('throws HTTP404 when download not found', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(null);
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(false);

      try {
        await service.getAuthorizedDownload('nonexistent', null);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP404);
      }
    });

    it('reads the download at its newest approved version for a team member', async () => {
      const service = new DownloadService(getMockDBConnection());
      const mockDownload = createMockDownloadRecord();

      const findStub = sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(mockDownload);
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload').resolves(true);

      await service.getAuthorizedDownload(mockDownload.download_id, 42);

      expect(findStub).to.have.been.calledOnceWithExactly(mockDownload.download_id, true);
    });

    it('throws HTTP404 for a team member when the download has no approved version', async () => {
      const service = new DownloadService(getMockDBConnection());

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(null);
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload').resolves(true);

      try {
        await service.getAuthorizedDownload('aaaa0000-0000-0000-0000-000000000042', 42);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP404);
      }
    });

    it('refuses a non-member with HTTP403 before reading the download, whatever its versions', async () => {
      const service = new DownloadService(getMockDBConnection());

      const findStub = sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(null);
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload').resolves(false);

      try {
        await service.getAuthorizedDownload('aaaa0000-0000-0000-0000-000000000042', 99);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP403);
      }
      expect(findStub).not.to.have.been.called;
    });

    it('returns the download to a system admin without the team check, at its newest version of any decision', async () => {
      isSystemAdministratorStub.resolves(true);
      const service = new DownloadService(getMockDBConnection());
      const mockDownload = createMockDownloadRecord();

      const findStub = sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(mockDownload);
      const claimedStub = sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam');
      const membershipStub = sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload');

      const result = await service.getAuthorizedDownload(mockDownload.download_id, 99);

      expect(result).to.eql(mockDownload);
      expect(findStub).to.have.been.calledOnceWithExactly(mockDownload.download_id, false);
      expect(claimedStub).not.to.have.been.called;
      expect(membershipStub).not.to.have.been.called;
    });

    it('throws HTTP404 for a system admin when the download does not exist', async () => {
      isSystemAdministratorStub.resolves(true);
      const service = new DownloadService(getMockDBConnection());

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(null);

      try {
        await service.getAuthorizedDownload('nonexistent', 99);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP404);
      }
    });

    it('throws HTTP403 when unauthenticated user accesses team-based download', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);

      try {
        await service.getAuthorizedDownload('aaaa0000-0000-0000-0000-000000000042', null);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP403);
      }
    });

    it('throws HTTP403 when user is not a team member', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload').resolves(false);

      try {
        await service.getAuthorizedDownload('aaaa0000-0000-0000-0000-000000000042', 99);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP403);
      }
    });
  });

  describe('isUserAuthorizedForDownload', () => {
    it('returns false when the download does not exist', async () => {
      const mockDBConnection = getMockDBConnection();
      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(null);
      const claimedStub = sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam');
      const membershipStub = sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload');
      const service = new DownloadService(mockDBConnection);

      const result = await service.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', null);

      expect(result).to.be.false;
      expect(claimedStub).not.to.have.been.called;
      expect(membershipStub).not.to.have.been.called;
    });

    it('returns true for an unclaimed download without checking team membership', async () => {
      const mockDBConnection = getMockDBConnection();
      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(false);
      const membershipStub = sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload');
      const service = new DownloadService(mockDBConnection);

      const result = await service.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', null);

      expect(result).to.be.true;
      expect(membershipStub).not.to.have.been.called;
    });

    it('returns false for an anonymous request to a claimed download', async () => {
      const mockDBConnection = getMockDBConnection();
      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      const membershipStub = sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload');
      const service = new DownloadService(mockDBConnection);

      const result = await service.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', null);

      expect(result).to.be.false;
      expect(membershipStub).not.to.have.been.called;
    });

    it('finds the download whatever its versions are decided as, without reading the caller role', async () => {
      const findStub = sinon
        .stub(DownloadRepository.prototype, 'findDownloadById')
        .resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(false);
      const service = new DownloadService(getMockDBConnection());

      await service.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', null);

      expect(findStub).to.have.been.calledOnceWithExactly('aaaa0000-0000-0000-0000-000000000001', false);
      expect(isSystemAdministratorStub).not.to.have.been.called;
    });

    it('returns the repository membership result for an authenticated request to a claimed download', async () => {
      const mockDBConnection = getMockDBConnection();
      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);
      const membershipStub = sinon.stub(DownloadRepository.prototype, 'isUserAuthorizedForDownload').resolves(true);
      const service = new DownloadService(mockDBConnection);

      const result = await service.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', 42);

      expect(result).to.be.true;
      expect(membershipStub).to.have.been.calledOnceWith('aaaa0000-0000-0000-0000-000000000001', 42);
    });
  });

  describe('linkDownloadToNewTeam', () => {
    it('creates a team and links it to the download', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const createTeamStub = sinon
        .stub(TeamService.prototype, 'createTeam')
        .resolves({ team_id: 'team-1', name: 'Team for bulk dl-uuid', description: 'desc', member_count: 1 });
      const createDownloadTeamStub = sinon.stub(DownloadRepository.prototype, 'createDownloadTeam').resolves();

      await service.linkDownloadToNewTeam('dl-uuid', 42, 'Team for bulk dl-uuid', 'Team for download');

      expect(createTeamStub).to.have.been.calledOnceWith({
        name: 'Team for bulk dl-uuid',
        description: 'Team for download',
        system_user_ids: [42]
      });
      expect(createDownloadTeamStub).to.have.been.calledOnceWith('dl-uuid', 'team-1');
    });
  });

  describe('claimDownload', () => {
    it('creates team and links when download is anonymous (no teams)', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const findStub = sinon
        .stub(DownloadRepository.prototype, 'findDownloadById')
        .resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(false);
      const linkStub = sinon.stub(service, 'linkDownloadToNewTeam').resolves();

      await service.claimDownload('aaaa0000-0000-0000-0000-000000000042', 42);

      expect(findStub).to.have.been.calledOnceWithExactly('aaaa0000-0000-0000-0000-000000000042', true);

      expect(linkStub).to.have.been.calledOnceWith(
        'aaaa0000-0000-0000-0000-000000000042',
        42,
        'Team for download aaaa0000-0000-0000-0000-000000000042',
        'Team created when claiming anonymous download'
      );
    });

    it('throws HTTP404 when download not found', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(null);

      try {
        await service.claimDownload('nonexistent', 42);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP404);
      }
    });

    it('throws HTTP409 when download already has teams', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(DownloadRepository.prototype, 'findDownloadById').resolves(createMockDownloadRecord());
      sinon.stub(DownloadRepository.prototype, 'isDownloadClaimedByTeam').resolves(true);

      try {
        await service.claimDownload('aaaa0000-0000-0000-0000-000000000042', 42);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP409);
      }
    });
  });

  describe('listDownloadParquetUrls', () => {
    const DOWNLOAD_ID = 'dl-1';
    const VERSION_ID = 'ver-1';

    it('returns feature_type, url, and expires_at per Parquet artifact', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const artifacts = [
        {
          artifact_id: 'art-1',
          object_key: `downloads/${DOWNLOAD_ID}/versions/${VERSION_ID}/Animal/data.parquet`
        },
        {
          artifact_id: 'art-2',
          object_key: `downloads/${DOWNLOAD_ID}/versions/${VERSION_ID}/Observation/data.parquet`
        }
      ];

      sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionArtifacts').resolves(artifacts);
      const signedUrlStub = sinon
        .stub(ObjectStorageService.prototype, 'getSignedUrl')
        .callsFake(async (_bucket, key) => `https://s3.example.com/${key}?sig=x`);

      const result = await service.listDownloadParquetUrls(DOWNLOAD_ID, VERSION_ID);

      expect(signedUrlStub).to.have.been.calledTwice;
      expect(result).to.have.length(2);
      expect(result[0].feature_type).to.equal('Animal');
      expect(result[0].url).to.equal(
        `https://s3.example.com/downloads/${DOWNLOAD_ID}/versions/${VERSION_ID}/Animal/data.parquet?sig=x`
      );
      expect(result[0].expires_at).to.be.a('string');
      expect(result[1].feature_type).to.equal('Observation');
    });

    it('passes 1800 seconds as the expiry to getSignedUrl', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionArtifacts').resolves([
        {
          artifact_id: 'art-1',
          object_key: `downloads/${DOWNLOAD_ID}/versions/${VERSION_ID}/Animal/data.parquet`
        }
      ]);

      const signedUrlStub = sinon
        .stub(ObjectStorageService.prototype, 'getSignedUrl')
        .resolves('https://s3.example.com/signed');

      await service.listDownloadParquetUrls(DOWNLOAD_ID, VERSION_ID);

      expect(signedUrlStub.firstCall.args[2]).to.equal(1800);
    });

    it('filters out artifacts whose key does not match the Parquet shape', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      const artifacts = [
        {
          artifact_id: 'art-1',
          object_key: `downloads/${DOWNLOAD_ID}/versions/${VERSION_ID}/Animal/data.parquet`
        },
        {
          artifact_id: 'art-zip',
          object_key: `downloads/${DOWNLOAD_ID}/versions/${VERSION_ID}/exports/exp-1/biohub-exp-1-part-1.zip`
        }
      ];

      sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionArtifacts').resolves(artifacts);
      sinon.stub(ObjectStorageService.prototype, 'getSignedUrl').resolves('https://s3.example.com/signed');

      const result = await service.listDownloadParquetUrls(DOWNLOAD_ID, VERSION_ID);

      expect(result).to.have.length(1);
      expect(result[0].feature_type).to.equal('Animal');
    });

    it('returns an empty array when the download has no artifacts', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new DownloadService(mockDBConnection);

      sinon.stub(DownloadVersionRepository.prototype, 'listDownloadVersionArtifacts').resolves([]);

      const result = await service.listDownloadParquetUrls(DOWNLOAD_ID, VERSION_ID);

      expect(result).to.deep.equal([]);
    });
  });
});
