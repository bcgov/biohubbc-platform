// Integration tests for the policy row lock a data request's status change and its delete take.
//
// Approving a reviewed request stages a data release. Without the lock, two approvals at once each
// read `reviewed` and stage two releases, and a delete that runs beside an approval can deny the
// request's versions before the approval's version exists, leaving a release on a deleted request.
// And a policy update that sends the status it loaded can write that status back over an approval
// it never saw. All three must wait for a status change in flight on the same request and then
// act on what it committed.
//
// A delete must also wait for a decision in flight on any release of the request, not only the
// newest, and deny that release again: its update locks every version of the download, including
// the denied and revoked ones it would not write.
//
// A denial locks every version of the download too. It must wait for a decision in flight on a
// release and act on what that decision committed: revoke a release it approved, and deny again a
// denied release it reset to pending. A decision that comes behind a denial must wait for it and
// then be refused, so no approved or pending release is left on a denied request.
//
// A delete must also wait for a scheduler tick in flight on the download's schedule and deny the
// release that tick added: it ends the schedule, whose row the tick holds, before it withdraws the
// releases.
//
// The lock is only observable across sessions, so the ticket and its reviewed request are
// COMMITTED and torn down explicitly, as are the rows the two sessions commit.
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
import { DownloadScheduleDueRecord } from '../../models/download-schedule';
import { DownloadScheduleRepository } from '../../repositories/download/download-schedule-repository';
import { PolicyService } from '../../services/access-policy/policy-service';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadScheduleService } from '../../services/download/download-schedule-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';

describe('Data request status lock (integration)', function () {
  this.timeout(20000);

  let ticketId: string;
  let ticketTeamId: string;
  let dataRequest: DataRequest;
  let firstConnection: IDBConnection;
  let secondConnection: IDBConnection;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // pg-boss is not running in the `make test-db` environment. A release's version insert still
    // lands in the transaction that staged it.
    sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
      status: 'published',
      jobId: 'stub-job-id'
    });
    sinon.stub(TagRuleEvaluationService.dependencies, 'publishEvaluateTicketTagRulesJob').resolves({
      status: 'published',
      jobId: 'stub-job-id'
    });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    const fixtureConnection = getAPIUserDBConnection();

    try {
      await fixtureConnection.open();
      const ticket = await new TicketService(fixtureConnection).createTicket({
        subject: `Data request status lock ${randomUUID().slice(0, 8)}`,
        description: 'Ticket for a data request lock test',
        priority: 'medium'
      });
      ticketId = ticket.ticket_id;
      ticketTeamId = ticket.team_id;

      // One feature type and no expression: the policy needs an allow statement to be approved.
      const dataRequestService = new DataRequestService(fixtureConnection);
      const created = await dataRequestService.createDataRequestForTicket(ticketId, {
        reason: 'Data request lock test',
        requested_by: fixtureConnection.systemUserId(),
        system_user_ids: [fixtureConnection.systemUserId()],
        featureTypes: ['survey']
      });
      dataRequest = await dataRequestService.updateDataRequestStatus(created.data_request_id, 'reviewed');
      await fixtureConnection.commit();
    } finally {
      fixtureConnection.release();
    }

    firstConnection = getAPIUserDBConnection();
    secondConnection = getAPIUserDBConnection();
    await firstConnection.open();
    await secondConnection.open();

    // The second session is the one that waits. Fail instead of hanging if the lock is never released.
    await secondConnection.sql(SQL`SET LOCAL lock_timeout = '5s';`);
  });

  afterEach(async () => {
    sinon.restore();
    // The lock holder first: if a test failed before it committed, the waiter's query is still
    // blocked on it, and the waiter's own rollback would queue behind that query.
    await firstConnection.rollback();
    firstConnection.release();
    await secondConnection.rollback();
    secondConnection.release();

    // Committed fixtures: tear down explicitly, in FK order.
    const cleanupConnection = getAPIUserDBConnection();

    try {
      await cleanupConnection.open();
      // A scheduler tick opens a ticket, with its own team, for the release it adds.
      const tickTickets = await cleanupConnection.sql(SQL`
        SELECT t.ticket_id, t.team_id
        FROM ticket t
        WHERE t.ticket_id <> ${ticketId}
          AND t.ticket_id IN (SELECT ticket_id FROM download_version WHERE download_id = ${dataRequest.download_id});
      `);
      await cleanupConnection.sql(SQL`DELETE FROM download_version WHERE download_id = ${dataRequest.download_id};`);
      await cleanupConnection.sql(SQL`DELETE FROM download_schedule WHERE download_id = ${dataRequest.download_id};`);
      await cleanupConnection.sql(
        SQL`DELETE FROM data_request WHERE data_request_id = ${dataRequest.data_request_id};`
      );
      await cleanupConnection.sql(SQL`DELETE FROM download_team WHERE download_id = ${dataRequest.download_id};`);
      await cleanupConnection.sql(SQL`DELETE FROM download WHERE download_id = ${dataRequest.download_id};`);
      await cleanupConnection.sql(SQL`DELETE FROM policy_statement WHERE policy_id = ${dataRequest.policy_id};`);
      await cleanupConnection.sql(SQL`DELETE FROM policy WHERE policy_id = ${dataRequest.policy_id};`);
      await cleanupConnection.sql(SQL`DELETE FROM ticket_status WHERE ticket_id = ${ticketId};`);
      await cleanupConnection.sql(SQL`DELETE FROM ticket WHERE ticket_id = ${ticketId};`);
      await cleanupConnection.sql(SQL`
        DELETE FROM team_member WHERE team_id IN (${dataRequest.team_id}, ${ticketTeamId});
      `);
      await cleanupConnection.sql(SQL`DELETE FROM team WHERE team_id IN (${dataRequest.team_id}, ${ticketTeamId});`);
      for (const tickTicket of tickTickets.rows) {
        await cleanupConnection.sql(SQL`DELETE FROM ticket_status WHERE ticket_id = ${tickTicket.ticket_id};`);
        await cleanupConnection.sql(SQL`DELETE FROM ticket WHERE ticket_id = ${tickTicket.ticket_id};`);
        await cleanupConnection.sql(SQL`DELETE FROM team WHERE team_id = ${tickTicket.team_id};`);
      }
      await cleanupConnection.commit();
    } finally {
      cleanupConnection.release();
    }
  });

  /** Every version of the request's download, read in a session of its own after both commits. */
  async function committedVersions(): Promise<{ decision: string; ticket_id: string | null }[]> {
    const readConnection = getAPIUserDBConnection();

    try {
      await readConnection.open();
      const result = await readConnection.sql(SQL`
        SELECT decision, ticket_id
        FROM download_version
        WHERE download_id = ${dataRequest.download_id};
      `);
      await readConnection.commit();
      return result.rows;
    } finally {
      readConnection.release();
    }
  }

  /** Approve the request and stand in for its release's finished build, committed. Returns the release's id. */
  async function commitBuiltRelease(): Promise<string> {
    const setupConnection = getAPIUserDBConnection();

    try {
      await setupConnection.open();
      await new DataRequestService(setupConnection).updateDataRequestStatus(dataRequest.data_request_id, 'approved');
      const staged = await setupConnection.sql(SQL`
        SELECT download_version_id FROM download_version WHERE download_id = ${dataRequest.download_id};
      `);
      expect(staged.rows, 'the release').to.have.length(1);
      // No worker runs here. Stand in for the finished build: a release is approved only once it is ready.
      await setupConnection.sql(SQL`
        UPDATE download_version SET status = 'ready' WHERE download_version_id = ${staged.rows[0].download_version_id};
      `);
      await setupConnection.commit();
      return staged.rows[0].download_version_id;
    } finally {
      setupConnection.release();
    }
  }

  it('a second approval waits for one in flight and stages nothing: the ticket has exactly one release', async () => {
    // The first approval stages a release; it is not yet committed.
    await new DataRequestService(firstConnection).updateDataRequestStatus(dataRequest.data_request_id, 'approved');

    let secondSettled = false;
    const second = new DataRequestService(secondConnection)
      .updateDataRequestStatus(dataRequest.data_request_id, 'approved')
      .finally(() => {
        secondSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(secondSettled, 'the second approval waits on the policy row the first holds').to.be.false;

    await firstConnection.commit();
    const secondResult = await second;
    await secondConnection.commit();

    expect(secondResult.status).to.equal('approved');
    expect(await committedVersions()).to.deep.equal([{ decision: 'pending', ticket_id: ticketId }]);
  });

  it('a delete waits for an approval in flight and denies the release it staged: no version is left undenied', async () => {
    // The approval stages a release; it is not yet committed.
    await new DataRequestService(firstConnection).updateDataRequestStatus(dataRequest.data_request_id, 'approved');

    let deleteSettled = false;
    const deletion = new DataRequestService(secondConnection)
      .deleteDataRequest(dataRequest.data_request_id)
      .finally(() => {
        deleteSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(deleteSettled, 'the delete waits on the policy row the approval holds').to.be.false;

    await firstConnection.commit();
    await deletion;
    await secondConnection.commit();

    // The approval's release exists, and the delete that waited for it denied it.
    expect(await committedVersions()).to.deep.equal([{ decision: 'denied', ticket_id: ticketId }]);
  });

  it('a policy update that sends the old status waits for an approval in flight and is refused: the policy stays approved', async () => {
    // What the policy page's Edit sends: the name, the description and the status it loaded.
    const policy = await new PolicyService(secondConnection).getPolicy(dataRequest.policy_id);
    expect(policy.status).to.equal('reviewed');

    // The approval stages a release; it is not yet committed.
    await new DataRequestService(firstConnection).updateDataRequestStatus(dataRequest.data_request_id, 'approved');

    let updateSettled = false;
    let updateError: unknown;
    const update = new PolicyService(secondConnection)
      .updatePolicy(dataRequest.policy_id, {
        name: 'Renamed beside an approval',
        description: policy.description ?? undefined,
        status: 'reviewed'
      })
      .catch((error: unknown) => {
        updateError = error;
      })
      .finally(() => {
        updateSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(updateSettled, 'the policy update waits on the policy row the approval holds').to.be.false;

    await firstConnection.commit();
    await update;
    await secondConnection.rollback();

    // After the approval commits the update reads `approved`, so `reviewed` is a status change and is refused.
    expect(updateError, 'the policy update should be refused').to.not.be.undefined;
    expect(ensureHTTPError(updateError).status).to.equal(409);

    const readConnection = getAPIUserDBConnection();

    try {
      await readConnection.open();
      const committed = await new PolicyService(readConnection).getPolicy(dataRequest.policy_id);
      await readConnection.commit();
      expect(committed.status).to.equal('approved');
      expect(committed.name).to.equal(policy.name);
    } finally {
      readConnection.release();
    }

    expect(await committedVersions()).to.deep.equal([{ decision: 'pending', ticket_id: ticketId }]);
  });

  it('a delete waits for a decision in flight on an older, already denied release and denies it again: every version ends denied', async () => {
    // Two releases, committed: the older one denied, the newer one pending.
    let olderVersionId: string;
    const setupConnection = getAPIUserDBConnection();

    try {
      await setupConnection.open();
      const dataRequestService = new DataRequestService(setupConnection);
      await dataRequestService.updateDataRequestStatus(dataRequest.data_request_id, 'approved');
      const staged = await setupConnection.sql(SQL`
        SELECT download_version_id FROM download_version WHERE download_id = ${dataRequest.download_id};
      `);
      expect(staged.rows, 'the first release').to.have.length(1);
      olderVersionId = staged.rows[0].download_version_id;
      // No worker runs here. Stand in for the finished build: a release is approved only once it is ready.
      await setupConnection.sql(SQL`
        UPDATE download_version SET status = 'ready' WHERE download_version_id = ${olderVersionId};
      `);
      await new DownloadService(setupConnection).updateDownloadVersionDecision(
        dataRequest.download_id,
        olderVersionId,
        'denied'
      );
      await dataRequestService.updateDataRequestStatus(dataRequest.data_request_id, 'reviewed');
      await dataRequestService.updateDataRequestStatus(dataRequest.data_request_id, 'approved');
      await setupConnection.commit();
    } finally {
      setupConnection.release();
    }

    expect(await committedVersions()).to.have.deep.members([
      { decision: 'denied', ticket_id: ticketId },
      { decision: 'pending', ticket_id: ticketId }
    ]);

    // The older release is reset to pending; the decision is not yet committed.
    const decided = await new DownloadService(firstConnection).updateDownloadVersionDecision(
      dataRequest.download_id,
      olderVersionId,
      'pending'
    );
    expect(decided.decision).to.equal('pending');

    let deleteSettled = false;
    const deletion = new DataRequestService(secondConnection)
      .deleteDataRequest(dataRequest.data_request_id)
      .finally(() => {
        deleteSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(deleteSettled, 'the delete waits on the older version row the decision holds').to.be.false;

    await firstConnection.commit();
    await deletion;
    await secondConnection.commit();

    // The decision committed `pending`, and the delete that waited for it denied the release again.
    expect(await committedVersions()).to.deep.equal([
      { decision: 'denied', ticket_id: ticketId },
      { decision: 'denied', ticket_id: ticketId }
    ]);
  });

  it('a denial waits for an approval decision in flight on a release and revokes it: no approved release is left on the denied request', async () => {
    const releaseId = await commitBuiltRelease();

    // The release is approved; the decision is not yet committed.
    const decided = await new DownloadService(firstConnection).updateDownloadVersionDecision(
      dataRequest.download_id,
      releaseId,
      'approved'
    );
    expect(decided.decision).to.equal('approved');

    let denialSettled = false;
    const denial = new DataRequestService(secondConnection)
      .updateDataRequestStatus(dataRequest.data_request_id, 'denied')
      .finally(() => {
        denialSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(denialSettled, 'the denial waits on the version row the decision holds').to.be.false;

    await firstConnection.commit();
    const denied = await denial;
    await secondConnection.commit();

    // The decision committed `approved`, and the denial that waited for it revoked the release.
    expect(denied.status).to.equal('denied');
    expect(await committedVersions()).to.deep.equal([{ decision: 'revoked', ticket_id: ticketId }]);
  });

  it('a denial waits for a reset in flight on a denied release and denies it again: no pending release is left on the denied request', async () => {
    const releaseId = await commitBuiltRelease();

    // The release is denied, committed: a decision the denial's moves do not name.
    const setupConnection = getAPIUserDBConnection();

    try {
      await setupConnection.open();
      await new DownloadService(setupConnection).updateDownloadVersionDecision(
        dataRequest.download_id,
        releaseId,
        'denied'
      );
      await setupConnection.commit();
    } finally {
      setupConnection.release();
    }

    expect(await committedVersions()).to.deep.equal([{ decision: 'denied', ticket_id: ticketId }]);

    // The release is reset to pending; the decision is not yet committed.
    const decided = await new DownloadService(firstConnection).updateDownloadVersionDecision(
      dataRequest.download_id,
      releaseId,
      'pending'
    );
    expect(decided.decision).to.equal('pending');

    let denialSettled = false;
    const denial = new DataRequestService(secondConnection)
      .updateDataRequestStatus(dataRequest.data_request_id, 'denied')
      .finally(() => {
        denialSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(denialSettled, 'the denial waits on the denied version row the reset holds').to.be.false;

    await firstConnection.commit();
    const denied = await denial;
    await secondConnection.commit();

    // The reset committed `pending`, and the denial that waited for it denied the release again.
    expect(denied.status).to.equal('denied');
    expect(await committedVersions()).to.deep.equal([{ decision: 'denied', ticket_id: ticketId }]);
  });

  it('a decision waits for a denial in flight and is refused: the release ends denied', async () => {
    const releaseId = await commitBuiltRelease();

    // The request is denied and its pending release with it; the denial is not yet committed.
    await new DataRequestService(firstConnection).updateDataRequestStatus(dataRequest.data_request_id, 'denied');

    let decisionSettled = false;
    let decisionError: unknown;
    const decision = new DownloadService(secondConnection)
      .updateDownloadVersionDecision(dataRequest.download_id, releaseId, 'approved')
      .catch((error: unknown) => {
        decisionError = error;
      })
      .finally(() => {
        decisionSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(decisionSettled, 'the decision waits on the version row the denial holds').to.be.false;

    await firstConnection.commit();
    await decision;
    await secondConnection.rollback();

    // After the denial commits the decision reads the release as denied, so `approved` is not a move it accepts.
    expect(decisionError, 'the decision should be refused').to.not.be.undefined;
    expect(ensureHTTPError(decisionError).status).to.equal(409);
    expect(await committedVersions()).to.deep.equal([{ decision: 'denied', ticket_id: ticketId }]);
  });

  /**
   * Commit an approved release and a due schedule on the request's download, then run a scheduler
   * tick on the first connection and leave it uncommitted. The request stays approved. The tick
   * holds the schedule's row lock and has added a pending release only it can see.
   */
  async function runUncommittedTickAfterApprovedRelease(): Promise<void> {
    const releaseId = await commitBuiltRelease();

    const setupConnection = getAPIUserDBConnection();

    try {
      await setupConnection.open();
      await new DownloadService(setupConnection).updateDownloadVersionDecision(
        dataRequest.download_id,
        releaseId,
        'approved'
      );
      await new DownloadScheduleService(setupConnection).upsertSchedule(dataRequest.download_id, {
        cron_expression: '0 2 * * *'
      });
      // Direct SQL: the next run date is moved into the past, relative to the database's own now().
      const due = await setupConnection.sql(SQL`
        UPDATE download_schedule
        SET next_run_date = now() - interval '1 hour'
        WHERE download_id = ${dataRequest.download_id} AND record_end_date IS NULL;
      `);
      expect(due.rowCount, 'active download_schedule row').to.equal(1);
      await setupConnection.commit();
    } finally {
      setupConnection.release();
    }

    // This tick is committed, so its claim is narrowed to this download: the real claim would run
    // every due schedule in the database. It takes the same row lock, held until the tick commits.
    sinon.stub(DownloadScheduleRepository.prototype, 'claimDueSchedules').callsFake(async () => {
      const claimed = await firstConnection.sql(
        SQL`
          SELECT download_schedule_id, download_id, cron_expression, timezone
          FROM download_schedule
          WHERE download_id = ${dataRequest.download_id}
            AND next_run_date <= now()
            AND record_end_date IS NULL
          FOR UPDATE SKIP LOCKED;
        `,
        DownloadScheduleDueRecord
      );
      return claimed.rows;
    });

    // The tick claims the schedule and adds a release; it is not yet committed. The newest release is
    // approved on a ticket, so the one the tick adds is pending.
    await new DownloadScheduleService(firstConnection).runDueSchedules();
    const ticked = await firstConnection.sql(SQL`
      SELECT decision FROM download_version WHERE download_id = ${dataRequest.download_id};
    `);
    expect(
      ticked.rows.map((row) => row.decision),
      'the releases as the tick sees them'
    ).to.have.members(['approved', 'pending']);
  }

  /** The number of active schedules on the request's download, read in a session of its own. */
  async function committedActiveScheduleCount(): Promise<number> {
    const readConnection = getAPIUserDBConnection();

    try {
      await readConnection.open();
      const activeSchedules = await readConnection.sql(SQL`
        SELECT download_schedule_id
        FROM download_schedule
        WHERE download_id = ${dataRequest.download_id} AND record_end_date IS NULL;
      `);
      await readConnection.commit();
      return activeSchedules.rows.length;
    } finally {
      readConnection.release();
    }
  }

  it('a denial waits for a scheduler tick in flight on the schedule and denies the release it added: no pending release is left on the denied request, and the schedule is kept', async () => {
    await runUncommittedTickAfterApprovedRelease();

    let denialSettled = false;
    const denial = new DataRequestService(secondConnection)
      .updateDataRequestStatus(dataRequest.data_request_id, 'denied')
      .finally(() => {
        denialSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(denialSettled, 'the denial waits on the schedule row the tick holds').to.be.false;

    await firstConnection.commit();
    await denial;
    await secondConnection.commit();

    // The tick committed a pending release on a ticket of its own, and the denial that waited for
    // it denied that release and revoked the approved one on the request's ticket.
    expect(
      (await committedVersions()).map((version) => ({
        decision: version.decision,
        onRequestTicket: version.ticket_id === ticketId
      })),
      'the release the tick added is denied, not pending'
    ).to.have.deep.members([
      { decision: 'revoked', onRequestTicket: true },
      { decision: 'denied', onRequestTicket: false }
    ]);
    expect(await committedActiveScheduleCount(), 'active schedules after the denial').to.equal(1);
  });

  it('a delete waits for a scheduler tick in flight on the schedule and denies the release it added: no pending release is left on the deleted request', async () => {
    await runUncommittedTickAfterApprovedRelease();

    let deleteSettled = false;
    const deletion = new DataRequestService(secondConnection)
      .deleteDataRequest(dataRequest.data_request_id)
      .finally(() => {
        deleteSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(deleteSettled, 'the delete waits on the schedule row the tick holds').to.be.false;

    await firstConnection.commit();
    await deletion;
    await secondConnection.commit();

    // The tick committed a pending release on a ticket of its own, and the delete that waited for
    // it denied that release and revoked the approved one on the request's ticket.
    expect(
      (await committedVersions()).map((version) => ({
        decision: version.decision,
        onRequestTicket: version.ticket_id === ticketId
      })),
      'the release the tick added is denied, not pending'
    ).to.have.deep.members([
      { decision: 'revoked', onRequestTicket: true },
      { decision: 'denied', onRequestTicket: false }
    ]);

    expect(await committedActiveScheduleCount(), 'active schedules after the delete').to.equal(0);
  });
});
