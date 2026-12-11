// Integration tests for SIMSBIOHUB-1215 — the administrative data request reads name the request's
// latest release. `latest_download_version_id` is the newest active version of the request's
// download, or null while the download is still a draft with no version.
//
// The test connection is the API user, a non-admin.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { DataRequest } from '../../models/data-request';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';

describe('Data request latest release (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let service: DataRequestService;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // pg-boss is not running in the `make test-db` environment, and the transaction is rolled back.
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
    service = new DataRequestService(connection);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  /** Create a request on a new ticket. The reason is unique, so the list read can be filtered down to it. */
  async function createRequest(): Promise<DataRequest> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Data request latest release ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a data request latest release test',
      priority: 'medium'
    });

    return service.createDataRequestForTicket(ticket.ticket_id, {
      reason: `Latest release test ${randomUUID()}`,
      requested_by: connection.systemUserId(),
      system_user_ids: [connection.systemUserId()],
      featureTypes: ['survey'],
      expression: null
    });
  }

  /**
   * Insert a release of a request with an explicit create_date offset. Postgres `now()` is frozen for the
   * duration of the test transaction, so version recency must be set at INSERT time via raw SQL.
   */
  async function insertReleaseAt(dataRequest: DataRequest, offset: string): Promise<string> {
    const result = await connection.sql(SQL`
      INSERT INTO download_version (download_id, status, decision, ticket_id, create_date)
      VALUES (${dataRequest.download_id}, 'pending', 'pending', ${dataRequest.ticket_id}, now() + ${offset}::interval)
      RETURNING download_version_id;
    `);
    return result.rows[0].download_version_id;
  }

  /** The request's row in the list read, found by its unique reason. */
  async function listRow(dataRequest: DataRequest) {
    const list = await service.getDataRequestList({ keyword: dataRequest.reason }, { page: 1, limit: 10 });

    expect(list.total, 'requests matching the unique reason').to.equal(1);
    expect(list.data_requests).to.have.length(1);

    return list.data_requests[0];
  }

  // ── Tests ────────────────────────────────────────────────────────────

  it('is null on the item and the list before any release is staged', async () => {
    const dataRequest = await createRequest();

    const item = await service.getDataRequestListItem(dataRequest.data_request_id);
    const row = await listRow(dataRequest);

    expect(item.download_id).to.equal(dataRequest.download_id);
    expect(item).to.have.property('latest_download_version_id', null);
    expect(row.data_request_id).to.equal(dataRequest.data_request_id);
    expect(row).to.have.property('latest_download_version_id', null);
  });

  it('is the newest version on the item and the list after two releases are staged', async () => {
    const dataRequest = await createRequest();
    // The newer release is inserted first, so the read cannot pass by returning the last row written.
    const newerVersionId = await insertReleaseAt(dataRequest, '2 seconds');
    const olderVersionId = await insertReleaseAt(dataRequest, '1 second');

    const item = await service.getDataRequestListItem(dataRequest.data_request_id);
    const row = await listRow(dataRequest);

    expect(newerVersionId).to.not.equal(olderVersionId);
    expect(item.latest_download_version_id).to.equal(newerVersionId);
    expect(row.latest_download_version_id).to.equal(newerVersionId);
  });

  it('leaves out an ended version and the versions of another request', async () => {
    const dataRequest = await createRequest();
    const otherRequest = await createRequest();
    const activeVersionId = await insertReleaseAt(dataRequest, '1 second');
    const endedVersionId = await insertReleaseAt(dataRequest, '2 seconds');
    await insertReleaseAt(otherRequest, '3 seconds');
    await connection.sql(SQL`
      UPDATE download_version SET record_end_date = now() WHERE download_version_id = ${endedVersionId};
    `);

    const item = await service.getDataRequestListItem(dataRequest.data_request_id);
    const row = await listRow(dataRequest);

    expect(item.latest_download_version_id).to.equal(activeVersionId);
    expect(row.latest_download_version_id).to.equal(activeVersionId);
  });
});
