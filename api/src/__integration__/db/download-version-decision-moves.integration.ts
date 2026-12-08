// Acceptance tests for SIMSBIOHUB-1245 — the moves a data release's decision may make.
//
//   - `revoked` is reached from `approved` only.
//   - The decision route accepts the Data Release card's moves (pending -> approved, pending -> denied,
//     and a reset of approved, denied or revoked to pending), plus approved -> revoked. Anything else is
//     refused with a 409. A repeat of the stored decision succeeds and writes nothing.
//   - A release is not approved while its data request is denied.
//   - A revoked release that is reset to pending is approved again only once its build is ready.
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
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';

const REVOKED_VALUE: string = 'revoked';
// The cast goes when DownloadVersionDecision gains `revoked`.
const REVOKED = REVOKED_VALUE as DownloadVersionDecision;

describe('Download version decision moves (integration)', function () {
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
      subject: `Decision moves ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a release decision moves test',
      priority: 'medium'
    });
    const requester = connection.systemUserId();

    return new DataRequestService(connection).createDataRequestForTicket(ticket.ticket_id, {
      reason: 'Decision moves test request',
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

  /** Stand in for the build of a version: no worker runs here. */
  async function setBuildStatus(downloadVersionId: string, status: 'pending' | 'ready'): Promise<void> {
    const result = await connection.sql(SQL`
      UPDATE download_version SET status = ${status} WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
  }

  /**
   * A new request, moved to reviewed and then approved, with the one pending release the approval staged.
   * The release is built (`ready`): a release is approved only once it is.
   */
  async function createRequestWithPendingRelease(): Promise<{ dataRequest: DataRequest; releaseId: string }> {
    const dataRequest = await createRequest();

    await moveStatus(dataRequest.data_request_id, 'reviewed');
    const before = await versionIds(dataRequest.download_id);

    await moveStatus(dataRequest.data_request_id, 'approved');
    const after = await versionIds(dataRequest.download_id);

    const staged = after.filter((downloadVersionId) => !before.includes(downloadVersionId));
    expect(staged, 'reviewed -> approved should stage exactly one version').to.have.length(1);

    await setBuildStatus(staged[0], 'ready');
    return { dataRequest, releaseId: staged[0] };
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

  /** What a write to a version's row would change: its decision and its audit columns. */
  async function storedRow(downloadVersionId: string): Promise<Record<string, unknown>> {
    const result = await connection.sql(SQL`
      SELECT decision::text AS decision, revision_count, update_date::text AS update_date, update_user
      FROM download_version
      WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
    return result.rows[0];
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

  // ── The moves ────────────────────────────────────────────────────────

  it('AC1 — revoked from approved only: an approved release becomes revoked; a pending and a denied release answer 409 and keep their decisions', async () => {
    const approved = await createRequestWithPendingRelease();
    await decide(approved.dataRequest.download_id, approved.releaseId, 'approved');

    const pending = await createRequestWithPendingRelease();

    const denied = await createRequestWithPendingRelease();
    await decide(denied.dataRequest.download_id, denied.releaseId, 'denied');

    const revoked = await decide(approved.dataRequest.download_id, approved.releaseId, REVOKED);
    expect(revoked).to.deep.equal({ download_version_id: approved.releaseId, decision: 'revoked' });
    expect(await storedDecision(approved.releaseId), 'the approved release').to.equal('revoked');

    await expectHttpStatus(
      () => decide(pending.dataRequest.download_id, pending.releaseId, REVOKED),
      409,
      'revoked on a pending release'
    );
    expect(await storedDecision(pending.releaseId), 'the pending release').to.equal('pending');

    await expectHttpStatus(
      () => decide(denied.dataRequest.download_id, denied.releaseId, REVOKED),
      409,
      'revoked on a denied release'
    );
    expect(await storedDecision(denied.releaseId), 'the denied release').to.equal('denied');
  });

  it('AC10 — re-approval keeps the build check: a revoked release reset to pending is approved again when built, and a team member reads it; unbuilt, the approval answers 409', async () => {
    // Built: approved, revoked, reset, approved again.
    const built = await createRequestWithPendingRelease();
    const builtDownloadId = built.dataRequest.download_id;
    await decide(builtDownloadId, built.releaseId, 'approved');
    await decide(builtDownloadId, built.releaseId, REVOKED);
    expect(await storedDecision(built.releaseId), 'the built release, revoked').to.equal('revoked');

    const builtReset = await decide(builtDownloadId, built.releaseId, 'pending');
    expect(builtReset).to.deep.equal({ download_version_id: built.releaseId, decision: 'pending' });

    const reapproved = await decide(builtDownloadId, built.releaseId, 'approved');
    expect(reapproved).to.deep.equal({ download_version_id: built.releaseId, decision: 'approved' });
    expect(await storedDecision(built.releaseId), 'the built release, approved again').to.equal('approved');

    // The member of the requesting team, a non-admin, opens it again.
    const read = await new DownloadService(connection).getDownloadVersion(builtDownloadId, built.releaseId);
    expect(read.download_version_id).to.equal(built.releaseId);
    expect(read.decision).to.equal('approved');

    // Unbuilt: a revoked release whose build is no longer ready. Revoked is reached only through an
    // approval, which needs the build, so the build is taken away below the service after the revoke.
    const unbuilt = await createRequestWithPendingRelease();
    const unbuiltDownloadId = unbuilt.dataRequest.download_id;
    await decide(unbuiltDownloadId, unbuilt.releaseId, 'approved');
    await decide(unbuiltDownloadId, unbuilt.releaseId, REVOKED);
    await setBuildStatus(unbuilt.releaseId, 'pending');

    const unbuiltReset = await decide(unbuiltDownloadId, unbuilt.releaseId, 'pending');
    expect(unbuiltReset).to.deep.equal({ download_version_id: unbuilt.releaseId, decision: 'pending' });

    await expectHttpStatus(
      () => decide(unbuiltDownloadId, unbuilt.releaseId, 'approved'),
      409,
      'approved on an unbuilt release that was revoked'
    );
    expect(await storedDecision(unbuilt.releaseId), 'the unbuilt release').to.equal('pending');
  });

  it('AC11 — no approval on a denied request: approved answers 409 and the release stays pending; denied and the reset succeed; after reviewed -> approved the approval succeeds', async () => {
    const { dataRequest, releaseId } = await createRequestWithPendingRelease();
    const downloadId = dataRequest.download_id;

    const deniedRequest = await moveStatus(dataRequest.data_request_id, 'denied');
    expect(deniedRequest.status, 'the request').to.equal('denied');

    // Denying the request denies its pending release, so the release is reset: pending, on a denied request.
    const arranged = await decide(downloadId, releaseId, 'pending');
    expect(arranged).to.deep.equal({ download_version_id: releaseId, decision: 'pending' });

    await expectHttpStatus(
      () => decide(downloadId, releaseId, 'approved'),
      409,
      'approved on a release of a denied request'
    );
    expect(await storedDecision(releaseId), 'after the refused approval').to.equal('pending');

    const denied = await decide(downloadId, releaseId, 'denied');
    expect(denied).to.deep.equal({ download_version_id: releaseId, decision: 'denied' });
    expect(await storedDecision(releaseId), 'denied while the request is denied').to.equal('denied');

    const reset = await decide(downloadId, releaseId, 'pending');
    expect(reset).to.deep.equal({ download_version_id: releaseId, decision: 'pending' });
    expect(await storedDecision(releaseId), 'reset while the request is denied').to.equal('pending');

    // reviewed -> approved stages another pending release; the one under test is still `releaseId`.
    await moveStatus(dataRequest.data_request_id, 'reviewed');
    const approvedRequest = await moveStatus(dataRequest.data_request_id, 'approved');
    expect(approvedRequest.status, 'the request').to.equal('approved');
    expect(await storedDecision(releaseId), 'after the request is approved again').to.equal('pending');
    await setBuildStatus(releaseId, 'ready');

    const approved = await decide(downloadId, releaseId, 'approved');
    expect(approved).to.deep.equal({ download_version_id: releaseId, decision: 'approved' });
    expect(await storedDecision(releaseId), 'after the approval').to.equal('approved');
  });

  it('AC12 — only the card’s moves: denied on approved and approved on denied answer 409; pending on approved, denied and revoked succeeds; a repeat of the stored decision succeeds and writes nothing', async () => {
    const approved = await createRequestWithPendingRelease();
    await decide(approved.dataRequest.download_id, approved.releaseId, 'approved');

    const denied = await createRequestWithPendingRelease();
    await decide(denied.dataRequest.download_id, denied.releaseId, 'denied');

    // Moves the card does not make.
    await expectHttpStatus(
      () => decide(approved.dataRequest.download_id, approved.releaseId, 'denied'),
      409,
      'denied on an approved release'
    );
    expect(await storedDecision(approved.releaseId), 'the approved release').to.equal('approved');

    await expectHttpStatus(
      () => decide(denied.dataRequest.download_id, denied.releaseId, 'approved'),
      409,
      'approved on a denied release'
    );
    expect(await storedDecision(denied.releaseId), 'the denied release').to.equal('denied');

    // A repeat of the stored decision.
    const beforeRepeat = await storedRow(approved.releaseId);
    const repeat = await decide(approved.dataRequest.download_id, approved.releaseId, 'approved');
    expect(repeat).to.deep.equal({ download_version_id: approved.releaseId, decision: 'approved' });
    expect(await storedRow(approved.releaseId), 'the row after the repeat').to.deep.equal(beforeRepeat);

    const revoked = await createRequestWithPendingRelease();
    await decide(revoked.dataRequest.download_id, revoked.releaseId, 'approved');
    await decide(revoked.dataRequest.download_id, revoked.releaseId, REVOKED);
    expect(await storedDecision(revoked.releaseId), 'the revoked release').to.equal('revoked');

    // The resets.
    for (const [label, release] of [
      ['approved', approved],
      ['denied', denied],
      ['revoked', revoked]
    ] as const) {
      const reset = await decide(release.dataRequest.download_id, release.releaseId, 'pending');
      expect(reset, `pending on the ${label} release`).to.deep.equal({
        download_version_id: release.releaseId,
        decision: 'pending'
      });
      expect(await storedDecision(release.releaseId), `the ${label} release after the reset`).to.equal('pending');
    }
  });
});
