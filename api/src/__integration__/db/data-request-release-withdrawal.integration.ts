// Acceptance tests for SIMSBIOHUB-1245 — a denied or deleted data request withdraws its releases.
//
//   - Denying a request revokes its approved releases and denies its pending ones; denied and
//     revoked releases stay as they are.
//   - A revoked release is not found by the requesting team, and its download leaves their list.
//   - Deleting a request, or its ticket, withdraws its releases the same way, leaves none that can
//     be decided again, and ends the download's schedule.
//   - Resetting a request to reviewed, or approving it again, changes no existing release.
//   - Only a reviewed request is approved (SIMSBIOHUB-1215, unchanged).
//   - A scheduled run while the request is denied adds no release; the schedule resumes after approval.
//
// The test connection is the API user, a non-admin. A test acts as a system admin by giving that
// user the `System Administrator` role inside its transaction, and stops by removing it. The
// "member of the requesting team" is the connection's own user: the requester and only member.
//
// Direct SQL arranges only what no move reaches: a version's build status (no worker runs here)
// and a schedule's next run date (made due). Every decision and status is reached through the services.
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
import { DownloadScheduleService } from '../../services/download/download-schedule-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';

const CRON = '0 2 * * *';

const ALL_DECISIONS: DownloadVersionDecision[] = ['pending', 'approved', 'denied', 'revoked'];

/** A request whose download holds one release in each decision. */
interface RequestWithFourReleases {
  dataRequest: DataRequest;
  approvedId: string;
  pendingId: string;
  deniedId: string;
  revokedId: string;
}

describe('Data request release withdrawal (integration)', function () {
  this.timeout(60000);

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
  // Services are built per call, so nothing one may hold about the caller's role carries over.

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
      subject: `Release withdrawal ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a data request release withdrawal test',
      priority: 'medium'
    });
    const requester = connection.systemUserId();

    return new DataRequestService(connection).createDataRequestForTicket(ticket.ticket_id, {
      reason: 'Release withdrawal test request',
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

  /** A request's stored status, read through the service. */
  async function requestStatus(dataRequestId: string): Promise<PolicyStatus> {
    const dataRequest = await new DataRequestService(connection).getDataRequestById(dataRequestId);
    return dataRequest.status;
  }

  /** The ids of every version of a download, read below the service. */
  async function versionIds(downloadId: string): Promise<string[]> {
    const result = await connection.sql(SQL`
      SELECT download_version_id FROM download_version WHERE download_id = ${downloadId};
    `);
    return result.rows.map((row) => row.download_version_id as string);
  }

  /**
   * Stage a release: move the request to `reviewed` (a reset, when it is already approved), then to
   * `approved`. Returns the id of the one version the approval created.
   */
  async function stageRelease(dataRequest: DataRequest): Promise<string> {
    await moveStatus(dataRequest.data_request_id, 'reviewed');
    const before = await versionIds(dataRequest.download_id);

    await moveStatus(dataRequest.data_request_id, 'approved');
    const after = await versionIds(dataRequest.download_id);

    const staged = after.filter((downloadVersionId) => !before.includes(downloadVersionId));
    expect(staged, 'reviewed -> approved should stage exactly one version').to.have.length(1);

    // Direct SQL: no worker runs here. Stand in for the finished build: a release is approved only once it is ready.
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

  /** The stored decisions of several versions, in the order given. */
  async function storedDecisions(downloadVersionIds: string[]): Promise<string[]> {
    const decisions: string[] = [];
    for (const downloadVersionId of downloadVersionIds) {
      decisions.push(await storedDecision(downloadVersionId));
    }
    return decisions;
  }

  /** The decision of each of a ticket's releases, as a system admin reads them on the ticket, by version id. */
  async function ticketReleaseDecisions(ticketId: string): Promise<Record<string, string>> {
    const ticket = await asSystemAdmin(() => new TicketService(connection).getTicket(ticketId));
    return Object.fromEntries(
      ticket.download_versions.map((release) => [release.download_version_id, release.decision])
    );
  }

  /** The request's download as the team member's download list holds it, or undefined when it is absent. */
  async function memberListing(downloadId: string) {
    const { downloads } = await new DownloadService(connection).getDownloadsByTeamMembership(connection.systemUserId());
    return downloads.find((download) => download.download_id === downloadId);
  }

  /** Read a version as the team member (a non-admin). */
  function memberVersion(downloadId: string, downloadVersionId: string) {
    return new DownloadService(connection).getDownloadVersion(downloadId, downloadVersionId);
  }

  /**
   * An approved request whose download has an approved, a pending, a denied and a revoked release.
   * Each release is staged by a reviewed -> approved move and decided through the decision service.
   */
  async function createRequestWithFourReleases(): Promise<RequestWithFourReleases> {
    const dataRequest = await createRequest();
    const downloadId = dataRequest.download_id;

    const revokedId = await stageRelease(dataRequest);
    await decide(downloadId, revokedId, 'approved');
    await decide(downloadId, revokedId, 'revoked');

    const deniedId = await stageRelease(dataRequest);
    await decide(downloadId, deniedId, 'denied');

    const approvedId = await stageRelease(dataRequest);
    await decide(downloadId, approvedId, 'approved');

    const pendingId = await stageRelease(dataRequest);

    expect(
      await storedDecisions([approvedId, pendingId, deniedId, revokedId]),
      'the arranged releases: approved, pending, denied, revoked'
    ).to.deep.equal(['approved', 'pending', 'denied', 'revoked']);
    expect(await requestStatus(dataRequest.data_request_id), 'the arranged request').to.equal('approved');

    return { dataRequest, approvedId, pendingId, deniedId, revokedId };
  }

  /**
   * Give a download a schedule through the service, then make it due.
   * Direct SQL: the next run date is moved into the past, relative to the database's own now().
   */
  async function createDueSchedule(downloadId: string): Promise<void> {
    await asSystemAdmin(() =>
      new DownloadScheduleService(connection).upsertSchedule(downloadId, { cron_expression: CRON })
    );
    await makeScheduleDue(downloadId);
  }

  /**
   * Make a download's active schedule due.
   * Direct SQL: the next run date is moved into the past, relative to the database's own now().
   */
  async function makeScheduleDue(downloadId: string): Promise<void> {
    const result = await connection.sql(SQL`
      UPDATE download_schedule
      SET next_run_date = now() - interval '1 hour'
      WHERE download_id = ${downloadId} AND record_end_date IS NULL;
    `);
    expect(result.rowCount, 'active download_schedule row').to.equal(1);
  }

  /** The ids of a ticket's releases, as a system admin reads them on the ticket. */
  async function ticketReleaseIds(ticketId: string): Promise<string[]> {
    return Object.keys(await ticketReleaseDecisions(ticketId));
  }

  /** A download's active schedule's next run time, as a system admin reads the schedule, in epoch milliseconds. */
  async function scheduleNextRun(downloadId: string): Promise<number> {
    const schedule = await asSystemAdmin(() => new DownloadScheduleService(connection).getActiveSchedule(downloadId));
    expect(schedule.next_run_date, 'the schedule has a next run time').to.be.a('string');
    return new Date(schedule.next_run_date as string).getTime();
  }

  /** Assert the call rejects with an error the API maps to the given HTTP status. Returns the error's message. */
  async function expectHttpStatus(call: () => Promise<unknown>, status: number, label: string): Promise<string> {
    let error: unknown;
    let resolved = false;
    try {
      await call();
      resolved = true;
    } catch (caught) {
      error = caught;
    }
    expect(resolved, `${label} should reject, but it resolved`).to.equal(false);
    const httpError = ensureHTTPError(error);
    expect(httpError.status, `${label} should answer ${status}`).to.equal(status);
    return httpError.message;
  }

  /**
   * AC6, one delete path: delete a request that has an approved, a pending, a denied and a revoked
   * release, then set each of the four decisions on each of the four releases.
   */
  async function expectDeleteWithdrawsForGood(
    label: string,
    deleteRequest: (dataRequest: DataRequest) => Promise<void>
  ): Promise<void> {
    const { dataRequest, approvedId, pendingId, deniedId, revokedId } = await createRequestWithFourReleases();
    const downloadId = dataRequest.download_id;

    await asSystemAdmin(() => deleteRequest(dataRequest));

    const releases: [string, string, string][] = [
      ['approved', approvedId, 'revoked'],
      ['pending', pendingId, 'denied'],
      ['denied', deniedId, 'denied'],
      ['revoked', revokedId, 'revoked']
    ];

    for (const [was, releaseId, expected] of releases) {
      expect(await storedDecision(releaseId), `${label}: the ${was} release after the delete`).to.equal(expected);
    }

    for (const [was, releaseId, expected] of releases) {
      for (const decision of ALL_DECISIONS) {
        await expectHttpStatus(
          () => decide(downloadId, releaseId, decision),
          409,
          `${label}: decision ${decision} on the release that was ${was}`
        );
        expect(
          await storedDecision(releaseId),
          `${label}: the release that was ${was}, after the refused ${decision}`
        ).to.equal(expected);
      }
    }
  }

  // ── Denying a request ────────────────────────────────────────────────

  it('AC2 — denying a request withdraws its releases: the approved release becomes revoked, the pending one denied, and the denied and revoked ones stay', async () => {
    const { dataRequest, approvedId, pendingId, deniedId, revokedId } = await createRequestWithFourReleases();

    const denied = await moveStatus(dataRequest.data_request_id, 'denied');
    expect(denied.status, 'the request').to.equal('denied');

    const decisions = await ticketReleaseDecisions(dataRequest.ticket_id);
    expect(decisions[approvedId], 'the approved release').to.equal('revoked');
    expect(decisions[pendingId], 'the pending release').to.equal('denied');
    expect(decisions[deniedId], 'the denied release').to.equal('denied');
    expect(decisions[revokedId], 'the revoked release').to.equal('revoked');
  });

  it('AC3 — a revoked release is not found: a team member gets 404 for it, as for a denied one; a system admin still reads it', async () => {
    const dataRequest = await createRequest();
    const downloadId = dataRequest.download_id;

    const revokedId = await stageRelease(dataRequest);
    await decide(downloadId, revokedId, 'approved');
    const beforeRevoke = await memberVersion(downloadId, revokedId);
    expect(beforeRevoke.decision, 'the member reads the release while it is approved').to.equal('approved');
    await decide(downloadId, revokedId, 'revoked');

    const deniedId = await stageRelease(dataRequest);
    await decide(downloadId, deniedId, 'denied');

    await expectHttpStatus(
      () => memberVersion(downloadId, revokedId),
      404,
      'getDownloadVersion(revoked) as the member'
    );
    await expectHttpStatus(() => memberVersion(downloadId, deniedId), 404, 'getDownloadVersion(denied) as the member');

    const adminRead = await asSystemAdmin(() =>
      new DownloadService(connection).getDownloadVersion(downloadId, revokedId)
    );
    expect(adminRead.download_version_id).to.equal(revokedId);
    expect(adminRead.decision, 'the release as a system admin reads it').to.equal('revoked');
  });

  it('AC4 — the download leaves the team’s list: listed with one approved release, not listed once it is revoked', async () => {
    const dataRequest = await createRequest();
    const downloadId = dataRequest.download_id;
    const releaseId = await stageRelease(dataRequest);
    await decide(downloadId, releaseId, 'approved');

    const listed = await memberListing(downloadId);
    expect(listed, 'listed with one approved release').to.not.be.undefined;
    expect(listed?.download_version_id).to.equal(releaseId);

    await decide(downloadId, releaseId, 'revoked');

    expect(await memberListing(downloadId), 'listed after the release is revoked').to.be.undefined;
  });

  // ── Deleting a request ───────────────────────────────────────────────

  it('AC6 — delete withdraws; nothing decidable after: through deleteDataRequest and through deleteTicket, the releases read revoked, denied, denied, revoked, and every decision on each answers 409 and changes nothing', async () => {
    await expectDeleteWithdrawsForGood('deleteDataRequest', (dataRequest) =>
      new DataRequestService(connection).deleteDataRequest(dataRequest.data_request_id)
    );

    await expectDeleteWithdrawsForGood('deleteTicket', (dataRequest) =>
      new TicketService(connection).deleteTicket(dataRequest.ticket_id)
    );
  });

  // ── Other status moves ───────────────────────────────────────────────

  it('AC7 — other moves change nothing: on a denied request, reviewed, approved and approved again each leave a revoked and a denied release as they were', async () => {
    const dataRequest = await createRequest();
    const downloadId = dataRequest.download_id;

    const revokedId = await stageRelease(dataRequest);
    await decide(downloadId, revokedId, 'approved');
    await decide(downloadId, revokedId, 'revoked');

    const deniedId = await stageRelease(dataRequest);
    await decide(downloadId, deniedId, 'denied');

    await moveStatus(dataRequest.data_request_id, 'denied');
    expect(await requestStatus(dataRequest.data_request_id), 'the arranged request').to.equal('denied');
    expect(await storedDecisions([revokedId, deniedId]), 'the arranged releases').to.deep.equal(['revoked', 'denied']);

    const moves: [PolicyStatus, string][] = [
      ['reviewed', 'after denied -> reviewed'],
      ['approved', 'after reviewed -> approved'],
      ['approved', 'after approved -> approved']
    ];

    for (const [status, label] of moves) {
      const moved = await moveStatus(dataRequest.data_request_id, status);
      expect(moved.status, label).to.equal(status);

      const decisions = await ticketReleaseDecisions(dataRequest.ticket_id);
      expect(decisions[revokedId], `the revoked release ${label}`).to.equal('revoked');
      expect(decisions[deniedId], `the denied release ${label}`).to.equal('denied');
    }
  });

  it('AC8 — reviewed-only approval, unchanged: approved answers 409 with 1215’s message on a requested and on a denied request, and succeeds with no new release on an approved one', async () => {
    // Requested.
    const requested = await createRequest();
    const requestedMessage = await expectHttpStatus(
      () => moveStatus(requested.data_request_id, 'approved'),
      409,
      'approved on a requested request'
    );
    expect(requestedMessage).to.equal(
      'This data request is requested. It can be approved only after it is reviewed. Reload the page to see its current status.'
    );
    expect(await requestStatus(requested.data_request_id), 'the requested request').to.equal('requested');

    // Denied.
    const denied = await createRequest();
    await moveStatus(denied.data_request_id, 'reviewed');
    await moveStatus(denied.data_request_id, 'denied');
    const deniedMessage = await expectHttpStatus(
      () => moveStatus(denied.data_request_id, 'approved'),
      409,
      'approved on a denied request'
    );
    expect(deniedMessage).to.equal(
      'This data request is denied. It can be approved only after it is reviewed. Reload the page to see its current status.'
    );
    expect(await requestStatus(denied.data_request_id), 'the denied request').to.equal('denied');

    // Approved already.
    const approved = await createRequest();
    await stageRelease(approved);
    const versionsBefore = await versionIds(approved.download_id);

    const repeat = await moveStatus(approved.data_request_id, 'approved');
    expect(repeat.status, 'the repeat approval').to.equal('approved');
    expect(await requestStatus(approved.data_request_id), 'the approved request').to.equal('approved');
    expect(await versionIds(approved.download_id), 'versions after the repeat approval').to.have.members(
      versionsBefore
    );
  });

  // ── Schedules ────────────────────────────────────────────────────────

  it('AC9 — delete ends the schedule: the schedule answers 404 and a scheduler run adds no version; a request with no schedule is still deleted', async () => {
    const scheduled = await createRequest();
    const downloadId = scheduled.download_id;
    const releaseId = await stageRelease(scheduled);
    await decide(downloadId, releaseId, 'approved');
    await createDueSchedule(downloadId);

    const active = await asSystemAdmin(() => new DownloadScheduleService(connection).getActiveSchedule(downloadId));
    expect(active.download_id, 'the schedule before the delete').to.equal(downloadId);

    await asSystemAdmin(() => new DataRequestService(connection).deleteDataRequest(scheduled.data_request_id));

    await expectHttpStatus(
      () => asSystemAdmin(() => new DownloadScheduleService(connection).getActiveSchedule(downloadId)),
      404,
      'getActiveSchedule after the delete'
    );

    const versionsBefore = await versionIds(downloadId);
    await new DownloadScheduleService(connection).runDueSchedules();
    expect(await versionIds(downloadId), 'versions after the scheduler ran').to.have.members(versionsBefore);

    // A request whose download has no schedule.
    const unscheduled = await createRequest();
    await stageRelease(unscheduled);
    await expectHttpStatus(
      () => asSystemAdmin(() => new DownloadScheduleService(connection).getActiveSchedule(unscheduled.download_id)),
      404,
      'getActiveSchedule on a download with no schedule'
    );

    await asSystemAdmin(() => new DataRequestService(connection).deleteDataRequest(unscheduled.data_request_id));

    expect(
      await new DataRequestService(connection).findDataRequestById(unscheduled.data_request_id),
      'the unscheduled request after its delete'
    ).to.be.null;
  });

  it('AC13 — no scheduled release while the request is denied: a due run during the denial adds no release and moves the schedule on; after reviewed and approved, the next due run adds one', async () => {
    const dataRequest = await createRequest();
    const downloadId = dataRequest.download_id;
    const releaseId = await stageRelease(dataRequest);
    await decide(downloadId, releaseId, 'approved');
    await createDueSchedule(downloadId);

    await moveStatus(dataRequest.data_request_id, 'denied');
    expect(await requestStatus(dataRequest.data_request_id), 'the arranged request').to.equal('denied');

    // The run during the denial.
    const dueOccurrence = await scheduleNextRun(downloadId);
    const releasesBeforeDeniedRun = await ticketReleaseIds(dataRequest.ticket_id);
    const versionsBeforeDeniedRun = await versionIds(downloadId);

    await new DownloadScheduleService(connection).runDueSchedules();

    expect(
      await ticketReleaseIds(dataRequest.ticket_id),
      'the ticket’s releases after the run during the denial'
    ).to.have.members(releasesBeforeDeniedRun);
    expect(await versionIds(downloadId), 'the download’s versions after the run during the denial').to.have.members(
      versionsBeforeDeniedRun
    );

    // The schedule is kept (reads back, not 404) and has moved past the occurrence it skipped.
    const nextRunAfterDeniedRun = await scheduleNextRun(downloadId);
    expect(nextRunAfterDeniedRun, 'the next run time after the run during the denial').to.be.greaterThan(dueOccurrence);
    expect(nextRunAfterDeniedRun, 'the next run time is no longer due').to.be.greaterThan(Date.now());

    // Reset to reviewed and approve. The approval itself stages one pending release, so count after it.
    await stageRelease(dataRequest);
    expect(await requestStatus(dataRequest.data_request_id), 'the request after the approval').to.equal('approved');

    await makeScheduleDue(downloadId);
    const releasesBeforeApprovedRun = await ticketReleaseIds(dataRequest.ticket_id);
    const versionsBeforeApprovedRun = await versionIds(downloadId);

    await new DownloadScheduleService(connection).runDueSchedules();

    // The run adds one release, on a ticket of its own, so the request's ticket is unchanged.
    const added = (await versionIds(downloadId)).filter((id) => !versionsBeforeApprovedRun.includes(id));
    expect(added, 'releases added by the run after the approval').to.have.length(1);
    expect(
      await ticketReleaseIds(dataRequest.ticket_id),
      'the request’s ticket keeps its releases and gains none'
    ).to.have.members(releasesBeforeApprovedRun);
  });
});
