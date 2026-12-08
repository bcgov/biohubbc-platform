// Acceptance tests for SIMSBIOHUB-1214 — a download version carries a nullable
// ticket_id and a decision (pending, approved, denied). Self-serve versions are
// created approved with no ticket, and every version that existed before the
// migration stays approved with no ticket. A system admin sets the decision, a repeat
// changes nothing, and the decision never touches the version's build.
//
// The test connection is the API user, a non-admin. A test acts as a system admin by giving
// that user the `System Administrator` role inside its transaction.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import * as parquetjs from '@dsnp/parquetjs';
import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { ensureHTTPError } from '../../errors/http-error';
import { DownloadStatusEnum } from '../../models/download-status';
import { DownloadVersionDecision } from '../../models/download-version';
import { PolicyEffect } from '../../models/policy-statement';
import { DownloadRepository } from '../../repositories/download/download-repository';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadPipelineService } from '../../services/download/download-pipeline-service';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadService } from '../../services/download/download-service';
import { ObjectStorageService } from '../../services/object-storage/object-storage-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';
import { createTestFeature, createTestSubmission } from '../helpers/test-submission-helpers';

describe('Download version decision (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let downloadService: DownloadService;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    downloadService = new DownloadService(connection);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  /** Give the test user the System Administrator role for the rest of the transaction. */
  async function becomeSystemAdmin(): Promise<void> {
    const result = await connection.sql(SQL`
      INSERT INTO system_user_role (system_user_id, system_role_id)
      SELECT ${connection.systemUserId()}, system_role_id
      FROM system_role
      WHERE name = 'System Administrator';
    `);
    expect(result.rowCount, 'System Administrator role row').to.equal(1);
    // A fresh service, so nothing the earlier one may hold about the caller carries over.
    downloadService = new DownloadService(connection);
  }

  /** Create a policy-backed download with no version. */
  async function createPolicyDownload(): Promise<string> {
    const { policy_id } = await new DownloadPolicyService(connection).createDownloadPolicy({
      name: `Version decision ${Date.now()}-${randomUUID().slice(0, 8)}`,
      description: null,
      expressionId: null
    });
    const { download_id } = await downloadService.createDownload({
      policyId: policy_id,
      format: 'parquet',
      requestedBy: connection.systemUserId()
    });
    return download_id;
  }

  /** Create a pending version of the download, linked to a new ticket: a data release awaiting review. */
  async function createPendingRelease(downloadId: string): Promise<string> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Data release ${randomUUID().slice(0, 8)}`,
      description: null,
      priority: 'medium'
    });
    const version = await new DownloadVersionRepository(connection).createDownloadVersion(
      downloadId,
      ticket.ticket_id,
      'pending'
    );
    return version.download_version_id;
  }

  /** The stored decision and revision count of a version, read below the service. */
  async function readDecision(
    downloadVersionId: string
  ): Promise<{ decision: DownloadVersionDecision; revision_count: number }> {
    const result = await connection.sql(SQL`
      SELECT decision, revision_count
      FROM download_version
      WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
    return result.rows[0];
  }

  /** What a build leaves on a version: its lifecycle columns, its stored feature set and its files. */
  async function readBuild(downloadVersionId: string): Promise<{
    version: Record<string, unknown>;
    artifacts: Record<string, unknown>[];
  }> {
    const version = await connection.sql(SQL`
      SELECT status, feature_count, started_at, completed_at, materialized_at,
             rb_cardinality(feature_ids) AS feature_ids_cardinality
      FROM download_version
      WHERE download_version_id = ${downloadVersionId};
    `);
    const artifacts = await connection.sql(SQL`
      SELECT download_version_artifact.download_version_artifact_id,
             download_version_artifact.artifact_id,
             download_version_artifact.feature_type_name,
             download_version_artifact.feature_count,
             download_version_artifact.record_end_date,
             download_version_artifact.revision_count,
             artifact.object_key,
             artifact.byte_size,
             artifact.checksum_sha256,
             artifact.artifact_status
      FROM download_version_artifact
      INNER JOIN artifact ON artifact.artifact_id = download_version_artifact.artifact_id
      WHERE download_version_artifact.download_version_id = ${downloadVersionId}
      ORDER BY download_version_artifact.feature_type_name, download_version_artifact.download_version_artifact_id;
    `);
    return { version: version.rows[0], artifacts: artifacts.rows };
  }

  /**
   * Build a version the way the download job does, step by step through the pipeline service on
   * the test transaction: processing, store the feature set, one Parquet file per feature type,
   * ready. The Parquet writer and the object-store upload are stubbed; the artifact rows are real.
   */
  async function buildVersion(downloadId: string, downloadVersionId: string, featureTypeName: string): Promise<void> {
    const mockWriter = {
      appendRow: sinon.stub().resolves(),
      close: sinon.stub().resolves(),
      setMetadata: sinon.stub()
    };
    sinon.stub(parquetjs.ParquetWriter, 'openStream').resolves(mockWriter as unknown as parquetjs.ParquetWriter);
    sinon.stub(ObjectStorageService.prototype, 'uploadStream').resolves();

    const pipelineService = new DownloadPipelineService(connection);

    await pipelineService.transitionDownloadVersionStatus(downloadVersionId, DownloadStatusEnum.PROCESSING, [
      DownloadStatusEnum.PENDING
    ]);

    const source = await new DownloadRepository(connection).getDownloadSource(downloadId);
    // A statement with no expression selects every feature of the type.
    const featureCount = await pipelineService.storeDownloadVersionFeatureSet({
      downloadVersionId,
      source,
      statements: [
        {
          policy_statement_id: '00000000-0000-0000-0000-000000000001',
          effect: PolicyEffect.ALLOW,
          urn_submission_id: '*',
          urn_feature_type: featureTypeName,
          urn_feature_id: '*',
          expression_id: null
        }
      ]
    });
    const fileFeatureSets = await pipelineService.listDownloadVersionFileFeatureSets(downloadVersionId, [
      featureTypeName
    ]);
    for (const fileFeatureSet of fileFeatureSets) {
      await pipelineService.writeFeatureTypeParquet({
        downloadId,
        downloadVersionId,
        properties: [],
        featureTypeName: fileFeatureSet.featureTypeName,
        featureIds: fileFeatureSet.featureIds,
        featureCount: fileFeatureSet.featureCount
      });
    }

    await pipelineService.transitionDownloadVersionStatus(
      downloadVersionId,
      DownloadStatusEnum.READY,
      [DownloadStatusEnum.PROCESSING],
      { featureCount }
    );
  }

  it('AC1 — self-serve versions are approved, no ticket', async () => {
    // Keep the request off the real queue: the transaction is rolled back.
    sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
      status: 'published',
      jobId: 'job-1'
    });

    const { download_id } = await downloadService.createDownloadRequest({
      name: `Self-serve request ${Date.now()}-${randomUUID().slice(0, 8)}`,
      description: null,
      expression: null,
      requestedBy: connection.systemUserId()
    });

    // The version the request created.
    const { versions: created } = await downloadService.listDownloadVersions(download_id);
    expect(created).to.have.length(1);
    expect(created[0].decision).to.equal('approved');

    const firstVersion = await downloadService.getDownloadVersion(download_id, created[0].download_version_id);
    expect(firstVersion.download_version_id).to.equal(created[0].download_version_id);
    expect(firstVersion.decision).to.equal('approved');

    // A rerun with no ticket and an approved decision.
    const rerun = await downloadService.rerunDownload(download_id, null, 'approved');
    expect(rerun.download_version_id).to.not.equal(created[0].download_version_id);

    const secondVersion = await downloadService.getDownloadVersion(download_id, rerun.download_version_id);
    expect(secondVersion.download_version_id).to.equal(rerun.download_version_id);
    expect(secondVersion.decision).to.equal('approved');

    const { versions } = await downloadService.listDownloadVersions(download_id);
    expect(versions).to.have.length(2);
    for (const version of versions) {
      expect(version.decision).to.equal('approved');
    }

    // The ticket is not on the version the API returns, so read the column.
    const tickets = await connection.sql(SQL`
      SELECT ticket_id FROM download_version WHERE download_id = ${download_id};
    `);
    expect(tickets.rows).to.deep.equal([{ ticket_id: null }, { ticket_id: null }]);
  });

  it('AC7 — existing versions stay available', async () => {
    // The columns the migration adds.
    const columns = await connection.sql(SQL`
      SELECT column_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'biohub'
        AND table_name = 'download_version'
        AND column_name IN ('decision', 'ticket_id');
    `);
    const decisionColumn = columns.rows.find((column) => column.column_name === 'decision');
    const ticketIdColumn = columns.rows.find((column) => column.column_name === 'ticket_id');

    expect(decisionColumn, 'download_version.decision should exist').to.not.be.undefined;
    expect(decisionColumn.is_nullable).to.equal('NO');
    expect(decisionColumn.column_default).to.be.null;

    expect(ticketIdColumn, 'download_version.ticket_id should exist').to.not.be.undefined;
    expect(ticketIdColumn.is_nullable).to.equal('YES');

    // A version in the state the migration leaves existing rows in (approved, no ticket) is still
    // found by a non-admin.
    const existingDownloadId = await createPolicyDownload();
    await new DownloadVersionRepository(connection).createDownloadVersion(existingDownloadId, null, 'approved');
    const download = await downloadService.findDownloadById(existingDownloadId);
    expect(download).to.not.be.null;
    expect(download!.download_id).to.equal(existingDownloadId);
  });

  it('AC3 — admins decide; repeat changes nothing', async () => {
    const downloadId = await createPolicyDownload();
    const downloadVersionId = await createPendingRelease(downloadId);
    expect((await readDecision(downloadVersionId)).decision).to.equal('pending');

    await becomeSystemAdmin();

    // A release that is not built yet cannot be approved: its contents are not fixed until the build is ready.
    try {
      await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'approved');
      expect.fail('approving an unbuilt release should be refused');
    } catch (error) {
      expect(error).to.be.instanceOf(ApiConflictError);
    }
    expect((await readDecision(downloadVersionId)).decision).to.equal('pending');
    await connection.sql(
      SQL`UPDATE download_version SET status = 'ready' WHERE download_version_id = ${downloadVersionId};`
    );

    // Approve.
    const approved = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'approved');
    expect(approved).to.eql({ download_version_id: downloadVersionId, decision: 'approved' });
    const afterApproval = await readDecision(downloadVersionId);
    expect(afterApproval.decision).to.equal('approved');

    // The same decision again: same answer, and the row is not written.
    const repeated = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'approved');
    expect(repeated).to.eql({ download_version_id: downloadVersionId, decision: 'approved' });
    const afterRepeat = await readDecision(downloadVersionId);
    expect(afterRepeat.decision).to.equal('approved');
    expect(afterRepeat.revision_count, 'a repeat leaves revision_count unchanged').to.equal(
      afterApproval.revision_count
    );

    // An approved release is reset to pending before it is denied.
    const cleared = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'pending');
    expect(cleared).to.eql({ download_version_id: downloadVersionId, decision: 'pending' });
    expect((await readDecision(downloadVersionId)).decision).to.equal('pending');

    // Deny.
    const denied = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'denied');
    expect(denied).to.eql({ download_version_id: downloadVersionId, decision: 'denied' });
    expect((await readDecision(downloadVersionId)).decision).to.equal('denied');

    // Reset to pending.
    const reset = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'pending');
    expect(reset).to.eql({ download_version_id: downloadVersionId, decision: 'pending' });
    expect((await readDecision(downloadVersionId)).decision).to.equal('pending');
  });

  it('AC3 — admins decide; repeat changes nothing: a version of another download answers 404 and keeps its decision', async () => {
    const downloadId = await createPolicyDownload();
    const downloadVersionId = await createPendingRelease(downloadId);
    const otherDownloadId = await createPolicyDownload();

    await becomeSystemAdmin();

    let error: unknown;
    let resolved = false;
    try {
      await downloadService.updateDownloadVersionDecision(otherDownloadId, downloadVersionId, 'approved');
      resolved = true;
    } catch (caught) {
      error = caught;
    }

    expect(resolved, 'the wrong download should reject').to.be.false;
    expect(ensureHTTPError(error).status, 'the wrong download should answer 404').to.equal(404);
    expect((await readDecision(downloadVersionId)).decision).to.equal('pending');
  });

  it('AC6 — the decision does not touch the build', async () => {
    const publishStub = sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
      status: 'published',
      jobId: 'job-1'
    });

    const submissionId = await createTestSubmission(connection);
    await createTestFeature(connection, submissionId, 'survey', { name: 'Release survey' });

    const downloadId = await createPolicyDownload();
    const downloadVersionId = await createPendingRelease(downloadId);

    // A pending version builds like any other.
    await buildVersion(downloadId, downloadVersionId, 'survey');

    const built = await readBuild(downloadVersionId);
    expect(built.version.status).to.equal(DownloadStatusEnum.READY);
    expect(built.version.feature_count).to.be.greaterThan(0);
    expect(Number(built.version.feature_ids_cardinality)).to.equal(built.version.feature_count);
    expect(built.version.materialized_at).to.not.be.null;
    expect(built.artifacts).to.have.length(1);
    expect(built.artifacts[0].feature_type_name).to.equal('survey');
    expect((await readDecision(downloadVersionId)).decision, 'the build leaves the decision alone').to.equal('pending');

    // Approving it starts no build and leaves what the build produced as it was.
    await becomeSystemAdmin();
    const approved = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'approved');
    expect(approved).to.eql({ download_version_id: downloadVersionId, decision: 'approved' });
    expect((await readDecision(downloadVersionId)).decision).to.equal('approved');

    expect(publishStub.called, 'approval publishes no build job').to.be.false;
    expect(await readBuild(downloadVersionId)).to.eql(built);
  });

  it('a release is approved only while its data request is approved: refused with a 409 on a reviewed request, accepted once the request is approved', async () => {
    // pg-boss is not running here. The release the approval stages still lands in the transaction.
    sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
      status: 'published',
      jobId: 'job-1'
    });
    sinon.stub(TagRuleEvaluationService.dependencies, 'publishEvaluateTicketTagRulesJob').resolves({
      status: 'published',
      jobId: 'job-1'
    });

    const ticket = await new TicketService(connection).createTicket({
      subject: `Data release ${randomUUID().slice(0, 8)}`,
      description: null,
      priority: 'medium'
    });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    const dataRequestService = new DataRequestService(connection);
    // One feature type and no expression: the policy needs an allow statement to be approved.
    const dataRequest = await dataRequestService.createDataRequestForTicket(ticket.ticket_id, {
      reason: 'Release approval test',
      requested_by: connection.systemUserId(),
      system_user_ids: [connection.systemUserId()],
      featureTypes: ['survey']
    });
    const downloadId = dataRequest.download_id;

    // A built, pending release on a request that is reviewed, not approved.
    const reviewed = await dataRequestService.updateDataRequestStatus(dataRequest.data_request_id, 'reviewed');
    expect(reviewed.status).to.equal('reviewed');
    const downloadVersionId = await createPendingRelease(downloadId);
    await connection.sql(
      SQL`UPDATE download_version SET status = 'ready' WHERE download_version_id = ${downloadVersionId};`
    );

    await becomeSystemAdmin();

    let error: unknown;
    let resolved = false;
    try {
      await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'approved');
      resolved = true;
    } catch (caught) {
      error = caught;
    }

    expect(resolved, 'approving on a reviewed request should reject').to.be.false;
    const httpError = ensureHTTPError(error);
    expect(httpError.status, 'approving on a reviewed request should answer 409').to.equal(409);
    expect(httpError.message).to.equal(
      "This release's data request is reviewed. Approve the data request before approving its release."
    );
    expect((await readDecision(downloadVersionId)).decision).to.equal('pending');

    // The other decisions do not depend on the request's status.
    const denied = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'denied');
    expect(denied).to.eql({ download_version_id: downloadVersionId, decision: 'denied' });
    const reset = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'pending');
    expect(reset).to.eql({ download_version_id: downloadVersionId, decision: 'pending' });

    // Once the request is approved, the same call succeeds.
    const approvedRequest = await dataRequestService.updateDataRequestStatus(dataRequest.data_request_id, 'approved');
    expect(approvedRequest.status).to.equal('approved');

    const approved = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'approved');
    expect(approved).to.eql({ download_version_id: downloadVersionId, decision: 'approved' });
    expect((await readDecision(downloadVersionId)).decision).to.equal('approved');
  });

  it('a self-serve download has no data request, so its release is approved with none', async () => {
    sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
      status: 'published',
      jobId: 'job-1'
    });

    const { download_id } = await downloadService.createDownloadRequest({
      name: `Self-serve request ${Date.now()}-${randomUUID().slice(0, 8)}`,
      description: null,
      expression: null,
      requestedBy: connection.systemUserId()
    });
    const dataRequests = await connection.sql(SQL`
      SELECT data_request_id FROM data_request WHERE download_id = ${download_id};
    `);
    expect(dataRequests.rowCount, 'a self-serve download has no data request').to.equal(0);

    const { versions } = await downloadService.listDownloadVersions(download_id);
    expect(versions).to.have.length(1);
    const downloadVersionId = versions[0].download_version_id;
    // No worker runs here. Stand in for the finished build: a release is approved only once it is ready.
    await connection.sql(
      SQL`UPDATE download_version SET status = 'ready' WHERE download_version_id = ${downloadVersionId};`
    );

    await becomeSystemAdmin();

    // Created approved; reset it, then approve it again through the decision route's service.
    const reset = await downloadService.updateDownloadVersionDecision(download_id, downloadVersionId, 'pending');
    expect(reset).to.eql({ download_version_id: downloadVersionId, decision: 'pending' });

    const approved = await downloadService.updateDownloadVersionDecision(download_id, downloadVersionId, 'approved');
    expect(approved).to.eql({ download_version_id: downloadVersionId, decision: 'approved' });
    expect((await readDecision(downloadVersionId)).decision).to.equal('approved');
  });
});
