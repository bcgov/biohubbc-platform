// Acceptance tests for SIMSBIOHUB-1217 — every due scheduled download run opens its own ticket
// and creates one pending data release on it.
//
// A "run" is one due schedule handled by one tick. A tick is one call to
// `DownloadScheduleService.runDueSchedules()`, which is all the hourly poll job calls. What a tick
// left is read through the services behind the endpoints: the ticket page and list as a system
// admin, the schedule read, and the download reads as a non-admin user of the download. Where no
// service read shows something (team members, which rows exist), the test reads with plain SQL.
//
// The test connection is the API user, a non-admin, and the only member of each seeded download's
// team. A test acts as a system admin by giving that user the `System Administrator` role for one
// call, then removing it.
//
// Earlier versions are inserted with raw SQL and a create_date in the past: versions created in one
// transaction share the frozen now(), so "newest" would otherwise fall to a tie-break.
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
import { TicketWithHistory } from '../../models/ticket';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadScheduleService } from '../../services/download/download-schedule-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';
import { computeNextRunDate } from '../../utils/cron-utils';

const CRON = '0 2 * * *';
const TIMEZONE = 'America/Vancouver';

interface SeededDownload {
  downloadId: string;
  /** The name the download was created with (its policy's name). */
  name: string;
  /** The approved, built version with no ticket that the download starts with. */
  earlierVersionId: string;
}

interface VersionRow {
  download_version_id: string;
  decision: DownloadVersionDecision;
  ticket_id: string | null;
  status: string;
}

/** A version a run created, once it is known to be on a ticket. */
interface Release {
  downloadVersionId: string;
  ticketId: string;
}

interface RowSnapshot {
  ticketIds: string[];
  teamIds: string[];
  versionIds: string[];
}

describe('Scheduled download releases (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let publishStub: sinon.SinonStub;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // pg-boss is not running in the `make test-db` environment, and the transaction is rolled back.
    publishStub = sinon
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
      await removeRole().catch(() => undefined);
      throw error;
    }
    await removeRole();
    return result;
  }

  /** One tick of the hourly poll. */
  async function runTick(): Promise<void> {
    await new DownloadScheduleService(connection).runDueSchedules();
  }

  /**
   * Insert a version with an explicit create_date offset, build status, decision and ticket.
   */
  async function insertVersion(
    downloadId: string,
    offset: string,
    decision: DownloadVersionDecision,
    ticketId: string | null
  ): Promise<string> {
    const inserted = await connection.sql(SQL`
      INSERT INTO download_version (download_id, status, decision, ticket_id, feature_count, feature_ids, create_date)
      VALUES (
        ${downloadId},
        'ready',
        ${decision},
        ${ticketId},
        0,
        rb_build('{}'::integer[]),
        now() + ${offset}::interval
      )
      RETURNING download_version_id;
    `);
    return inserted.rows[0].download_version_id;
  }

  /**
   * Create a self-serve style download with one earlier approved, built version and no ticket.
   * With `owner: true` the test user is `requested_by` and the only member of the download's team;
   * with `owner: false` the download has `requested_by` null and no team.
   */
  async function createDownload(label: string, opts: { owner: boolean } = { owner: true }): Promise<SeededDownload> {
    const name = `Scheduled release ${label} ${randomUUID().slice(0, 8)}`;
    const downloadService = new DownloadService(connection);
    const { policy_id } = await new DownloadPolicyService(connection).createDownloadPolicy({
      name,
      description: null,
      expressionId: null
    });
    const requestedBy = opts.owner ? connection.systemUserId() : null;
    const { download_id } = await downloadService.createDownload({
      policyId: policy_id,
      format: 'parquet',
      requestedBy
    });
    if (requestedBy !== null) {
      const teamName = `Scheduled release team ${randomUUID().slice(0, 8)}`;
      await downloadService.linkDownloadToNewTeam(download_id, requestedBy, teamName, teamName);
    }
    const earlierVersionId = await insertVersion(download_id, '-2 hours', 'approved', null);
    return { downloadId: download_id, name, earlierVersionId };
  }

  /** Seed a due, active schedule for a download. Direct SQL, relative to the database's own now(). */
  async function seedDueSchedule(downloadId: string): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO download_schedule (download_id, cron_expression, timezone, next_run_date)
      VALUES (${downloadId}, ${CRON}, ${TIMEZONE}, now() - interval '1 hour');
    `);
  }

  /** Let a download's active schedule fall due again. */
  async function makeScheduleDue(downloadId: string): Promise<void> {
    const result = await connection.sql(SQL`
      UPDATE download_schedule
      SET next_run_date = now() - interval '1 hour'
      WHERE download_id = ${downloadId} AND record_end_date IS NULL;
    `);
    expect(result.rowCount, 'active download_schedule row').to.equal(1);
  }

  /** Whether a download's active schedule is due, by the database's own now(). */
  async function isScheduleDue(downloadId: string): Promise<boolean> {
    const result = await connection.sql(SQL`
      SELECT (next_run_date <= now()) AS due
      FROM download_schedule
      WHERE download_id = ${downloadId} AND record_end_date IS NULL;
    `);
    expect(result.rowCount, 'active download_schedule row').to.equal(1);
    return result.rows[0].due;
  }

  /** Every version of a download, read below the service. */
  async function versionsOf(downloadId: string): Promise<VersionRow[]> {
    const result = await connection.sql(SQL`
      SELECT download_version_id, decision, ticket_id, status
      FROM download_version
      WHERE download_id = ${downloadId};
    `);
    return result.rows;
  }

  async function versionRow(downloadVersionId: string): Promise<VersionRow> {
    const result = await connection.sql(SQL`
      SELECT download_version_id, decision, ticket_id, status
      FROM download_version
      WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
    return result.rows[0];
  }

  /** The ids of every ticket in the admin ticket list. */
  async function listedTicketIds(): Promise<string[]> {
    const tickets = await asSystemAdmin(() => new TicketService(connection).getTickets());
    return tickets.map((ticket) => ticket.ticket_id);
  }

  /** Every ticket, team and version row there is, read below the service. */
  async function snapshotRows(): Promise<RowSnapshot> {
    const tickets = await connection.sql(SQL`SELECT ticket_id FROM ticket ORDER BY ticket_id;`);
    const teams = await connection.sql(SQL`SELECT team_id FROM team ORDER BY team_id;`);
    const versions = await connection.sql(
      SQL`SELECT download_version_id FROM download_version ORDER BY download_version_id;`
    );
    return {
      ticketIds: tickets.rows.map((row) => row.ticket_id as string),
      teamIds: teams.rows.map((row) => row.team_id as string),
      versionIds: versions.rows.map((row) => row.download_version_id as string)
    };
  }

  /** Run one tick and return the versions it created for a download. */
  async function runTickFor(downloadId: string): Promise<VersionRow[]> {
    const before = (await versionsOf(downloadId)).map((version) => version.download_version_id);
    await runTick();
    return (await versionsOf(downloadId)).filter((version) => !before.includes(version.download_version_id));
  }

  /**
   * Assert a run created exactly one version for its download and that the version is on a ticket
   * that did not exist before the run.
   */
  function expectOwnNewTicket(created: VersionRow[], ticketIdsBefore: string[], label: string): Release {
    expect(created, `${label}: versions the run created`).to.have.length(1);
    const [version] = created;
    expect(version.ticket_id, `${label}: the run's version should be on a ticket`).to.be.a('string');
    const ticketId = version.ticket_id as string;
    expect(ticketIdsBefore, `${label}: the run's ticket should be new`).to.not.include(ticketId);
    return { downloadVersionId: version.download_version_id, ticketId };
  }

  /** Let the download's schedule run once and return the release it created on its own new ticket. */
  async function runRelease(downloadId: string, label: string): Promise<Release> {
    const ticketIdsBefore = (await snapshotRows()).ticketIds;
    const created = await runTickFor(downloadId);
    return expectOwnNewTicket(created, ticketIdsBefore, label);
  }

  /** A ticket as its page reads it for a system admin. */
  async function adminTicket(ticketId: string): Promise<TicketWithHistory> {
    return asSystemAdmin(() => new TicketService(connection).getTicket(ticketId));
  }

  /** Stand in for the finished build: no worker runs here. */
  async function setBuildStatus(downloadVersionId: string, status: 'ready' | 'failed'): Promise<void> {
    const result = await connection.sql(SQL`
      UPDATE download_version SET status = ${status} WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
  }

  /** Set a release's decision as a system admin. */
  async function decide(downloadId: string, downloadVersionId: string, decision: DownloadVersionDecision) {
    return asSystemAdmin(() =>
      new DownloadService(connection).updateDownloadVersionDecision(downloadId, downloadVersionId, decision)
    );
  }

  /** The version the download's user is served: the download read as the non-admin team member. */
  async function userCurrentVersionId(downloadId: string): Promise<string> {
    const download = await new DownloadService(connection).getAuthorizedDownload(downloadId, connection.systemUserId());
    return download.download_version_id;
  }

  /** The ids of the versions the download's user can list. */
  async function userVersionIds(downloadId: string): Promise<string[]> {
    const { versions } = await new DownloadService(connection).listDownloadVersions(downloadId);
    return versions.map((version) => version.download_version_id);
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

  /** Create a ticket by hand, for an earlier version to sit on. */
  async function createTicket(): Promise<string> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Earlier release ${randomUUID().slice(0, 8)}`,
      description: null,
      priority: 'medium'
    });
    return ticket.ticket_id;
  }

  /** How many members a team has, ended or not. */
  async function countTeamMembers(teamId: string): Promise<number> {
    const result = await connection.sql(SQL`
      SELECT count(*)::int AS count FROM team_member WHERE team_id = ${teamId};
    `);
    return result.rows[0].count;
  }

  /** The ids of every team linked to a download. */
  async function downloadTeamIds(downloadId: string): Promise<string[]> {
    const result = await connection.sql(SQL`
      SELECT team_id FROM download_team WHERE download_id = ${downloadId};
    `);
    return result.rows.map((row) => row.team_id as string);
  }

  /** How many versions are on a ticket. */
  async function countVersionsOnTicket(ticketId: string): Promise<number> {
    const result = await connection.sql(SQL`
      SELECT count(*)::int AS count FROM download_version WHERE ticket_id = ${ticketId};
    `);
    return result.rows[0].count;
  }

  /** Create a `requested` data request on a new ticket. The requester and only team member is the test user. */
  async function createRequest(): Promise<DataRequest> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Scheduled release request ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a scheduled release test',
      priority: 'medium'
    });
    const requester = connection.systemUserId();

    return new DataRequestService(connection).createDataRequestForTicket(ticket.ticket_id, {
      reason: 'Scheduled release test request',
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

  /** Review and approve a request, which stages its release, and return that release's version id. */
  async function approveRequest(dataRequest: DataRequest): Promise<string> {
    await moveStatus(dataRequest.data_request_id, 'reviewed');
    const before = (await versionsOf(dataRequest.download_id)).map((version) => version.download_version_id);

    await moveStatus(dataRequest.data_request_id, 'approved');
    const staged = (await versionsOf(dataRequest.download_id)).filter(
      (version) => !before.includes(version.download_version_id)
    );
    expect(staged, 'reviewed -> approved should stage exactly one version').to.have.length(1);

    await setBuildStatus(staged[0].download_version_id, 'ready');
    return staged[0].download_version_id;
  }

  /** Give a download a schedule through the service, then make it due. */
  async function createDueSchedule(downloadId: string): Promise<void> {
    await asSystemAdmin(() =>
      new DownloadScheduleService(connection).upsertSchedule(downloadId, { cron_expression: CRON })
    );
    await makeScheduleDue(downloadId);
  }

  // ── Tests ────────────────────────────────────────────────────────────

  it('AC1 — a due schedule is advanced as today: last run set, next run the next cron occurrence, same fields', async () => {
    const download = await createDownload('AC1');
    await seedDueSchedule(download.downloadId);
    const scheduleService = new DownloadScheduleService(connection);
    const before = await scheduleService.getActiveSchedule(download.downloadId);
    expect(before.last_run_date, 'no run yet').to.equal(null);

    const tickStart = new Date();
    await runTick();
    const tickEnd = new Date();

    const after = await new DownloadScheduleService(connection).getActiveSchedule(download.downloadId);

    expect(after.last_run_date, 'last_run_date after the tick').to.be.a('string');
    const lastRun = await connection.sql(SQL`
      SELECT (last_run_date >= now() - interval '5 seconds') AS recent
      FROM download_schedule
      WHERE download_schedule_id = ${after.download_schedule_id};
    `);
    expect(lastRun.rows[0].recent, 'last_run_date is the time of the tick').to.equal(true);

    expect(after.next_run_date, 'next_run_date after the tick').to.be.a('string');
    // The next occurrence after the tick; the two candidates differ only if the tick straddles an occurrence.
    expect(new Date(after.next_run_date as string).toISOString(), 'next_run_date').to.be.oneOf([
      computeNextRunDate(CRON, TIMEZONE, tickStart),
      computeNextRunDate(CRON, TIMEZONE, tickEnd)
    ]);

    expect(Object.keys(after).sort(), 'the schedule record keeps its fields').to.deep.equal(Object.keys(before).sort());
    expect(Object.keys(after).sort(), 'the schedule record has no new field').to.deep.equal(
      ['cron_expression', 'download_id', 'download_schedule_id', 'last_run_date', 'next_run_date', 'timezone'].sort()
    );
    expect(after).to.include({
      download_schedule_id: before.download_schedule_id,
      download_id: download.downloadId,
      cron_expression: CRON,
      timezone: TIMEZONE
    });
  });

  it('AC2 — each run gets its own open ticket naming the download and the run, on an empty team that is not the download’s, with or without an owner', async () => {
    const owned = await createDownload('AC2 owned', { owner: true });
    const ownerless = await createDownload('AC2 ownerless', { owner: false });
    expect(await downloadTeamIds(owned.downloadId), 'the owned download has a team').to.have.length(1);
    expect(await downloadTeamIds(ownerless.downloadId), 'the ownerless download has no team').to.have.length(0);
    await seedDueSchedule(owned.downloadId);
    await seedDueSchedule(ownerless.downloadId);

    const rowsBefore = await snapshotRows();
    const listedBefore = await listedTicketIds();
    const versionIdsBefore = rowsBefore.versionIds;

    await runTick();

    const listedAfter = await listedTicketIds();
    const newTicketIds = listedAfter.filter((ticketId) => !listedBefore.includes(ticketId));
    expect(newTicketIds, 'new tickets in the admin ticket list: one per run').to.have.length(2);

    const descriptions: Record<string, string> = {};
    for (const [label, download] of [
      ['owned', owned],
      ['ownerless', ownerless]
    ] as const) {
      const created = (await versionsOf(download.downloadId)).filter(
        (version) => !versionIdsBefore.includes(version.download_version_id)
      );
      const release = expectOwnNewTicket(created, rowsBefore.ticketIds, label);
      expect(newTicketIds, `${label}: the run's ticket is in the admin ticket list`).to.include(release.ticketId);

      const ticket = await adminTicket(release.ticketId);
      expect(ticket.status, `${label}: ticket status`).to.equal('open');
      expect(ticket.subject, `${label}: the subject names the download`).to.include(download.name);
      expect(ticket.description, `${label}: the ticket has a description`).to.be.a('string');
      const description = ticket.description as string;
      expect(description, `${label}: the description names the download`).to.include(download.name);
      descriptions[label] = description;

      expect(rowsBefore.teamIds, `${label}: the ticket's team is new`).to.not.include(ticket.team_id);
      expect(await countTeamMembers(ticket.team_id), `${label}: members of the ticket's team`).to.equal(0);
      expect(ticket.ticket_system_users, `${label}: users on the ticket`).to.deep.equal([]);
      expect(
        await downloadTeamIds(download.downloadId),
        `${label}: the ticket's team is not a team of the download`
      ).to.not.include(ticket.team_id);
    }

    // The two runs do not share a ticket or a team.
    const ownedTicket = (await versionsOf(owned.downloadId)).find(
      (version) => !versionIdsBefore.includes(version.download_version_id)
    )?.ticket_id;
    const ownerlessTicket = (await versionsOf(ownerless.downloadId)).find(
      (version) => !versionIdsBefore.includes(version.download_version_id)
    )?.ticket_id;
    expect(ownedTicket, 'each run has its own ticket').to.not.equal(ownerlessTicket);

    // The description names the run: it carries the schedule's cron expression, or it differs from
    // the description of another run of the same schedule.
    await makeScheduleDue(owned.downloadId);
    const second = await runRelease(owned.downloadId, 'owned, second run');
    const secondDescription = (await adminTicket(second.ticketId)).description;
    expect(
      descriptions.owned.includes(CRON) || descriptions.owned !== secondDescription,
      `the description names the run; first run: "${descriptions.owned}", second run: "${secondDescription}"`
    ).to.equal(true);
  });

  it('AC3 — each run creates one pending release on its ticket and publishes one build job for it', async () => {
    const download = await createDownload('AC3');
    await seedDueSchedule(download.downloadId);

    const release = await runRelease(download.downloadId, 'the run');

    const ticket = await adminTicket(release.ticketId);
    expect(ticket.download_versions, 'releases on the ticket').to.have.length(1);
    expect(ticket.download_versions[0]).to.include({
      download_version_id: release.downloadVersionId,
      download_id: download.downloadId,
      name: download.name,
      decision: 'pending'
    });

    expect(publishStub.callCount, 'build jobs published by the tick').to.equal(1);
    expect(publishStub.firstCall.args[1], 'the build job is for the new version').to.deep.include({
      downloadVersionId: release.downloadVersionId
    });
  });

  it('AC4 — the download’s user gets the earlier approved version until the release is approved on its ticket, then the new one', async () => {
    const download = await createDownload('AC4');
    await seedDueSchedule(download.downloadId);

    const created = await runTickFor(download.downloadId);
    expect(created, 'versions the run created').to.have.length(1);
    const newVersionId = created[0].download_version_id;

    // Before approval.
    expect(await userCurrentVersionId(download.downloadId), 'the user’s version before approval').to.equal(
      download.earlierVersionId
    );
    expect(await userVersionIds(download.downloadId), 'the user’s version list before approval').to.deep.equal([
      download.earlierVersionId
    ]);
    await expectHttpStatus(
      () => new DownloadService(connection).getDownloadVersion(download.downloadId, newVersionId),
      404,
      'getDownloadVersion(new version) as the user before approval'
    );

    // The release is approved on its ticket, once its build is ready.
    const stored = await versionRow(newVersionId);
    expect(stored.ticket_id, 'the run’s version should be on a ticket').to.be.a('string');
    const ticket = await adminTicket(stored.ticket_id as string);
    expect(
      ticket.download_versions.map((version) => version.download_version_id),
      'the ticket lists the release'
    ).to.deep.equal([newVersionId]);
    await setBuildStatus(newVersionId, 'ready');
    const decided = await decide(download.downloadId, newVersionId, 'approved');
    expect(decided).to.deep.equal({ download_version_id: newVersionId, decision: 'approved' });

    // After approval.
    expect(await userCurrentVersionId(download.downloadId), 'the user’s version after approval').to.equal(newVersionId);
    const read = await new DownloadService(connection).getDownloadVersion(download.downloadId, newVersionId);
    expect(read.download_version_id).to.equal(newVersionId);
    expect(await userVersionIds(download.downloadId), 'the user’s version list after approval').to.have.members([
      download.earlierVersionId,
      newVersionId
    ]);
  });

  describe('AC5 — runs are independent', () => {
    const orders: { label: string; first: DownloadVersionDecision; second: DownloadVersionDecision }[] = [
      { label: 'the first run’s release approved, then the second denied', first: 'approved', second: 'denied' },
      { label: 'the second run’s release denied, then the first approved', first: 'denied', second: 'approved' }
    ];

    for (const order of orders) {
      it(`AC5 — two due runs while the first is pending give two tickets with one release each; ${order.label}`, async () => {
        const download = await createDownload('AC5');
        await seedDueSchedule(download.downloadId);

        const firstRun = await runRelease(download.downloadId, 'first run');
        expect(
          (await versionRow(firstRun.downloadVersionId)).decision,
          'the first release before the second run'
        ).to.equal('pending');
        await makeScheduleDue(download.downloadId);
        const secondRun = await runRelease(download.downloadId, 'second run');

        expect(secondRun.ticketId, 'the second run has its own ticket').to.not.equal(firstRun.ticketId);
        for (const run of [firstRun, secondRun]) {
          const ticket = await adminTicket(run.ticketId);
          expect(
            ticket.download_versions.map((version) => ({
              id: version.download_version_id,
              decision: version.decision
            })),
            'each ticket lists its own run’s release only'
          ).to.deep.equal([{ id: run.downloadVersionId, decision: 'pending' }]);
        }

        await setBuildStatus(firstRun.downloadVersionId, 'ready');
        await setBuildStatus(secondRun.downloadVersionId, 'ready');

        // The approval goes to the first run's release and the denial to the second's, in the given order.
        const approvedRun = firstRun;
        const deniedRun = secondRun;
        const decidedFirst = order.first === 'approved' ? approvedRun : deniedRun;
        const decidedSecond = order.first === 'approved' ? deniedRun : approvedRun;

        await decide(download.downloadId, decidedFirst.downloadVersionId, order.first);
        expect((await versionRow(decidedFirst.downloadVersionId)).decision).to.equal(order.first);
        expect(
          (await versionRow(decidedSecond.downloadVersionId)).decision,
          'the other release after the first decision'
        ).to.equal('pending');

        await decide(download.downloadId, decidedSecond.downloadVersionId, order.second);
        expect((await versionRow(decidedSecond.downloadVersionId)).decision).to.equal(order.second);
        expect(
          (await versionRow(decidedFirst.downloadVersionId)).decision,
          'the first-decided release after the second decision'
        ).to.equal(order.first);

        const firstTicket = await adminTicket(approvedRun.ticketId);
        const secondTicket = await adminTicket(deniedRun.ticketId);
        expect(firstTicket.download_versions.map((version) => version.decision)).to.deep.equal(['approved']);
        expect(secondTicket.download_versions.map((version) => version.decision)).to.deep.equal(['denied']);
      });
    }
  });

  it('AC6 — a failed tick leaves no ticket, team or version and both schedules due; the retry creates one ticket and one version per schedule', async () => {
    const first = await createDownload('AC6 first');
    const second = await createDownload('AC6 second');
    await seedDueSchedule(first.downloadId);
    await seedDueSchedule(second.downloadId);
    const rowsBefore = await snapshotRows();

    // The poll runs a tick in one transaction and rolls it back on failure: a savepoint stands in for it.
    publishStub.onSecondCall().rejects(new Error('queue unavailable'));
    await connection.sql(SQL`SAVEPOINT failed_tick;`);
    let tickError: unknown;
    try {
      await runTick();
    } catch (error) {
      tickError = error;
    }
    await connection.sql(SQL`ROLLBACK TO SAVEPOINT failed_tick;`);

    expect(tickError, 'the tick fails when a build job cannot be published').to.be.instanceOf(Error);
    expect(await snapshotRows(), 'tickets, teams and versions after the failed tick').to.deep.equal(rowsBefore);
    expect(await isScheduleDue(first.downloadId), 'the first schedule is still due').to.equal(true);
    expect(await isScheduleDue(second.downloadId), 'the second schedule is still due').to.equal(true);

    // The retry.
    publishStub.resetBehavior();
    publishStub.resolves({ status: 'published', jobId: 'stub-job-id' });
    await runTick();

    const rowsAfter = await snapshotRows();
    const newTicketIds = rowsAfter.ticketIds.filter((ticketId) => !rowsBefore.ticketIds.includes(ticketId));
    const newVersionIds = rowsAfter.versionIds.filter((versionId) => !rowsBefore.versionIds.includes(versionId));
    expect(newVersionIds, 'new versions after the retry: one per schedule').to.have.length(2);
    expect(newTicketIds, 'new tickets after the retry: one per schedule').to.have.length(2);

    const runTicketIds: string[] = [];
    for (const [label, download] of [
      ['first', first],
      ['second', second]
    ] as const) {
      const created = (await versionsOf(download.downloadId)).filter(
        (version) => !rowsBefore.versionIds.includes(version.download_version_id)
      );
      const release = expectOwnNewTicket(created, rowsBefore.ticketIds, `${label} schedule`);
      expect(await countVersionsOnTicket(release.ticketId), `${label} schedule: versions on its ticket`).to.equal(1);
      runTicketIds.push(release.ticketId);
    }
    expect(runTicketIds, 'the two new tickets are the two runs’ tickets').to.have.members(newTicketIds);
    expect(await isScheduleDue(first.downloadId), 'the first schedule after the retry').to.equal(false);
    expect(await isScheduleDue(second.downloadId), 'the second schedule after the retry').to.equal(false);
  });

  it('AC7 — a failed scheduled build shows as failed on its ticket, the user cannot get it, and the next run creates its own ticket and release', async () => {
    const download = await createDownload('AC7');
    await seedDueSchedule(download.downloadId);

    const failedRun = await runRelease(download.downloadId, 'the run whose build fails');
    await setBuildStatus(failedRun.downloadVersionId, 'failed');

    const ticket = await adminTicket(failedRun.ticketId);
    expect(
      ticket.download_versions.map((version) => ({ id: version.download_version_id, status: version.status })),
      'the failed version stays on its ticket'
    ).to.deep.equal([{ id: failedRun.downloadVersionId, status: 'failed' }]);

    await expectHttpStatus(
      () => new DownloadService(connection).getDownloadVersion(download.downloadId, failedRun.downloadVersionId),
      404,
      'getDownloadVersion(failed version) as the user'
    );
    expect(await userCurrentVersionId(download.downloadId), 'the user’s version').to.equal(download.earlierVersionId);
    expect(await userVersionIds(download.downloadId), 'the user’s version list').to.deep.equal([
      download.earlierVersionId
    ]);

    await makeScheduleDue(download.downloadId);
    const nextRun = await runRelease(download.downloadId, 'the next run');

    expect(nextRun.ticketId, 'the next run has its own ticket').to.not.equal(failedRun.ticketId);
    const nextTicket = await adminTicket(nextRun.ticketId);
    expect(
      nextTicket.download_versions.map((version) => ({ id: version.download_version_id, decision: version.decision })),
      'the next run’s ticket lists its own pending release'
    ).to.deep.equal([{ id: nextRun.downloadVersionId, decision: 'pending' }]);
    // The failed version is still where it was.
    expect(await versionRow(failedRun.downloadVersionId)).to.include({
      ticket_id: failedRun.ticketId,
      status: 'failed'
    });
  });

  it('AC8 — a self-serve download creates no ticket and its first version is approved with no ticket', async () => {
    const listedBefore = await listedTicketIds();
    const rowsBefore = await snapshotRows();
    const name = `Scheduled release AC8 ${randomUUID().slice(0, 8)}`;

    const { download_id: downloadId } = await new DownloadService(connection).createDownloadRequest({
      name,
      description: null,
      expression: null,
      requestedBy: connection.systemUserId()
    });

    expect(await listedTicketIds(), 'the admin ticket list').to.have.members(listedBefore);
    expect((await snapshotRows()).ticketIds, 'ticket rows').to.deep.equal(rowsBefore.ticketIds);

    const versions = await versionsOf(downloadId);
    expect(versions, 'versions of the new download').to.have.length(1);
    expect(versions[0]).to.include({ decision: 'approved', ticket_id: null });
    expect(publishStub.callCount, 'build jobs published').to.equal(1);

    // The requester gets it at once.
    expect(await userCurrentVersionId(downloadId)).to.equal(versions[0].download_version_id);
    const read = await new DownloadService(connection).getDownloadVersion(downloadId, versions[0].download_version_id);
    expect(read.decision).to.equal('approved');
  });

  describe('AC10 — a run takes nothing from an earlier version', () => {
    const newestStates: { label: string; decision: DownloadVersionDecision; onTicket: boolean }[] = [
      { label: 'approved with no ticket', decision: 'approved', onTicket: false },
      { label: 'approved on a ticket', decision: 'approved', onTicket: true },
      { label: 'pending', decision: 'pending', onTicket: true },
      { label: 'denied', decision: 'denied', onTicket: true },
      { label: 'revoked', decision: 'revoked', onTicket: true }
    ];

    for (const state of newestStates) {
      it(`AC10 — when the newest version is ${state.label}, the run creates a pending version on a new ticket no earlier version is on`, async () => {
        const download = await createDownload('AC10');
        const earlierTicketId = state.onTicket ? await createTicket() : null;
        const newestVersionId = await insertVersion(download.downloadId, '-1 hour', state.decision, earlierTicketId);
        await seedDueSchedule(download.downloadId);
        const rowsBefore = await snapshotRows();

        const created = await runTickFor(download.downloadId);

        const release = expectOwnNewTicket(created, rowsBefore.ticketIds, `newest ${state.label}`);
        expect(release.ticketId, 'the run does not reuse the newest version’s ticket').to.not.equal(earlierTicketId);
        expect(created[0].decision, 'the run’s version starts pending').to.equal('pending');
        expect(await countVersionsOnTicket(release.ticketId), 'versions on the run’s ticket').to.equal(1);

        const ticket = await adminTicket(release.ticketId);
        expect(
          ticket.download_versions.map((version) => ({ id: version.download_version_id, decision: version.decision })),
          'the run’s ticket lists its pending release only'
        ).to.deep.equal([{ id: release.downloadVersionId, decision: 'pending' }]);

        // The earlier versions are as they were.
        expect(await versionRow(newestVersionId)).to.include({ decision: state.decision, ticket_id: earlierTicketId });
        expect(await versionRow(download.earlierVersionId)).to.include({ decision: 'approved', ticket_id: null });
      });
    }
  });

  describe('AC11 — a denied request still stops its runs', () => {
    it('AC11 — a due schedule for a denied request’s download advances and creates no ticket, team or version', async () => {
      const dataRequest = await createRequest();
      await approveRequest(dataRequest);
      await createDueSchedule(dataRequest.download_id);
      await moveStatus(dataRequest.data_request_id, 'denied');
      await makeScheduleDue(dataRequest.download_id);
      const rowsBefore = await snapshotRows();
      const listedBefore = await listedTicketIds();

      await runTick();

      expect(await snapshotRows(), 'tickets, teams and versions after the tick').to.deep.equal(rowsBefore);
      expect(await listedTicketIds(), 'the admin ticket list').to.have.members(listedBefore);
      expect(publishStub.callCount, 'build jobs published: the staged release only').to.equal(1);

      expect(await isScheduleDue(dataRequest.download_id), 'the schedule is no longer due').to.equal(false);
      const schedule = await new DownloadScheduleService(connection).getActiveSchedule(dataRequest.download_id);
      expect(schedule.last_run_date, 'last_run_date').to.be.a('string');
    });

    it('AC11 — denying a request revokes its approved scheduled release and denies its pending one, each on its own ticket', async () => {
      const dataRequest = await createRequest();
      const downloadId = dataRequest.download_id;
      const stagedId = await approveRequest(dataRequest);
      await decide(downloadId, stagedId, 'approved');
      await createDueSchedule(downloadId);

      // Two scheduled runs while the request is approved, each on its own ticket.
      const approvedRun = await runRelease(downloadId, 'first scheduled run');
      await makeScheduleDue(downloadId);
      const pendingRun = await runRelease(downloadId, 'second scheduled run');
      expect(approvedRun.ticketId, 'a scheduled run does not join the request’s ticket').to.not.equal(
        dataRequest.ticket_id
      );
      expect(pendingRun.ticketId, 'a scheduled run does not join the request’s ticket').to.not.equal(
        dataRequest.ticket_id
      );
      expect(pendingRun.ticketId, 'each scheduled run has its own ticket').to.not.equal(approvedRun.ticketId);

      await setBuildStatus(approvedRun.downloadVersionId, 'ready');
      await decide(downloadId, approvedRun.downloadVersionId, 'approved');
      expect((await versionRow(approvedRun.downloadVersionId)).decision).to.equal('approved');
      expect((await versionRow(pendingRun.downloadVersionId)).decision).to.equal('pending');

      await moveStatus(dataRequest.data_request_id, 'denied');

      expect(
        (await versionRow(approvedRun.downloadVersionId)).decision,
        'the approved scheduled release after the denial'
      ).to.equal('revoked');
      expect(
        (await versionRow(pendingRun.downloadVersionId)).decision,
        'the pending scheduled release after the denial'
      ).to.equal('denied');
      expect((await versionRow(stagedId)).decision, 'the request’s own approved release').to.equal('revoked');

      // They stay on their own tickets.
      expect((await versionRow(approvedRun.downloadVersionId)).ticket_id).to.equal(approvedRun.ticketId);
      expect((await versionRow(pendingRun.downloadVersionId)).ticket_id).to.equal(pendingRun.ticketId);
    });
  });
});
