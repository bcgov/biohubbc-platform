// Regression tests for SIMSBIOHUB-1215 — deleting a data request withdraws what it gave, for good.
//
//   - A release of a deleted request cannot be decided again: its decision stays `denied`.
//   - A request's policy cannot be deleted from the policy route: the request is deleted from its
//     own route, which also denies its releases.
//
// The test connection is the API user, a non-admin. A test acts as a system admin by giving that
// user the `System Administrator` role inside its transaction, and stops by removing it. The
// "member of the requesting team" is the connection's own user: the requester and only member.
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
import { ensureHTTPError } from '../../errors/http-error';
import { DataRequest } from '../../models/data-request';
import { DownloadVersionDecision } from '../../models/download-version';
import { PolicyStatus } from '../../models/policy';
import { PolicyService } from '../../services/access-policy/policy-service';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';
import { createPolicy } from '../helpers/test-rbac-helpers';

describe('Data request withdrawal (integration)', function () {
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

  /** Run an action with the test user holding the System Administrator role, then remove the role. */
  async function asSystemAdmin<T>(action: () => Promise<T>): Promise<T> {
    const granted = await connection.sql(SQL`
      INSERT INTO system_user_role (system_user_id, system_role_id)
      SELECT ${connection.systemUserId()}, system_role_id
      FROM system_role
      WHERE name = 'System Administrator';
    `);
    expect(granted.rowCount, 'System Administrator role row').to.equal(1);

    const removeRole = () =>
      connection.sql(SQL`
        DELETE FROM system_user_role
        WHERE system_user_id = ${connection.systemUserId()}
          AND system_role_id = (SELECT system_role_id FROM system_role WHERE name = 'System Administrator');
      `);

    let result: T;
    try {
      result = await action();
    } catch (error) {
      // The caller asserts on the action's error. A 409 leaves the transaction usable, so the role must still go.
      await removeRole().catch(() => undefined);
      throw error;
    }
    await removeRole();
    return result;
  }

  /** Create a `requested` request on a new ticket. The requester and only team member is the test user. */
  async function createRequest(): Promise<DataRequest> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Data request withdrawal ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a data request withdrawal test',
      priority: 'medium'
    });
    const requester = connection.systemUserId();

    return new DataRequestService(connection).createDataRequestForTicket(ticket.ticket_id, {
      reason: 'Withdrawal test request',
      requested_by: requester,
      system_user_ids: [requester],
      featureTypes: ['survey'],
      expression: null
    });
  }

  /** Set a request's status the way the status route does: as a system admin, through the service. */
  async function moveStatus(dataRequestId: string, status: PolicyStatus): Promise<DataRequest> {
    return asSystemAdmin(() => new DataRequestService(connection).updateDataRequestStatus(dataRequestId, status));
  }

  /** The ids of every version of a download, read below the service. */
  async function versionIds(downloadId: string): Promise<string[]> {
    const result = await connection.sql(SQL`
      SELECT download_version_id FROM download_version WHERE download_id = ${downloadId};
    `);
    return result.rows.map((row) => row.download_version_id as string);
  }

  /** Stage a release (reviewed, then approved) and return the id of the one version the approval created. */
  async function stageRelease(dataRequest: DataRequest): Promise<string> {
    await moveStatus(dataRequest.data_request_id, 'reviewed');
    const before = await versionIds(dataRequest.download_id);

    await moveStatus(dataRequest.data_request_id, 'approved');
    const after = await versionIds(dataRequest.download_id);

    const staged = after.filter((downloadVersionId) => !before.includes(downloadVersionId));
    expect(staged, 'reviewed -> approved should stage exactly one version').to.have.length(1);

    // No worker runs here. Stand in for the finished build: a release is approved only once it is ready.
    await connection.sql(SQL`UPDATE download_version SET status = 'ready' WHERE download_version_id = ${staged[0]};`);
    return staged[0];
  }

  /** Set a release's decision as a system admin. */
  async function decide(downloadId: string, downloadVersionId: string, decision: DownloadVersionDecision) {
    return asSystemAdmin(() =>
      new DownloadService(connection).updateDownloadVersionDecision(downloadId, downloadVersionId, decision)
    );
  }

  /** The stored decision of a version, read below the service. */
  async function storedDecision(downloadVersionId: string): Promise<string> {
    const result = await connection.sql(SQL`
      SELECT decision FROM download_version WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
    return result.rows[0].decision;
  }

  /** Whether a row is still active (not ended), read below the service. */
  async function isPolicyActive(policyId: string): Promise<boolean> {
    const result = await connection.sql(SQL`
      SELECT record_end_date FROM policy WHERE policy_id = ${policyId};
    `);
    expect(result.rowCount, 'policy row').to.equal(1);
    return result.rows[0].record_end_date === null;
  }

  async function isDataRequestActive(dataRequestId: string): Promise<boolean> {
    const result = await connection.sql(SQL`
      SELECT record_end_date FROM data_request WHERE data_request_id = ${dataRequestId};
    `);
    expect(result.rowCount, 'data_request row').to.equal(1);
    return result.rows[0].record_end_date === null;
  }

  /** The request's download as the team member's download list holds it, or undefined when it is absent. */
  async function memberListing(downloadId: string) {
    const { downloads } = await new DownloadService(connection).getDownloadsByTeamMembership(connection.systemUserId());
    return downloads.find((download) => download.download_id === downloadId);
  }

  /** Assert the call rejects with an error the API maps to the given HTTP status. */
  async function expectHttpStatus(call: () => Promise<unknown>, status: number, label: string): Promise<void> {
    let error: unknown;
    let resolved = false;
    try {
      await call();
      resolved = true;
    } catch (caught) {
      error = caught;
    }
    expect(resolved, `${label} should reject, but it resolved`).to.equal(false);
    expect(ensureHTTPError(error).status, `${label} should answer ${status}`).to.equal(status);
  }

  // ── A deleted request's releases stay denied ─────────────────────────

  describe('a release decision after the request is deleted', () => {
    it('refuses every decision with a 409 and leaves the release revoked; the member still gets nothing', async () => {
      const dataRequest = await createRequest();
      const downloadId = dataRequest.download_id;
      const releaseId = await stageRelease(dataRequest);
      await decide(downloadId, releaseId, 'approved');
      expect((await memberListing(downloadId))?.download_version_id, 'listed before the delete').to.equal(releaseId);

      await asSystemAdmin(() => new DataRequestService(connection).deleteDataRequest(dataRequest.data_request_id));
      expect(await storedDecision(releaseId), 'the delete revokes the approved release').to.equal('revoked');

      await expectHttpStatus(
        () => decide(downloadId, releaseId, 'approved'),
        409,
        'decision approved after the delete'
      );
      expect(await storedDecision(releaseId), 'after the refused approval').to.equal('revoked');

      await expectHttpStatus(() => decide(downloadId, releaseId, 'pending'), 409, 'decision pending after the delete');
      expect(await storedDecision(releaseId), 'after the refused reset').to.equal('revoked');

      await expectHttpStatus(() => decide(downloadId, releaseId, 'denied'), 409, 'decision denied after the delete');
      expect(await storedDecision(releaseId), 'after the refused denial').to.equal('revoked');

      // A repeat of the stored decision is refused too.
      await expectHttpStatus(() => decide(downloadId, releaseId, 'revoked'), 409, 'decision revoked after the delete');
      expect(await storedDecision(releaseId), 'after the refused repeat').to.equal('revoked');

      // The member of the requesting team, a non-admin, still gets nothing.
      await expectHttpStatus(
        () => new DownloadService(connection).getDownloadVersion(downloadId, releaseId),
        404,
        'getDownloadVersion as the team member'
      );
      expect(await memberListing(downloadId), 'listed after the delete').to.be.undefined;
    });

    it('still decides a release of a live request: approved, then back to pending', async () => {
      // Another request is deleted alongside, so the guard's answer is this download's own.
      const deleted = await createRequest();
      await asSystemAdmin(() => new DataRequestService(connection).deleteDataRequest(deleted.data_request_id));

      const dataRequest = await createRequest();
      const releaseId = await stageRelease(dataRequest);

      const approved = await decide(dataRequest.download_id, releaseId, 'approved');
      expect(approved).to.deep.equal({ download_version_id: releaseId, decision: 'approved' });
      expect(await storedDecision(releaseId)).to.equal('approved');

      const reset = await decide(dataRequest.download_id, releaseId, 'pending');
      expect(reset).to.deep.equal({ download_version_id: releaseId, decision: 'pending' });
      expect(await storedDecision(releaseId)).to.equal('pending');
    });
  });

  // ── A request's policy is deleted only with the request ──────────────

  describe('deleting a data request’s policy', () => {
    it('PolicyService.deletePolicy answers 409 and leaves the policy, the request and its releases as they were', async () => {
      const dataRequest = await createRequest();
      const downloadId = dataRequest.download_id;
      const releaseId = await stageRelease(dataRequest);
      await decide(downloadId, releaseId, 'approved');

      await expectHttpStatus(
        () => asSystemAdmin(() => new PolicyService(connection).deletePolicy(dataRequest.policy_id)),
        409,
        'deletePolicy(a data request’s policy)'
      );

      expect(await isPolicyActive(dataRequest.policy_id), 'the policy is still active').to.equal(true);
      expect(await isDataRequestActive(dataRequest.data_request_id), 'the request is still active').to.equal(true);
      const read = await new DataRequestService(connection).getDataRequestById(dataRequest.data_request_id);
      expect(read.status, 'the request keeps its status').to.equal('approved');
      expect(await storedDecision(releaseId), 'the release keeps its decision').to.equal('approved');
      expect((await memberListing(downloadId))?.download_version_id, 'the member still has the release').to.equal(
        releaseId
      );
    });

    it('DataRequestService.deleteDataRequest still ends the request and its policy, and revokes its approved release', async () => {
      const dataRequest = await createRequest();
      const releaseId = await stageRelease(dataRequest);
      await decide(dataRequest.download_id, releaseId, 'approved');

      await asSystemAdmin(() => new DataRequestService(connection).deleteDataRequest(dataRequest.data_request_id));

      expect(await isDataRequestActive(dataRequest.data_request_id), 'the request has ended').to.equal(false);
      expect(await isPolicyActive(dataRequest.policy_id), 'the policy has ended').to.equal(false);
      expect(await storedDecision(releaseId)).to.equal('revoked');
    });

    it('PolicyService.deletePolicy still deletes a policy that belongs to no data request', async () => {
      // A request exists alongside, so the guard's answer is this policy's own.
      await createRequest();
      const policyId = await createPolicy(connection, `dr-withdrawal-no-request-${randomUUID().slice(0, 8)}`);

      await new PolicyService(connection).deletePolicy(policyId);

      expect(await isPolicyActive(policyId), 'the policy has ended').to.equal(false);
    });
  });
});
