// Integration test for the access filter invariant: a secured feature never reaches a user who has
// not been granted it, except in a data request's release, which a system admin approves knowing it
// may exceed the requester's access.
//
// Each kind of download version the system creates is one test here. Every version is created the
// way production creates it and then built with storeDownloadVersionFeatureSet. The test asserts
// whether the ungranted secured feature is in the stored set. The last test fails when a new
// production path creates download versions, so a new kind of download cannot ship without a row.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running, migrations applied)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { DataRequest } from '../../models/data-request';
import { PolicyStatus } from '../../models/policy';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { DownloadRepository } from '../../repositories/download/download-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadPipelineService } from '../../services/download/download-pipeline-service';
import { DownloadScheduleService } from '../../services/download/download-schedule-service';
import { DownloadService } from '../../services/download/download-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { createPolicy, createPolicyStatement, secureFeature, setupFullAccess } from '../helpers/test-rbac-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/**
 * Every production call that creates a download version, as `<file>: <call>`. A new entry means a
 * new kind of download version: add a test for it above before adding it here.
 */
const VERSION_CREATING_CALLS = [
  "services/data-request-service.ts: this.downloadService.rerunDownload(dataRequest.download_id, dataRequest.ticket_id, 'pending')",
  "services/download/download-schedule-service.ts: this.downloadService.rerunDownload(schedule.download_id, ticket.ticket_id, 'pending')",
  "services/download/download-service.ts: this.rerunDownload(download_id, null, 'approved')",
  'services/download/download-service.ts: this.downloadVersionRepository.createDownloadVersion(downloadId, ticketId, decision)'
];

describe('Access filter invariant (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // pg-boss is not running in the `make test-db` environment, and the transaction is rolled back.
    sinon
      .stub(DownloadService.dependencies, 'publishProcessDownloadJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(TagRuleEvaluationService.dependencies, 'publishEvaluateTicketTagRulesJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  interface Fixture {
    featureTypeName: string;
    requestedBy: number;
    unsecuredId: number;
    securedGrantedId: number;
    securedNotGrantedId: number;
  }

  /**
   * One feature type no other data uses, holding three current features, and a requesting user with
   * no team but the one granting a single submission:
   *
   * - an unsecured feature
   * - a secured feature in the submission the user is granted
   * - a secured feature in a submission the user has no grant for
   */
  async function createFixture(): Promise<Fixture> {
    const featureTypeName = `afi_${randomUUID().replaceAll('-', '')}`;
    await connection.sql(SQL`
      INSERT INTO feature_type (name, display_name, create_user)
      VALUES (${featureTypeName}, 'Access filter invariant', ${connection.systemUserId()});
    `);

    const identifier = `access-filter-invariant-${randomUUID()}`;
    const user = await connection.sql(SQL`
      INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, create_user)
      VALUES (
        (SELECT user_identity_source_id FROM user_identity_source WHERE name = 'IDIR'),
        ${identifier},
        ${identifier},
        ${connection.systemUserId()}
      )
      RETURNING system_user_id;
    `);
    const requestedBy: number = user.rows[0].system_user_id;

    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const grantedSubmissionId = await createTestSubmission(connection);
    const grantedUploadId = await createTestUpload(connection, grantedSubmissionId);

    const unsecuredId = await insertFeature(submissionId, uploadId, featureTypeName);
    const securedNotGrantedId = await insertFeature(submissionId, uploadId, featureTypeName);
    const securedGrantedId = await insertFeature(grantedSubmissionId, grantedUploadId, featureTypeName);

    await secureFeature(connection, securedNotGrantedId);
    await secureFeature(connection, securedGrantedId);

    const closureService = new SubmissionFeatureClosureService(connection);
    await closureService.computeClosureForUpload(uploadId);
    await closureService.computeClosureForUpload(grantedUploadId);

    await setupFullAccess(
      connection,
      new SecurityScopeRepository(connection),
      `urn:${grantedSubmissionId}:*:*`,
      requestedBy,
      `access-filter-invariant-team-${randomUUID()}`
    );

    return { featureTypeName, requestedBy, unsecuredId, securedGrantedId, securedNotGrantedId };
  }

  async function insertFeature(submissionId: number, uploadId: string, featureTypeName: string): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (
        submission_id,
        submission_upload_id,
        feature_type_id,
        data,
        data_byte_size,
        record_effective_date
      )
      VALUES (
        ${submissionId},
        ${uploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = ${featureTypeName} AND record_end_date IS NULL),
        '{}'::jsonb,
        500,
        now()
      )
      RETURNING submission_feature_id;
    `);

    return result.rows[0].submission_feature_id;
  }

  /** Run an action with the test user holding the System Administrator role, then remove the role. */
  async function asSystemAdmin<T>(action: () => Promise<T>): Promise<T> {
    await connection.sql(SQL`
      INSERT INTO system_user_role (system_user_id, system_role_id)
      SELECT ${connection.systemUserId()}, system_role_id
      FROM system_role
      WHERE name = 'System Administrator';
    `);

    try {
      return await action();
    } finally {
      await connection.sql(SQL`
        DELETE FROM system_user_role
        WHERE system_user_id = ${connection.systemUserId()}
          AND system_role_id = (SELECT system_role_id FROM system_role WHERE name = 'System Administrator');
      `);
    }
  }

  async function createTicket(): Promise<string> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Access filter invariant ${randomUUID().slice(0, 8)}`,
      description: null,
      priority: 'medium'
    });

    return ticket.ticket_id;
  }

  /** A self-serve download of the fixture's feature type, created as the download request route does. */
  async function createSelfServeDownload(fixture: Fixture): Promise<string> {
    const policyId = await createPolicy(connection, `Access filter invariant ${randomUUID()}`);
    await createPolicyStatement(connection, policyId, `urn:*:${fixture.featureTypeName}:*`);

    const { download_id } = await new DownloadService(connection).createDownloadForPolicy({
      policyId,
      requestedBy: fixture.requestedBy
    });

    return download_id;
  }

  /** A data request for the fixture's feature type, made by the fixture's user. */
  async function createDataRequest(fixture: Fixture): Promise<DataRequest> {
    return new DataRequestService(connection).createDataRequestForTicket(await createTicket(), {
      reason: 'Access filter invariant',
      requested_by: fixture.requestedBy,
      system_user_ids: [fixture.requestedBy],
      featureTypes: [fixture.featureTypeName],
      expression: null
    });
  }

  async function moveStatus(dataRequestId: string, status: PolicyStatus): Promise<void> {
    await asSystemAdmin(() => new DataRequestService(connection).updateDataRequestStatus(dataRequestId, status));
  }

  /** Review and approve a data request, which stages its release, as the status route does. */
  async function approveDataRequest(dataRequest: DataRequest): Promise<void> {
    await moveStatus(dataRequest.data_request_id, 'reviewed');
    await moveStatus(dataRequest.data_request_id, 'approved');
  }

  /** Give a download a due schedule and run one scheduler tick, as the poll job does. */
  async function runScheduledRun(downloadId: string): Promise<void> {
    await asSystemAdmin(() =>
      new DownloadScheduleService(connection).upsertSchedule(downloadId, { cron_expression: '0 2 * * *' })
    );
    await connection.sql(SQL`
      UPDATE download_schedule
      SET next_run_date = now() - interval '1 hour'
      WHERE download_id = ${downloadId} AND record_end_date IS NULL;
    `);

    await new DownloadScheduleService(connection).runDueSchedules();
  }

  interface CreatedVersion {
    download_version_id: string;
    ticket_id: string | null;
  }

  async function listVersions(downloadId: string): Promise<CreatedVersion[]> {
    const result = await connection.sql(SQL`
      SELECT download_version_id, ticket_id FROM download_version WHERE download_id = ${downloadId};
    `);

    return result.rows;
  }

  /**
   * Run a step and return the one version of the download it created. Rows written in one
   * transaction share their create_date, so the version is found by difference, not by date.
   */
  async function versionCreatedBy(downloadId: string, step: () => Promise<unknown>): Promise<CreatedVersion> {
    const before = (await listVersions(downloadId)).map((version) => version.download_version_id);
    await step();
    const created = (await listVersions(downloadId)).filter((version) => !before.includes(version.download_version_id));
    expect(created, `versions the step created for download ${downloadId}`).to.have.length(1);

    return created[0];
  }

  /** Build a version's feature set as the download job does, and return the features it holds. */
  async function buildFeatureSet(downloadId: string, downloadVersionId: string): Promise<number[]> {
    const pipelineService = new DownloadPipelineService(connection);
    const source = await new DownloadRepository(connection).getDownloadSource(downloadId);
    const { statements } = await pipelineService.resolveParquetSchema(source);

    await pipelineService.storeDownloadVersionFeatureSet({ downloadVersionId, source, statements });

    const result = await connection.sql(SQL`
      SELECT rb_to_array(feature_ids) AS ids
      FROM download_version
      WHERE download_version_id = ${downloadVersionId};
    `);

    return result.rows[0].ids ?? [];
  }

  function expectFiltered(ids: number[], fixture: Fixture): void {
    expect(ids, 'the stored set').to.have.members([fixture.unsecuredId, fixture.securedGrantedId]);
    expect(ids, 'the ungranted secured feature').to.not.include(fixture.securedNotGrantedId);
  }

  function expectUnfiltered(ids: number[], fixture: Fixture): void {
    expect(ids, 'the stored set').to.have.members([
      fixture.unsecuredId,
      fixture.securedGrantedId,
      fixture.securedNotGrantedId
    ]);
  }

  /** Every non-test `.ts` file under api/src, as a path relative to it. */
  function sourceFiles(): string[] {
    const root = path.resolve(__dirname, '../..');

    return readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.includes('__integration__'))
      .map((file) => file.split(path.sep).join('/'));
  }

  // ── Tests ────────────────────────────────────────────────────────────

  it("a self-serve download's version is built filtered", async () => {
    const fixture = await createFixture();
    const downloadId = await createSelfServeDownload(fixture);
    const versions = await listVersions(downloadId);

    expect(versions, 'a self-serve download is created with one version').to.have.length(1);
    const [selfServe] = versions;
    expect(selfServe.ticket_id, 'a self-serve version has no ticket').to.be.null;
    expectFiltered(await buildFeatureSet(downloadId, selfServe.download_version_id), fixture);
  });

  it('a scheduled run of a self-serve download is on a ticket and is built filtered', async () => {
    const fixture = await createFixture();
    const downloadId = await createSelfServeDownload(fixture);

    const version = await versionCreatedBy(downloadId, () => runScheduledRun(downloadId));

    expect(version.ticket_id, 'the run is on a ticket').to.not.be.null;
    expectFiltered(await buildFeatureSet(downloadId, version.download_version_id), fixture);
  });

  it("a data request's release is built unfiltered", async () => {
    const fixture = await createFixture();
    const dataRequest = await createDataRequest(fixture);

    const version = await versionCreatedBy(dataRequest.download_id, () => approveDataRequest(dataRequest));

    expect(version.ticket_id, "the release is on the request's ticket").to.equal(dataRequest.ticket_id);
    expectUnfiltered(await buildFeatureSet(dataRequest.download_id, version.download_version_id), fixture);
  });

  it("a scheduled run of a data request's download is on its own ticket and is built unfiltered", async () => {
    const fixture = await createFixture();
    const dataRequest = await createDataRequest(fixture);
    await approveDataRequest(dataRequest);

    const version = await versionCreatedBy(dataRequest.download_id, () => runScheduledRun(dataRequest.download_id));

    expect(version.ticket_id, 'the run is on a ticket of its own').to.not.be.oneOf([null, dataRequest.ticket_id]);
    expectUnfiltered(await buildFeatureSet(dataRequest.download_id, version.download_version_id), fixture);
  });

  it("a data request's release built after the request is deleted is built filtered", async () => {
    const fixture = await createFixture();
    const dataRequest = await createDataRequest(fixture);
    const version = await versionCreatedBy(dataRequest.download_id, () => approveDataRequest(dataRequest));

    await asSystemAdmin(() => new DataRequestService(connection).deleteDataRequest(dataRequest.data_request_id));

    expectFiltered(await buildFeatureSet(dataRequest.download_id, version.download_version_id), fixture);
  });

  it('every production call that creates a download version has a test above', () => {
    const calls = sourceFiles().flatMap((file) =>
      readFileSync(path.resolve(__dirname, '../..', file), 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(
          (line) => /\b(rerunDownload|createDownloadVersion)\(/.test(line) && !/^(async|public|\*|\/\/)/.test(line)
        )
        .map((line) => `${file}: ${line.replace(/^(return\s+)?(const \w+ = )?await\s+/, '').replace(/;$/, '')}`)
    );

    expect(
      calls.sort(),
      'a new call that creates download versions is a new kind of download: give it a test above, then list it'
    ).to.eql([...VERSION_CREATING_CALLS].sort());
  });
});
