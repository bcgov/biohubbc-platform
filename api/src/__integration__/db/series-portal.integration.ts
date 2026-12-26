// Integration tests for the series a user sees in the Portal: the list of series whose team they are on, one series with
// the subseries and submissions they can open, their contributors, and the people they can name as submitters.

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { MAX_INTEGER_ID, SYSTEM_IDENTITY_SOURCE } from '../../constants/database';
import { SERIES_PATH_SEPARATOR } from '../../constants/series';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiNotFoundError } from '../../errors/api-error';
import { AccessibleSeries, SeriesRecord } from '../../models/series';
import { ContributorSubmitter, SystemUser } from '../../models/system-user';
import { SeriesRepository } from '../../repositories/series-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { TeamAuthorizationService } from '../../services/authorization/team-authorization-service';
import { ContributorService } from '../../services/contributor-service';
import { ContributorSystemUserService } from '../../services/contributor-system-user-service';
import { SeriesService } from '../../services/series-service';
import { UserService } from '../../services/user-service';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { addTeamMember, createTeam } from '../helpers/test-rbac-helpers';
import { captureRejection } from '../helpers/test-rejection-helpers';
import {
  assignTestSubmissionToSeries,
  createTestContributor,
  createTestSeries,
  endTestSeries,
  getTestSeriesTeamMemberIds,
  getTestSubmissionContributorId
} from '../helpers/test-series-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

const BY_PATH: ApiPaginationOptions = { page: 1, limit: 10, sort: 'path', order: 'asc' };

/** A chain of three series, in which a test sets the caller's access to the middle one. */
interface SeriesChain {
  /** The root series. */
  parent: SeriesRecord;
  /** The subseries of `parent`. */
  middle: SeriesRecord;
  /** The subseries of `middle`. */
  child: SeriesRecord;
}

/** The states of a user's access to a series, each with whether the user can open the series. */
const MEMBERSHIP_SCENARIOS: {
  scenario: string;
  /** Whether the user is put on the series' team when the series is created. */
  isMember: boolean;
  /** Changes the series, its team or the membership after the series is created. */
  change?: (connection: IDBConnection, series: SeriesRecord, systemUserId: number) => Promise<unknown>;
  expected: boolean;
}[] = [
  { scenario: 'a member', isMember: true, expected: true },
  { scenario: 'a user who was never on the team', isMember: false, expected: false },
  {
    scenario: 'a member whose membership ended',
    isMember: true,
    change: (connection, series, systemUserId) =>
      connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${series.team_id} AND system_user_id = ${systemUserId};
      `),
    expected: false
  },
  {
    scenario: 'a member of a team that ended',
    isMember: true,
    change: (connection, series) =>
      connection.sql(SQL`UPDATE team SET record_end_date = now() WHERE team_id = ${series.team_id};`),
    expected: false
  },
  {
    scenario: 'a member of a series that ended',
    isMember: true,
    change: (connection, series) => endTestSeries(connection, series.series_id),
    expected: false
  }
];

/**
 * Create a system user, so a test reads only what it gave that user access to.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {object} [options] - Overrides for the user.
 * @param {(string | null)} [options.displayName] - The user's display name. None by default.
 * @param {string} [options.identifier] - The user's identifier. A random identifier by default.
 * @param {SYSTEM_IDENTITY_SOURCE} [options.identitySource] - The user's identity source. IDIR by default.
 * @return {Promise<SystemUser>} The user.
 */
function createTestUser(
  connection: IDBConnection,
  options: { displayName?: string | null; identifier?: string; identitySource?: SYSTEM_IDENTITY_SOURCE } = {}
): Promise<SystemUser> {
  return new UserService(connection).addSystemUser(
    randomUUID(),
    options.identifier ?? `portal-${randomUUID()}`,
    options.identitySource ?? SYSTEM_IDENTITY_SOURCE.IDIR,
    { displayName: options.displayName ?? null, email: null, givenName: null, familyName: null, agency: null }
  );
}

/**
 * Create a root series with its own create date. The date can only be set as the row is inserted.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} contributorId - The contributor that owns the series.
 * @param {number} systemUserId - The member of the series' team.
 * @param {string} createDate - The create date.
 * @return {Promise<number>} The id of the series.
 */
async function createDatedSeries(
  connection: IDBConnection,
  contributorId: number,
  systemUserId: number,
  createDate: string
): Promise<number> {
  const teamId = await createTeam(connection, `Series Team ${randomUUID()}`);
  await addTeamMember(connection, teamId, systemUserId);

  const response = await connection.sql<{ series_id: number }>(SQL`
    INSERT INTO series (contributor_id, team_id, name, create_date)
    VALUES (${contributorId}, ${teamId}, ${`Series ${randomUUID()}`}, ${createDate})
    RETURNING series_id;
  `);

  return response.rows[0].series_id;
}

/**
 * Put a user on the team of a submission.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} submissionId - The submission whose team gains a member.
 * @param {number} systemUserId - The new member.
 * @return {Promise<void>}
 */
async function addSubmissionTeamMember(
  connection: IDBConnection,
  submissionId: number,
  systemUserId: number
): Promise<void> {
  const response = await connection.sql<{ team_id: string }>(
    SQL`SELECT team_id FROM submission WHERE submission_id = ${submissionId};`
  );

  await addTeamMember(connection, response.rows[0].team_id, systemUserId);
}

/**
 * Set a submission's name and submitted timestamp.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} submissionId - The submission to change.
 * @param {string} name - The new name.
 * @param {string} submittedTimestamp - The new submitted timestamp.
 * @return {Promise<{ submission_id: number; name: string; submitted_timestamp: string }>} The submission as stored.
 */
async function updateTestSubmission(
  connection: IDBConnection,
  submissionId: number,
  name: string,
  submittedTimestamp: string
): Promise<{ submission_id: number; name: string; submitted_timestamp: string }> {
  const response = await connection.sql<{ submission_id: number; name: string; submitted_timestamp: string }>(SQL`
    UPDATE submission SET name = ${name}, submitted_timestamp = ${submittedTimestamp}
    WHERE submission_id = ${submissionId}
    RETURNING submission_id, name, submitted_timestamp;
  `);

  return response.rows[0];
}

/**
 * Count the system users.
 *
 * @param {IDBConnection} connection - The open connection to read on.
 * @return {Promise<number>} The number of system users.
 */
async function getSystemUserCount(connection: IDBConnection): Promise<number> {
  const response = await connection.sql<{ count: number }>(SQL`SELECT count(*)::integer AS count FROM "system_user";`);

  return response.rows[0].count;
}

/**
 * Format the paths of listed series, so a test can compare a whole list at once.
 *
 * @param {AccessibleSeries[]} series - The listed series.
 * @return {string[]} The names of each path, joined by the path separator.
 */
function formatPaths(series: AccessibleSeries[]): string[] {
  return series.map((row) => row.path.map((item) => item.name).join(SERIES_PATH_SEPARATOR));
}

/**
 * Build the row expected for a user in a list of submitters.
 *
 * @param {SystemUser} user - The user.
 * @param {SYSTEM_IDENTITY_SOURCE} identitySource - The user's identity source.
 * @return {ContributorSubmitter} The row.
 */
function toSubmitter(user: SystemUser, identitySource: SYSTEM_IDENTITY_SOURCE): ContributorSubmitter {
  return {
    user_guid: user.user_guid,
    user_identifier: user.user_identifier,
    display_name: user.display_name,
    identity_source: identitySource
  };
}

describe('Portal series (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let seriesService: SeriesService;
  /** The user the reads are made for. */
  let userId: number;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // The bitmap job queue is not running here, and these tests do not depend on the bitmap.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    connection = getAPIUserDBConnection();
    await connection.open();
    seriesService = new SeriesService(connection);
    userId = (await createTestUser(connection)).system_user_id;
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    await connection.release();
  });

  /**
   * Create a chain of three series with the user on the teams of the first and the last.
   *
   * @param {boolean} isMiddleMember - Whether the user is also on the team of the middle series.
   * @return {Promise<SeriesChain>} The series.
   */
  async function createSeriesChain(isMiddleMember: boolean): Promise<SeriesChain> {
    const contributorId = await createTestContributor(connection);
    const parent = await createTestSeries(connection, { contributorId, name: 'Parent', systemUserIds: [userId] });
    const middle = await createTestSeries(connection, {
      contributorId,
      parentSeriesId: parent.series_id,
      name: 'Middle',
      systemUserIds: [isMiddleMember ? userId : connection.systemUserId()]
    });
    const child = await createTestSeries(connection, {
      contributorId,
      parentSeriesId: middle.series_id,
      name: 'Child',
      systemUserIds: [userId]
    });

    return { parent, middle, child };
  }

  /**
   * Create four series of one contributor, with the user on every team. They are created out of path order.
   *
   * @return {Promise<{ moose: SeriesRecord; clientId: string }>} The first series by path, and the contributor's
   * client id.
   */
  async function createPathFixture(): Promise<{ moose: SeriesRecord; clientId: string }> {
    const clientId = randomUUID();
    const contributorId = await new ContributorService(connection).ensureContributor(clientId);
    const systemUserIds = [userId];
    const mooseAlpha = await createTestSeries(connection, { contributorId, name: 'Moose Alpha', systemUserIds });
    const moose = await createTestSeries(connection, { contributorId, name: 'Moose', systemUserIds });
    await createTestSeries(connection, {
      contributorId,
      parentSeriesId: mooseAlpha.series_id,
      name: '2025',
      systemUserIds
    });
    await createTestSeries(connection, {
      contributorId,
      parentSeriesId: moose.series_id,
      name: 'Zebra',
      systemUserIds
    });

    return { moose, clientId };
  }

  describe('getAccessibleSeriesList', () => {
    it('lists the series whose own team the user is on, each directly before its subseries', async () => {
      const { moose, clientId } = await createPathFixture();

      const result = await seriesService.getAccessibleSeriesList(userId, {}, BY_PATH);

      expect(formatPaths(result.series)).to.deep.equal(['Moose', 'Moose / Zebra', 'Moose Alpha', 'Moose Alpha / 2025']);
      expect(result.series[0]).to.deep.equal({
        series_id: moose.series_id,
        name: 'Moose',
        create_date: moose.create_date,
        contributor_name: clientId,
        path: [{ series_id: moose.series_id, name: 'Moose' }]
      });
      expect(result.pagination).to.deep.equal({
        total: 4,
        per_page: 10,
        current_page: 1,
        last_page: 1,
        sort: 'path',
        order: 'asc'
      });
    });

    it('lists a series only when the user is on its own team, whatever the teams of its parent and its child', async () => {
      const { parent, middle, child } = await createSeriesChain(false);

      const result = await seriesService.getAccessibleSeriesList(userId, {}, BY_PATH);

      expect(result.series.map((row) => row.series_id)).to.deep.equal([parent.series_id, child.series_id]);
      expect(result.series[1].path).to.deep.equal([
        { series_id: parent.series_id, name: 'Parent' },
        { series_id: middle.series_id, name: 'Middle' },
        { series_id: child.series_id, name: 'Child' }
      ]);
      expect(result.pagination.total).to.equal(2);
    });

    it('matches the keyword against the whole path, ignoring case', async () => {
      await createPathFixture();

      const [zebra, mooseAlpha, acrossNames] = await Promise.all(
        ['ZEBRA', 'moose alpha', 'moose / z'].map((keyword) =>
          seriesService.getAccessibleSeriesList(userId, { keyword }, BY_PATH)
        )
      );

      expect(formatPaths(zebra.series)).to.deep.equal(['Moose / Zebra']);
      expect(zebra.pagination.total).to.equal(1);
      expect(formatPaths(mooseAlpha.series)).to.deep.equal(['Moose Alpha', 'Moose Alpha / 2025']);
      expect(mooseAlpha.pagination.total).to.equal(2);
      expect(formatPaths(acrossNames.series)).to.deep.equal(['Moose / Zebra']);
    });

    it('returns one page and the total of all pages', async () => {
      await createPathFixture();

      const result = await seriesService.getAccessibleSeriesList(userId, {}, { ...BY_PATH, page: 2, limit: 3 });

      expect(formatPaths(result.series)).to.deep.equal(['Moose Alpha / 2025']);
      expect(result.pagination).to.deep.equal({
        total: 4,
        per_page: 3,
        current_page: 2,
        last_page: 2,
        sort: 'path',
        order: 'asc'
      });
    });

    it('sorts by contributor name in both directions', async () => {
      const contributorService = new ContributorService(connection);
      const contributorB = await contributorService.ensureContributor(`b-portal-${randomUUID()}`);
      const contributorA = await contributorService.ensureContributor(`a-portal-${randomUUID()}`);
      const { series_id: seriesB } = await createTestSeries(connection, {
        contributorId: contributorB,
        name: 'First by path',
        systemUserIds: [userId]
      });
      const { series_id: seriesA } = await createTestSeries(connection, {
        contributorId: contributorA,
        name: 'Second by path',
        systemUserIds: [userId]
      });

      const [ascending, descending] = await Promise.all(
        (['asc', 'desc'] as const).map((order) =>
          seriesService.getAccessibleSeriesList(userId, {}, { ...BY_PATH, sort: 'contributor_name', order })
        )
      );

      expect(ascending.series.map((row) => row.series_id)).to.deep.equal([seriesA, seriesB]);
      expect(descending.series.map((row) => row.series_id)).to.deep.equal([seriesB, seriesA]);
    });

    it('sorts by created date in both directions', async () => {
      const contributorId = await createTestContributor(connection);
      const later = await createDatedSeries(connection, contributorId, userId, '2026-02-01T00:00:00Z');
      const earlier = await createDatedSeries(connection, contributorId, userId, '2026-01-01T00:00:00Z');

      const [ascending, descending] = await Promise.all(
        (['asc', 'desc'] as const).map((order) =>
          seriesService.getAccessibleSeriesList(userId, {}, { ...BY_PATH, sort: 'create_date', order })
        )
      );

      expect(ascending.series.map((row) => row.series_id)).to.deep.equal([earlier, later]);
      expect(descending.series.map((row) => row.series_id)).to.deep.equal([later, earlier]);
    });
  });

  describe('getAccessibleSeries', () => {
    it('returns the series with its depth, whether it can take a subseries, and a path flagged per entry', async () => {
      const clientId = randomUUID();
      const contributorId = await new ContributorService(connection).ensureContributor(clientId);
      const parent = await createTestSeries(connection, { contributorId, name: 'Wildlife' });
      const middle = await createTestSeries(connection, {
        contributorId,
        parentSeriesId: parent.series_id,
        name: 'Moose',
        systemUserIds: [userId]
      });
      const child = await createTestSeries(connection, {
        contributorId,
        parentSeriesId: middle.series_id,
        name: '2025',
        systemUserIds: [userId]
      });
      const parentItem = { series_id: parent.series_id, name: 'Wildlife', is_accessible: false };
      const middleItem = { series_id: middle.series_id, name: 'Moose', is_accessible: true };
      const childItem = { series_id: child.series_id, name: '2025', is_accessible: true };

      const results = await Promise.all(
        [middle, child].map((series) => seriesService.getAccessibleSeries(series.series_id, userId))
      );

      expect(results.map((result) => result.series)).to.deep.equal([
        {
          series_id: middle.series_id,
          contributor_id: contributorId,
          contributor_name: clientId,
          name: 'Moose',
          description: null,
          depth: 2,
          can_have_subseries: true,
          path: [parentItem, middleItem]
        },
        {
          series_id: child.series_id,
          contributor_id: contributorId,
          contributor_name: clientId,
          name: '2025',
          description: null,
          depth: 3,
          can_have_subseries: false,
          path: [parentItem, middleItem, childItem]
        }
      ]);
    });

    it('returns the subseries whose own team the user is on, by name', async () => {
      const contributorId = await createTestContributor(connection);
      const systemUserIds = [userId];
      const { series_id: parentSeriesId } = await createTestSeries(connection, { contributorId, systemUserIds });
      const beta = await createTestSeries(connection, { contributorId, parentSeriesId, name: 'beta', systemUserIds });
      const alpha = await createTestSeries(connection, { contributorId, parentSeriesId, name: 'Alpha', systemUserIds });
      await createTestSeries(connection, { contributorId, parentSeriesId, name: 'Gamma' });
      await createTestSeries(connection, {
        contributorId,
        parentSeriesId: alpha.series_id,
        name: 'Nested',
        systemUserIds
      });

      const result = await seriesService.getAccessibleSeries(parentSeriesId, userId);

      expect(result.subseries).to.deep.equal([
        { series_id: alpha.series_id, name: 'Alpha', description: null },
        { series_id: beta.series_id, name: 'beta', description: null }
      ]);
    });

    it('returns the submissions filed in the series whose own team the user is on, newest first, with upload counts', async () => {
      const newest = await createTestSubmission(connection);
      const otherTeam = await createTestSubmission(connection);
      const oldest = await createTestSubmission(connection);
      const ended = await createTestSubmission(connection);
      const nested = await createTestSubmission(connection);
      const contributorId = await getTestSubmissionContributorId(connection, newest);
      const series = await createTestSeries(connection, { contributorId, systemUserIds: [userId] });
      const subseries = await createTestSeries(connection, {
        contributorId,
        parentSeriesId: series.series_id,
        systemUserIds: [userId]
      });
      for (const submissionId of [newest, otherTeam, oldest, ended]) {
        await assignTestSubmissionToSeries(connection, submissionId, series.series_id);
      }
      await assignTestSubmissionToSeries(connection, nested, subseries.series_id);
      for (const submissionId of [newest, oldest, ended, nested]) {
        await addSubmissionTeamMember(connection, submissionId, userId);
      }
      await createTestUpload(connection, newest);
      await createTestUpload(connection, newest);
      const endedUploadId = await createTestUpload(connection, newest);
      await connection.sql(
        SQL`UPDATE submission_upload SET record_end_date = now() WHERE submission_upload_id = ${endedUploadId};`
      );
      // The newest submission has the lowest id, so an order by id alone would be the reverse.
      const newestRow = await updateTestSubmission(connection, newest, 'Newest', '2026-02-01T00:00:00Z');
      const oldestRow = await updateTestSubmission(connection, oldest, 'Oldest', '2026-01-01T00:00:00Z');
      await connection.sql(SQL`UPDATE submission SET record_end_date = now() WHERE submission_id = ${ended};`);

      const result = await seriesService.getAccessibleSeries(series.series_id, userId);

      expect(result.submissions).to.deep.equal([
        { ...newestRow, upload_count: 2 },
        { ...oldestRow, upload_count: 0 }
      ]);
    });

    it('answers not found for an id no series has and for an ended series', async () => {
      const ended = await createTestSeries(connection, { systemUserIds: [userId] });
      await endTestSeries(connection, ended.series_id);

      for (const seriesId of [MAX_INTEGER_ID, ended.series_id]) {
        const error = await captureRejection(seriesService.getAccessibleSeries(seriesId, userId));

        expect(error).to.be.instanceOf(ApiNotFoundError);
        expect((error as ApiNotFoundError).message).to.equal('Series not found');
      }
    });
  });

  describe('membership parity: the Team rule and the Portal statements', () => {
    for (const { scenario, isMember, change, expected } of MEMBERSHIP_SCENARIOS) {
      it(`${scenario}: the rule, the list, the count, the parent's subseries and the path flag all answer ${expected}`, async () => {
        const { parent, middle, child } = await createSeriesChain(isMember);
        await change?.(connection, middle, userId);
        const repository = new SeriesRepository(connection);

        const rule = await new TeamAuthorizationService(connection).isUserAuthorizedForTeamEntity(userId, {
          entity: 'series',
          seriesId: middle.series_id
        });
        const list = await seriesService.getAccessibleSeriesList(userId, {}, BY_PATH);
        const subseries = await repository.getAccessibleSubseries(parent.series_id, userId);
        const childSeries = await repository.findSeriesWithAccessiblePath(child.series_id, userId);

        expect({
          rule,
          listed: list.series.map((row) => row.name),
          total: list.pagination.total,
          subseries: subseries.map((row) => row.name),
          path: childSeries?.path.map((item) => [item.name, item.is_accessible])
        }).to.deep.equal({
          rule: expected,
          listed: expected ? ['Parent', 'Middle', 'Child'] : ['Parent', 'Child'],
          total: expected ? 3 : 2,
          subseries: expected ? ['Middle'] : [],
          path: [
            ['Parent', true],
            ['Middle', expected],
            ['Child', true]
          ]
        });
      });
    }
  });

  describe('getContributorsBySystemUserId', () => {
    it('lists the active contributors the user is an active member of, by client id', async () => {
      const contributorService = new ContributorService(connection);
      const token = randomUUID();
      const lower = await contributorService.ensureContributorForSystemUser(`b-${token}`, userId);
      const upper = await contributorService.ensureContributorForSystemUser(`A-${token}`, userId);
      const endedMembership = await contributorService.ensureContributorForSystemUser(`c-${token}`, userId);
      const endedContributor = await contributorService.ensureContributorForSystemUser(`d-${token}`, userId);
      await contributorService.ensureContributor(`e-${token}`);
      await connection.sql(
        SQL`UPDATE contributor_system_user SET record_end_date = now() WHERE contributor_id = ${endedMembership};`
      );
      await connection.sql(
        SQL`UPDATE contributor SET record_end_date = now() WHERE contributor_id = ${endedContributor};`
      );

      const result = await contributorService.getContributorsBySystemUserId(userId);

      expect(result).to.deep.equal([
        { contributor_id: upper, client_id: `A-${token}` },
        { contributor_id: lower, client_id: `b-${token}` }
      ]);
    });
  });

  describe('getContributorSubmitters', () => {
    it('lists the other active members who are people, by name', async () => {
      const { IDIR, BCEID_BASIC, BCEID_BUSINESS, SYSTEM } = SYSTEM_IDENTITY_SOURCE;
      const service = new ContributorSystemUserService(connection);
      const contributorId = await createTestContributor(connection);
      const otherContributorId = await createTestContributor(connection);
      const unnamed = await createTestUser(connection, {
        identifier: `charlie-${randomUUID()}`,
        identitySource: BCEID_BUSINESS
      });
      const beta = await createTestUser(connection, { displayName: 'beta person', identitySource: BCEID_BASIC });
      const alpha = await createTestUser(connection, { displayName: 'Alpha Person', identitySource: IDIR });
      const endedMember = await createTestUser(connection, { displayName: 'Ended Member' });
      const endedUser = await createTestUser(connection, { displayName: 'Ended User' });
      const serviceAccount = await createTestUser(connection, { displayName: 'Service', identitySource: SYSTEM });
      const otherMember = await createTestUser(connection, { displayName: 'Other Member' });
      for (const member of [unnamed, beta, alpha, endedMember, endedUser, serviceAccount]) {
        await service.ensureContributorSystemUser(contributorId, member.system_user_id);
      }
      await service.ensureContributorSystemUser(contributorId, userId);
      await service.ensureContributorSystemUser(otherContributorId, otherMember.system_user_id);
      await connection.sql(SQL`
        UPDATE contributor_system_user SET record_end_date = now()
        WHERE system_user_id = ${endedMember.system_user_id};
      `);
      await connection.sql(
        SQL`UPDATE "system_user" SET record_end_date = now() WHERE system_user_id = ${endedUser.system_user_id};`
      );

      const result = await service.getContributorSubmitters(contributorId, userId);

      expect(result).to.deep.equal([
        toSubmitter(alpha, IDIR),
        toSubmitter(beta, BCEID_BASIC),
        toSubmitter(unnamed, BCEID_BUSINESS)
      ]);
    });

    it("names members a new series' team can be built from, reusing their user records", async () => {
      const service = new ContributorSystemUserService(connection);
      const callerId = connection.systemUserId();
      const contributorId = await createTestContributor(connection);
      const members = [await createTestUser(connection), await createTestUser(connection)];
      for (const systemUserId of [callerId, ...members.map((member) => member.system_user_id)]) {
        await service.ensureContributorSystemUser(contributorId, systemUserId);
      }
      const userCount = await getSystemUserCount(connection);

      const submitters = await service.getContributorSubmitters(contributorId, callerId);
      const series = await seriesService.createSeries(
        { contributor_id: contributorId, parent_series_id: null, name: 'Moose', description: null },
        submitters.map((row) => ({
          guid: row.user_guid,
          identifier: row.user_identifier,
          identitySource: row.identity_source as SYSTEM_IDENTITY_SOURCE
        }))
      );

      expect(await getTestSeriesTeamMemberIds(connection, series.series_id)).to.deep.equal(
        [callerId, ...members.map((member) => member.system_user_id)].sort((a, b) => a - b)
      );
      expect(await getSystemUserCount(connection)).to.equal(userCount);
    });
  });
});
