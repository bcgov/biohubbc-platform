// Integration tests for series: the `series` table and `submission.series_id`, creating series and subseries with
// their teams, the path of a series, and the constraints that keep a series and its submissions in one contributor.

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import SQL, { SQLStatement } from 'sql-template-strings';
import { MAX_SERIES_DEPTH } from '../../constants/series';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError, ApiExecuteSQLError, ApiNotFoundError, ApiValidationError } from '../../errors/api-error';
import { SeriesRecord } from '../../models/series';
import { SeriesRepository } from '../../repositories/series-repository';
import { buildSeriesPathSubquery } from '../../repositories/sql-fragments';
import { SeriesService } from '../../services/series-service';
import { createTeam } from '../helpers/test-rbac-helpers';
import { captureRejection } from '../helpers/test-rejection-helpers';
import {
  assignTestSubmissionToSeries,
  createTestContributor,
  createTestSeries,
  endTestSeries,
  getTestSubmissionContributorId
} from '../helpers/test-series-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/**
 * Run a statement the database must refuse, and return the database's message.
 *
 * A refused statement aborts its transaction, so the statement runs inside a savepoint that is rolled back.
 *
 * @param {IDBConnection} connection - The open connection to run the statement on.
 * @param {SQLStatement} statement - The statement expected to break a constraint.
 * @return {Promise<unknown>} The message of the database error.
 */
async function captureDatabaseRefusal(connection: IDBConnection, statement: SQLStatement): Promise<unknown> {
  await connection.sql(SQL`SAVEPOINT database_refusal;`);
  const error = await captureRejection(connection.sql(statement));
  await connection.sql(SQL`ROLLBACK TO SAVEPOINT database_refusal;`);

  expect(error).to.be.instanceOf(ApiExecuteSQLError);

  return ((error as ApiExecuteSQLError).errors[0] as { message?: string }).message;
}

/**
 * Read the system users that are active members of a team, in id order.
 *
 * @param {IDBConnection} connection - The open connection to read on.
 * @param {string} teamId - The team to read.
 * @return {Promise<number[]>} The members' system user ids.
 */
async function getTeamMemberIds(connection: IDBConnection, teamId: string): Promise<number[]> {
  const response = await connection.sql<{ system_user_id: number }>(SQL`
    SELECT system_user_id
    FROM team_member
    WHERE team_id = ${teamId}
      AND record_end_date IS NULL
    ORDER BY system_user_id;
  `);

  return response.rows.map((row) => row.system_user_id);
}

/**
 * Read an active system user other than the connection's own.
 *
 * @param {IDBConnection} connection - The open connection to read on.
 * @return {Promise<number>} The system user id.
 */
async function getOtherSystemUserId(connection: IDBConnection): Promise<number> {
  const response = await connection.sql<{ system_user_id: number }>(SQL`
    SELECT system_user_id
    FROM "system_user"
    WHERE system_user_id <> ${connection.systemUserId()}
      AND record_end_date IS NULL
    ORDER BY system_user_id
    LIMIT 1;
  `);

  return response.rows[0].system_user_id;
}

/**
 * Create a root series, a subseries under it and a subseries under that, all of one contributor.
 *
 * @param {IDBConnection} connection - The open connection to write on.
 * @param {number} contributorId - The contributor that owns the three series.
 * @return {Promise<SeriesRecord[]>} The three series, the root first.
 */
async function createThreeLevels(connection: IDBConnection, contributorId: number): Promise<SeriesRecord[]> {
  const root = await createTestSeries(connection, { contributorId, name: 'Skeena Region Moose Habitat Monitoring' });
  const second = await createTestSeries(connection, { contributorId, parentSeriesId: root.series_id, name: '2025' });
  const third = await createTestSeries(connection, { contributorId, parentSeriesId: second.series_id, name: 'Spring' });

  return [root, second, third];
}

describe('Series (integration)', function () {
  this.timeout(30000);

  before(() => initDBPool(defaultPoolConfig));

  describe('in one transaction', () => {
    let connection: IDBConnection;
    let service: SeriesService;
    let contributorId: number;

    beforeEach(async () => {
      connection = getAPIUserDBConnection();
      await connection.open();
      service = new SeriesService(connection);
      contributorId = await createTestContributor(connection);
    });

    afterEach(async () => {
      await connection.rollback();
      await connection.release();
    });

    describe('migration', () => {
      it('creates the series table with its twelve columns', async () => {
        const columns = await connection.sql(SQL`
          SELECT column_name::text, data_type::text, character_maximum_length::integer, is_nullable::text
          FROM information_schema.columns
          WHERE table_schema = 'biohub'
            AND table_name = 'series'
          ORDER BY ordinal_position;
        `);

        expect(columns.rows).to.eql([
          { column_name: 'series_id', data_type: 'integer', character_maximum_length: null, is_nullable: 'NO' },
          { column_name: 'parent_series_id', data_type: 'integer', character_maximum_length: null, is_nullable: 'YES' },
          { column_name: 'contributor_id', data_type: 'integer', character_maximum_length: null, is_nullable: 'NO' },
          { column_name: 'team_id', data_type: 'uuid', character_maximum_length: null, is_nullable: 'NO' },
          { column_name: 'name', data_type: 'character varying', character_maximum_length: 200, is_nullable: 'NO' },
          {
            column_name: 'description',
            data_type: 'character varying',
            character_maximum_length: 3000,
            is_nullable: 'YES'
          },
          {
            column_name: 'record_end_date',
            data_type: 'timestamp with time zone',
            character_maximum_length: null,
            is_nullable: 'YES'
          },
          {
            column_name: 'create_date',
            data_type: 'timestamp with time zone',
            character_maximum_length: null,
            is_nullable: 'NO'
          },
          { column_name: 'create_user', data_type: 'integer', character_maximum_length: null, is_nullable: 'NO' },
          {
            column_name: 'update_date',
            data_type: 'timestamp with time zone',
            character_maximum_length: null,
            is_nullable: 'YES'
          },
          { column_name: 'update_user', data_type: 'integer', character_maximum_length: null, is_nullable: 'YES' },
          { column_name: 'revision_count', data_type: 'integer', character_maximum_length: null, is_nullable: 'NO' }
        ]);
      });

      it('keys the series table and ties a subseries to the contributor of its parent', async () => {
        const constraints = await connection.sql(SQL`
          SELECT conname::text AS name, pg_get_constraintdef(oid) AS definition
          FROM pg_constraint
          WHERE conrelid = 'biohub.series'::regclass
          ORDER BY conname;
        `);

        expect(constraints.rows).to.eql([
          { name: 'series_ck1', definition: 'CHECK ((parent_series_id <> series_id))' },
          {
            name: 'series_fk1',
            definition: 'FOREIGN KEY (contributor_id, parent_series_id) REFERENCES series(contributor_id, series_id)'
          },
          { name: 'series_fk2', definition: 'FOREIGN KEY (contributor_id) REFERENCES contributor(contributor_id)' },
          { name: 'series_fk3', definition: 'FOREIGN KEY (team_id) REFERENCES team(team_id)' },
          { name: 'series_pk', definition: 'PRIMARY KEY (series_id)' },
          { name: 'series_uk1', definition: 'UNIQUE (contributor_id, series_id)' }
        ]);
      });

      it('indexes the parent and the team, and makes active names unique per level ignoring case', async () => {
        const indexes = await connection.sql(SQL`
          SELECT indexname::text AS name, indexdef AS definition
          FROM pg_indexes
          WHERE schemaname = 'biohub'
            AND tablename = 'series'
          ORDER BY indexname;
        `);

        expect(indexes.rows).to.eql([
          {
            name: 'series_idx1',
            definition: 'CREATE INDEX series_idx1 ON biohub.series USING btree (parent_series_id)'
          },
          { name: 'series_idx2', definition: 'CREATE INDEX series_idx2 ON biohub.series USING btree (team_id)' },
          {
            name: 'series_nuk1',
            definition:
              'CREATE UNIQUE INDEX series_nuk1 ON biohub.series USING btree (contributor_id, lower((name)::text)) ' +
              'WHERE ((parent_series_id IS NULL) AND (record_end_date IS NULL))'
          },
          {
            name: 'series_nuk2',
            definition:
              'CREATE UNIQUE INDEX series_nuk2 ON biohub.series USING btree (parent_series_id, lower((name)::text)) ' +
              'WHERE ((parent_series_id IS NOT NULL) AND (record_end_date IS NULL))'
          },
          { name: 'series_pk', definition: 'CREATE UNIQUE INDEX series_pk ON biohub.series USING btree (series_id)' },
          {
            name: 'series_uk1',
            definition: 'CREATE UNIQUE INDEX series_uk1 ON biohub.series USING btree (contributor_id, series_id)'
          }
        ]);
      });

      it('attaches the audit and journal triggers to the series table', async () => {
        const triggers = await connection.sql(SQL`
          SELECT tgname::text AS name
          FROM pg_trigger
          WHERE tgrelid = 'biohub.series'::regclass
            AND NOT tgisinternal
          ORDER BY tgname;
        `);

        expect(triggers.rows).to.eql([{ name: 'audit_series' }, { name: 'journal_series' }]);
      });

      it('comments the series table and each of its columns', async () => {
        const [table, columns] = await Promise.all([
          connection.sql(SQL`
            SELECT obj_description('biohub.series'::regclass, 'pg_class') AS comment;
          `),
          connection.sql(SQL`
            SELECT attname::text AS name, col_description(attrelid, attnum) AS comment
            FROM pg_attribute
            WHERE attrelid = 'biohub.series'::regclass
              AND attnum > 0
              AND NOT attisdropped
            ORDER BY attnum;
          `)
        ]);

        expect(table.rows).to.eql([
          {
            comment:
              'A named group of submissions owned by one contributor. Series nest up to three levels deep through ' +
              'parent_series_id.'
          }
        ]);
        expect(columns.rows).to.eql([
          { name: 'series_id', comment: 'System generated surrogate primary key identifier.' },
          { name: 'parent_series_id', comment: 'The series this series is nested under. Null for a root series.' },
          {
            name: 'contributor_id',
            comment: 'The contributor that owns the series. A subseries has the same contributor as its parent.'
          },
          { name: 'team_id', comment: 'The team whose members can see the series in the Portal.' },
          {
            name: 'name',
            comment:
              'The name of the series. Unique, ignoring case, among the active series at the same level: the root ' +
              'series of a contributor, or the subseries of a parent.'
          },
          { name: 'description', comment: 'The description of the series.' },
          {
            name: 'record_end_date',
            comment: 'Record level end date. A series with an end date is no longer active.'
          },
          { name: 'create_date', comment: 'The datetime the record was created.' },
          { name: 'create_user', comment: 'The id of the user who created the record.' },
          { name: 'update_date', comment: 'The datetime the record was last updated.' },
          { name: 'update_user', comment: 'The id of the user who last updated the record.' },
          { name: 'revision_count', comment: 'Revision count used for concurrency control.' }
        ]);
      });

      it('adds an optional, indexed series_id to submission that points at a series of the same contributor', async () => {
        const [column, constraint, index] = await Promise.all([
          connection.sql(SQL`
            SELECT
              data_type::text,
              is_nullable::text,
              column_default::text,
              col_description('biohub.submission'::regclass, ordinal_position::integer) AS comment
            FROM information_schema.columns
            WHERE table_schema = 'biohub'
              AND table_name = 'submission'
              AND column_name = 'series_id';
          `),
          connection.sql(SQL`
            SELECT pg_get_constraintdef(oid) AS definition
            FROM pg_constraint
            WHERE conrelid = 'biohub.submission'::regclass
              AND conname = 'submission_fk3';
          `),
          connection.sql(SQL`
            SELECT indexdef AS definition
            FROM pg_indexes
            WHERE schemaname = 'biohub'
              AND tablename = 'submission'
              AND indexname = 'submission_idx3';
          `)
        ]);

        expect(column.rows).to.eql([
          {
            data_type: 'integer',
            is_nullable: 'YES',
            column_default: null,
            comment:
              'The series the submission is filed in. Null when the submission is in no series. The series belongs ' +
              'to the same contributor as the submission.'
          }
        ]);
        expect(constraint.rows).to.eql([
          { definition: 'FOREIGN KEY (contributor_id, series_id) REFERENCES series(contributor_id, series_id)' }
        ]);
        expect(index.rows).to.eql([
          { definition: 'CREATE INDEX submission_idx3 ON biohub.submission USING btree (series_id)' }
        ]);
      });

      it('leaves a submission that is created without a series in no series', async () => {
        const submissionId = await createTestSubmission(connection);

        const submission = await connection.sql(SQL`
          SELECT series_id
          FROM submission
          WHERE submission_id = ${submissionId};
        `);

        expect(submission.rows).to.eql([{ series_id: null }]);
      });

      it('fills the audit columns of a series and journals each change to it', async () => {
        const created = await createTestSeries(connection, { contributorId, name: 'Moose' });

        await connection.sql(SQL`
          UPDATE series
          SET description = 'Annual surveys'
          WHERE series_id = ${created.series_id};
        `);
        const [updated, journal] = await Promise.all([
          connection.sql(SQL`
            SELECT create_user, update_user, revision_count, (update_date IS NOT NULL) AS has_update_date
            FROM series
            WHERE series_id = ${created.series_id};
          `),
          connection.sql(SQL`
            SELECT operation::text, after_value->>'description' AS description
            FROM audit_log
            WHERE table_name = 'biohub.series'
              AND (after_value->>'series_id')::integer = ${created.series_id}
            ORDER BY audit_log_id;
          `)
        ]);

        expect(created.create_user).to.equal(connection.systemUserId());
        expect(created.create_date).to.be.a('string');
        expect(created.update_date).to.be.null;
        expect(created.update_user).to.be.null;
        expect(created.revision_count).to.equal(0);
        expect(updated.rows).to.eql([
          {
            create_user: connection.systemUserId(),
            update_user: connection.systemUserId(),
            revision_count: 1,
            has_update_date: true
          }
        ]);
        expect(journal.rows).to.eql([
          { operation: 'INSERT', description: null },
          { operation: 'UPDATE', description: 'Annual surveys' }
        ]);
      });
    });

    describe('SeriesService.insertSeries', () => {
      it('creates a root series and a team of its members', async () => {
        const systemUserId = connection.systemUserId();
        const otherSystemUserId = await getOtherSystemUserId(connection);

        const record = await service.insertSeries(
          {
            contributor_id: contributorId,
            parent_series_id: null,
            name: '  Skeena Region Moose Habitat Monitoring  ',
            description: '   '
          },
          [systemUserId, otherSystemUserId, systemUserId]
        );

        const team = await connection.sql(SQL`
          SELECT
            t.name,
            t.description,
            (SELECT count(*)::integer FROM team_policy tp WHERE tp.team_id = t.team_id) AS policy_count
          FROM team t
          WHERE t.team_id = ${record.team_id};
        `);

        expect(record.parent_series_id).to.be.null;
        expect(record.contributor_id).to.equal(contributorId);
        expect(record.name).to.equal('Skeena Region Moose Habitat Monitoring');
        expect(record.description).to.be.null;
        expect(record.record_end_date).to.be.null;
        expect(team.rows).to.have.lengthOf(1);
        expect(team.rows[0].name).to.match(
          /^Series Team [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
        );
        expect(team.rows[0].description).to.equal('Auto-generated team whose members can see a series in the Portal.');
        expect(team.rows[0].policy_count).to.equal(0);
        expect(await getTeamMemberIds(connection, record.team_id)).to.eql(
          [systemUserId, otherSystemUserId].sort((a, b) => a - b)
        );
      });

      it('creates a subseries under a root series, with a team of its own', async () => {
        const otherSystemUserId = await getOtherSystemUserId(connection);
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });

        const subseries = await service.insertSeries(
          { contributor_id: contributorId, parent_series_id: root.series_id, name: '2025', description: 'Second year' },
          [otherSystemUserId]
        );

        expect(subseries.parent_series_id).to.equal(root.series_id);
        expect(subseries.contributor_id).to.equal(contributorId);
        expect(subseries.name).to.equal('2025');
        expect(subseries.description).to.equal('Second year');
        expect(await getTeamMemberIds(connection, subseries.team_id)).to.eql([otherSystemUserId]);
        expect(await getTeamMemberIds(connection, root.team_id)).to.eql([connection.systemUserId()]);
      });

      it('creates a series at the third level and rejects a fourth', async () => {
        const [root, second, third] = await createThreeLevels(connection, contributorId);

        const error = await captureRejection(
          service.insertSeries(
            { contributor_id: contributorId, parent_series_id: third.series_id, name: 'Week 1', description: null },
            [connection.systemUserId()]
          )
        );
        const [levels, subseriesOfThird] = await Promise.all([
          Promise.all([
            service.getSeries(root.series_id),
            service.getSeries(second.series_id),
            service.getSeries(third.series_id)
          ]),
          connection.sql(SQL`
            SELECT count(*)::integer AS count
            FROM series
            WHERE parent_series_id = ${third.series_id};
          `)
        ]);

        expect(third.parent_series_id).to.equal(second.series_id);
        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal(
          `A series can be nested at most ${MAX_SERIES_DEPTH} levels deep`
        );
        expect(levels.map((series) => series.depth)).to.eql([1, 2, 3]);
        expect(levels.map((series) => series.can_have_subseries)).to.eql([true, true, false]);
        expect(subseriesOfThird.rows).to.eql([{ count: 0 }]);
      });

      it("rejects a subseries under another contributor's series with a conflict", async () => {
        const otherContributorId = await createTestContributor(connection);
        const otherRoot = await createTestSeries(connection, { contributorId: otherContributorId, name: 'Moose' });

        const error = await captureRejection(
          service.insertSeries(
            { contributor_id: contributorId, parent_series_id: otherRoot.series_id, name: '2025', description: null },
            [connection.systemUserId()]
          )
        );

        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal('Parent series belongs to another contributor');
      });

      it('rejects a subseries under a series that has ended', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });
        await endTestSeries(connection, root.series_id);

        const error = await captureRejection(
          service.insertSeries(
            { contributor_id: contributorId, parent_series_id: root.series_id, name: '2025', description: null },
            [connection.systemUserId()]
          )
        );

        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal('Parent series not found');
      });

      it('rejects a subseries under a series that does not exist', async () => {
        const error = await captureRejection(
          service.insertSeries(
            { contributor_id: contributorId, parent_series_id: -1, name: '2025', description: null },
            [connection.systemUserId()]
          )
        );

        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal('Parent series not found');
      });

      it('rejects a root series whose name another root of the contributor has, ignoring case', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });

        const error = await captureRejection(createTestSeries(connection, { contributorId, name: ' MOOSE ' }));
        const roots = await connection.sql(SQL`
          SELECT series_id
          FROM series
          WHERE contributor_id = ${contributorId};
        `);

        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal('A series with this name already exists');
        expect(roots.rows).to.eql([{ series_id: root.series_id }]);
      });

      it('rejects a subseries whose name another subseries of the parent has, ignoring case', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });
        const subseries = await createTestSeries(connection, {
          contributorId,
          parentSeriesId: root.series_id,
          name: 'Spring'
        });

        const error = await captureRejection(
          createTestSeries(connection, { contributorId, parentSeriesId: root.series_id, name: 'spring' })
        );
        const subseriesOfRoot = await connection.sql(SQL`
          SELECT series_id
          FROM series
          WHERE parent_series_id = ${root.series_id};
        `);

        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal('A series with this name already exists');
        expect(subseriesOfRoot.rows).to.eql([{ series_id: subseries.series_id }]);
      });

      it('gives two contributors a root series of the same name', async () => {
        const otherContributorId = await createTestContributor(connection);
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });

        const otherRoot = await createTestSeries(connection, { contributorId: otherContributorId, name: 'Moose' });

        expect(otherRoot.name).to.equal(root.name);
        expect(otherRoot.contributor_id).to.equal(otherContributorId);
        expect(otherRoot.parent_series_id).to.be.null;
      });

      it('gives a subseries the name of its parent, and of a subseries of another parent', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });
        const otherRoot = await createTestSeries(connection, { contributorId, name: 'Elk' });
        await createTestSeries(connection, { contributorId, parentSeriesId: otherRoot.series_id, name: '2025' });

        const namedAsParent = await createTestSeries(connection, {
          contributorId,
          parentSeriesId: root.series_id,
          name: 'Moose'
        });
        const namedAsCousin = await createTestSeries(connection, {
          contributorId,
          parentSeriesId: root.series_id,
          name: '2025'
        });

        expect(namedAsParent.parent_series_id).to.equal(root.series_id);
        expect(namedAsParent.name).to.equal('Moose');
        expect(namedAsCousin.parent_series_id).to.equal(root.series_id);
        expect(namedAsCousin.name).to.equal('2025');
      });

      it('gives a new series the name of a series that has ended', async () => {
        const ended = await createTestSeries(connection, { contributorId, name: 'Moose' });
        await endTestSeries(connection, ended.series_id);

        const replacement = await createTestSeries(connection, { contributorId, name: 'moose' });
        const named = await connection.sql(SQL`
          SELECT series_id, (record_end_date IS NULL) AS is_active
          FROM series
          WHERE contributor_id = ${contributorId}
          ORDER BY series_id;
        `);

        expect(named.rows).to.eql([
          { series_id: ended.series_id, is_active: false },
          { series_id: replacement.series_id, is_active: true }
        ]);
      });
    });

    describe('SeriesRepository.insertSeries', () => {
      it('writes nothing and returns no row when an active series at the level has the name', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });
        const subseries = await createTestSeries(connection, {
          contributorId,
          parentSeriesId: root.series_id,
          name: 'Spring'
        });
        const teamId = await createTeam(connection, `Series test team ${randomUUID()}`);
        const repository = new SeriesRepository(connection);

        const secondRoot = await repository.insertSeries({
          contributor_id: contributorId,
          parent_series_id: null,
          name: 'MOOSE',
          description: null,
          team_id: teamId
        });
        const secondSubseries = await repository.insertSeries({
          contributor_id: contributorId,
          parent_series_id: root.series_id,
          name: 'spring',
          description: null,
          team_id: teamId
        });
        const written = await connection.sql(SQL`
          SELECT series_id
          FROM series
          WHERE contributor_id = ${contributorId}
          ORDER BY series_id;
        `);

        expect(secondRoot).to.be.undefined;
        expect(secondSubseries).to.be.undefined;
        expect(written.rows).to.eql([{ series_id: root.series_id }, { series_id: subseries.series_id }]);
      });

      it('returns the inserted row with every column of the series', async () => {
        const teamId = await createTeam(connection, `Series test team ${randomUUID()}`);

        const record = await new SeriesRepository(connection).insertSeries({
          contributor_id: contributorId,
          parent_series_id: null,
          name: 'Moose',
          description: 'Annual surveys',
          team_id: teamId
        });

        expect(Object.keys(record ?? {})).to.eql([
          'series_id',
          'parent_series_id',
          'contributor_id',
          'team_id',
          'name',
          'description',
          'record_end_date',
          'create_date',
          'create_user',
          'update_date',
          'update_user',
          'revision_count'
        ]);
        expect(record?.contributor_id).to.equal(contributorId);
        expect(record?.team_id).to.equal(teamId);
        expect(record?.name).to.equal('Moose');
        expect(record?.description).to.equal('Annual surveys');
      });
    });

    describe('SeriesService.getSeries', () => {
      it('returns a third-level series with its path from the root down', async () => {
        const [root, second, third] = await createThreeLevels(connection, contributorId);
        const contributor = await connection.sql<{ client_id: string }>(SQL`
          SELECT client_id
          FROM contributor
          WHERE contributor_id = ${contributorId};
        `);

        const result = await service.getSeries(third.series_id);

        expect(result).to.eql({
          series_id: third.series_id,
          parent_series_id: second.series_id,
          contributor_id: contributorId,
          name: 'Spring',
          description: null,
          contributor_name: contributor.rows[0].client_id,
          depth: 3,
          can_have_subseries: false,
          path: [
            { series_id: root.series_id, name: 'Skeena Region Moose Habitat Monitoring' },
            { series_id: second.series_id, name: '2025' },
            { series_id: third.series_id, name: 'Spring' }
          ]
        });
      });

      it('returns a root series with a path of itself', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });

        const result = await service.getSeries(root.series_id);

        expect(result.depth).to.equal(1);
        expect(result.can_have_subseries).to.be.true;
        expect(result.path).to.eql([{ series_id: root.series_id, name: 'Moose' }]);
      });

      it('keeps an ended ancestor in the path of an active series', async () => {
        const [root, second, third] = await createThreeLevels(connection, contributorId);
        await endTestSeries(connection, second.series_id);

        const result = await service.getSeries(third.series_id);

        expect(result.depth).to.equal(3);
        expect(result.path).to.eql([
          { series_id: root.series_id, name: 'Skeena Region Moose Habitat Monitoring' },
          { series_id: second.series_id, name: '2025' },
          { series_id: third.series_id, name: 'Spring' }
        ]);
      });

      it('answers not found for a series that has ended, and finds nothing for it', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });
        await endTestSeries(connection, root.series_id);

        const [error, found] = await Promise.all([
          captureRejection(service.getSeries(root.series_id)),
          service.findSeries(root.series_id)
        ]);

        expect(error).to.be.instanceOf(ApiNotFoundError);
        expect((error as ApiNotFoundError).message).to.equal('Series not found');
        expect(found).to.be.undefined;
      });
    });

    describe('buildSeriesPathSubquery', () => {
      it('returns each path when the calling query names its own rows anchor, parent and child', async () => {
        const [root, second, third] = await createThreeLevels(connection, contributorId);

        const statement = SQL`
          SELECT
            anchor_path.path AS anchor_path,
            parent_path.path AS parent_path,
            child_path.path AS child_path
          FROM series anchor
          JOIN series parent
            ON parent.series_id = anchor.parent_series_id
          JOIN series child
            ON child.parent_series_id = anchor.series_id
          JOIN LATERAL `
          .append(buildSeriesPathSubquery('anchor.series_id'))
          .append(' anchor_path ON true JOIN LATERAL ')
          .append(buildSeriesPathSubquery('parent.series_id'))
          .append(' parent_path ON true JOIN LATERAL ')
          .append(buildSeriesPathSubquery('child.series_id')).append(SQL` child_path ON true
          WHERE anchor.series_id = ${second.series_id};
        `);
        const response = await connection.sql(statement);

        const rootItem = { series_id: root.series_id, name: 'Skeena Region Moose Habitat Monitoring' };
        const secondItem = { series_id: second.series_id, name: '2025' };
        const thirdItem = { series_id: third.series_id, name: 'Spring' };
        expect(response.rows).to.eql([
          {
            anchor_path: [rootItem, secondItem],
            parent_path: [rootItem],
            child_path: [rootItem, secondItem, thirdItem]
          }
        ]);
      });

      it('returns one row with no path and a depth of zero for a null or unknown series id', async () => {
        const statement = SQL`
          SELECT sp.path, sp.depth
          FROM (VALUES (NULL::integer), (-1)) AS filed (series_id)
          JOIN LATERAL `
          .append(buildSeriesPathSubquery('filed.series_id'))
          .append(' sp ON true;');
        const response = await connection.sql(statement);

        expect(response.rows).to.eql([
          { path: null, depth: 0 },
          { path: null, depth: 0 }
        ]);
      });

      it('stops at the depth limit when parent links form a cycle', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });
        const subseries = await createTestSeries(connection, {
          contributorId,
          parentSeriesId: root.series_id,
          name: '2025'
        });
        await connection.sql(SQL`
          UPDATE series
          SET parent_series_id = ${subseries.series_id}
          WHERE series_id = ${root.series_id};
        `);

        const result = await service.getSeries(subseries.series_id);

        expect(result.depth).to.equal(MAX_SERIES_DEPTH);
        expect(result.can_have_subseries).to.be.false;
        expect(result.path).to.eql([
          { series_id: subseries.series_id, name: '2025' },
          { series_id: root.series_id, name: 'Moose' },
          { series_id: subseries.series_id, name: '2025' }
        ]);
      });
    });

    describe('the constraints on series and filed submissions', () => {
      it('refuse a change of contributor on a series that has a subseries, and on the subseries', async () => {
        const otherContributorId = await createTestContributor(connection);
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });
        const subseries = await createTestSeries(connection, {
          contributorId,
          parentSeriesId: root.series_id,
          name: '2025'
        });

        const movedRoot = await captureDatabaseRefusal(
          connection,
          SQL`UPDATE series SET contributor_id = ${otherContributorId} WHERE series_id = ${root.series_id};`
        );
        const movedSubseries = await captureDatabaseRefusal(
          connection,
          SQL`UPDATE series SET contributor_id = ${otherContributorId} WHERE series_id = ${subseries.series_id};`
        );
        const contributors = await connection.sql(SQL`
          SELECT contributor_id
          FROM series
          WHERE series_id IN (${root.series_id}, ${subseries.series_id})
          ORDER BY series_id;
        `);

        expect(movedRoot).to.equal(
          'update or delete on table "series" violates foreign key constraint "series_fk1" on table "series"'
        );
        expect(movedSubseries).to.equal(
          'insert or update on table "series" violates foreign key constraint "series_fk1"'
        );
        expect(contributors.rows).to.eql([{ contributor_id: contributorId }, { contributor_id: contributorId }]);
      });

      it('refuse a filed submission a contributor other than that of its series', async () => {
        const submissionId = await createTestSubmission(connection);
        const submissionContributorId = await getTestSubmissionContributorId(connection, submissionId);
        const series = await createTestSeries(connection, { contributorId: submissionContributorId });
        const otherSeries = await createTestSeries(connection, { contributorId });
        await assignTestSubmissionToSeries(connection, submissionId, series.series_id);

        const movedSubmission = await captureDatabaseRefusal(
          connection,
          SQL`UPDATE submission SET contributor_id = ${contributorId} WHERE submission_id = ${submissionId};`
        );
        const filedElsewhere = await captureDatabaseRefusal(
          connection,
          SQL`UPDATE submission SET series_id = ${otherSeries.series_id} WHERE submission_id = ${submissionId};`
        );
        const submission = await connection.sql(SQL`
          SELECT contributor_id, series_id
          FROM submission
          WHERE submission_id = ${submissionId};
        `);

        expect(movedSubmission).to.equal(
          'insert or update on table "submission" violates foreign key constraint "submission_fk3"'
        );
        expect(filedElsewhere).to.equal(
          'insert or update on table "submission" violates foreign key constraint "submission_fk3"'
        );
        expect(submission.rows).to.eql([{ contributor_id: submissionContributorId, series_id: series.series_id }]);
      });

      it('refuse a series that is its own parent', async () => {
        const root = await createTestSeries(connection, { contributorId, name: 'Moose' });

        const ownParent = await captureDatabaseRefusal(
          connection,
          SQL`UPDATE series SET parent_series_id = series_id WHERE series_id = ${root.series_id};`
        );

        expect(ownParent).to.equal('new row for relation "series" violates check constraint "series_ck1"');
      });
    });
  });

  // Two transactions only meet at the unique indexes once one of them has written, so the fixtures are committed and
  // removed explicitly.
  describe('two transactions creating the same name', () => {
    let contributorId: number;
    let firstTeamId: string;
    let secondTeamId: string;
    let firstConnection: IDBConnection;
    let secondConnection: IDBConnection;

    beforeEach(async () => {
      const fixtureConnection = getAPIUserDBConnection();

      try {
        await fixtureConnection.open();
        contributorId = await createTestContributor(fixtureConnection);
        firstTeamId = await createTeam(fixtureConnection, `Series race team ${randomUUID()}`);
        secondTeamId = await createTeam(fixtureConnection, `Series race team ${randomUUID()}`);
        await fixtureConnection.commit();
      } finally {
        await fixtureConnection.release();
      }

      firstConnection = getAPIUserDBConnection();
      secondConnection = getAPIUserDBConnection();
      await Promise.all([firstConnection.open(), secondConnection.open()]);
    });

    afterEach(async () => {
      // The first transaction goes first: while it is open, a statement of the second may still be waiting on it.
      await firstConnection.rollback();
      await firstConnection.release();
      await secondConnection.rollback();
      await secondConnection.release();

      const cleanupConnection = getAPIUserDBConnection();

      try {
        await cleanupConnection.open();
        await cleanupConnection.sql(SQL`DELETE FROM series WHERE contributor_id = ${contributorId};`);
        await cleanupConnection.sql(SQL`DELETE FROM team WHERE team_id IN (${firstTeamId}, ${secondTeamId});`);
        await cleanupConnection.sql(SQL`DELETE FROM contributor WHERE contributor_id = ${contributorId};`);
        await cleanupConnection.commit();
      } finally {
        await cleanupConnection.release();
      }
    });

    it('writes the name once, and leaves the transaction that lost usable', async () => {
      // If the wait below never ends, fail the statement instead of the whole run.
      await secondConnection.sql(SQL`SET LOCAL lock_timeout = '10s';`);

      const first = await new SeriesRepository(firstConnection).insertSeries({
        contributor_id: contributorId,
        parent_series_id: null,
        name: 'Moose',
        description: null,
        team_id: firstTeamId
      });

      let hasSettled = false;
      const second = new SeriesRepository(secondConnection)
        .insertSeries({
          contributor_id: contributorId,
          parent_series_id: null,
          name: 'moose',
          description: null,
          team_id: secondTeamId
        })
        .then(
          (record) => ({ record }),
          (error: unknown) => ({ error })
        )
        .finally(() => {
          hasSettled = true;
        });

      await delay(500);
      const wasWaitingBeforeCommit = !hasSettled;
      await firstConnection.commit();
      const outcome = await second;

      expect(wasWaitingBeforeCommit).to.be.true;
      expect(outcome).to.eql({ record: undefined });

      // A transaction whose statement raised an error would refuse both of these reads.
      const [usable, named] = await Promise.all([
        secondConnection.sql(SQL`SELECT 1 AS usable;`),
        secondConnection.sql(SQL`
          SELECT series_id, name
          FROM series
          WHERE contributor_id = ${contributorId};
        `)
      ]);

      expect(usable.rows).to.eql([{ usable: 1 }]);
      expect(named.rows).to.eql([{ series_id: first?.series_id, name: 'Moose' }]);
    });
  });
});
