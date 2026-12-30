import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { MAX_ASSIGNABLE_SUBMISSION_RESULTS, MAX_SERIES_DEPTH, MAX_SERIES_SEARCH_RESULTS } from '../constants/series';
import { CountResult } from '../models/count';
import {
  AccessibleSeries,
  MatchedSeries,
  PublicSeries,
  SeriesRecord,
  SeriesWithAccessiblePath,
  SeriesWithCounts,
  SeriesWithPath,
  SubmissionFeatureSeriesPath,
  SubmissionWithSeriesPath,
  SubmissionWithUploadCount,
  Subseries
} from '../models/series';
import { SeriesRepository } from './series-repository';
import { buildSeriesIsPublicPredicate, buildSeriesPathSubquery } from './sql-fragments';

chai.use(sinonChai);

const SERIES_RECORD_COLUMNS =
  'series_id, parent_series_id, contributor_id, team_id, name, description, record_end_date, create_date, ' +
  'create_user, update_date, update_user, revision_count';

const SERIES_LIST_SELECT =
  'select "s"."series_id", "s"."name", "s"."description", "s"."contributor_id", "c"."client_id" as "contributor_name", ' +
  '(SELECT count(*)::integer FROM series child WHERE child.parent_series_id = s.series_id AND child.record_end_date IS NULL) AS subseries_count, ' +
  '(SELECT count(*)::integer FROM submission sub WHERE sub.series_id = s.series_id AND sub.record_end_date IS NULL) AS submission_count ' +
  'from "series" as "s" inner join "contributor" as "c" on "c"."contributor_id" = "s"."contributor_id"';

const SERIES_SUBMISSION_LIST_SELECT =
  'select "sub"."submission_id", "sub"."name", "sub"."submitted_timestamp", ' +
  '(SELECT count(*)::integer FROM submission_upload su WHERE su.submission_id = sub.submission_id AND su.record_end_date IS NULL) AS upload_count ' +
  'from "submission" as "sub" where "sub"."series_id" = ? and "sub"."record_end_date" is null';

const MEMBER_TEAM_CTE =
  'WITH member_team AS ( SELECT tm.team_id FROM team_member tm JOIN team t ON t.team_id = tm.team_id ' +
  'WHERE tm.system_user_id = $1 AND tm.record_end_date IS NULL AND t.record_end_date IS NULL )';

const mockRecord: SeriesRecord = {
  series_id: 10,
  parent_series_id: null,
  contributor_id: 1,
  team_id: '11111111-1111-1111-1111-111111111111',
  name: 'Moose',
  description: null,
  record_end_date: null,
  create_date: '2026-12-24T00:00:00.000Z',
  create_user: 5,
  update_date: null,
  update_user: null,
  revision_count: 0
};

const mockSeriesWithPath: SeriesWithPath = {
  series_id: 10,
  parent_series_id: null,
  contributor_id: 1,
  name: 'Moose',
  description: null,
  contributor_name: 'SIMS',
  depth: 1,
  can_have_subseries: true,
  path: [{ series_id: 10, name: 'Moose' }]
};

/**
 * Collapse every run of whitespace in a statement to one space, so its text can be compared exactly.
 *
 * @param {string} sql - The statement text.
 * @return {string} The text on one line.
 */
function toSingleLine(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

const ACCESSIBLE_SERIES_SOURCE =
  'FROM series s JOIN contributor c ON c.contributor_id = s.contributor_id ' +
  `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('s.series_id'))} sp ON true ` +
  'WHERE s.record_end_date IS NULL AND s.team_id IN (SELECT team_id FROM member_team)';

const ACCESSIBLE_SERIES_LIST_SELECT =
  `${MEMBER_TEAM_CTE} SELECT s.series_id, s.name, s.create_date, c.client_id AS contributor_name, sp.path ` +
  ACCESSIBLE_SERIES_SOURCE;

describe('SeriesRepository', () => {
  afterEach(() => sinon.restore());

  describe('insertSeries', () => {
    it('inserts the series with one statement that writes nothing when the name is taken', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([mockRecord]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.insertSeries({
        contributor_id: 1,
        parent_series_id: null,
        name: 'Moose',
        description: null,
        team_id: mockRecord.team_id
      });

      expect(result).to.equal(mockRecord);
      expect(sqlStub).to.have.been.calledOnce;
      expect(toSingleLine(sqlStub.firstCall.args[0].text)).to.equal(
        'INSERT INTO series ( contributor_id, parent_series_id, name, description, team_id ) ' +
          'VALUES ( $1, $2, $3, $4, $5 ) ON CONFLICT DO NOTHING ' +
          `RETURNING ${SERIES_RECORD_COLUMNS} ;`
      );
      expect(sqlStub.firstCall.args[0].values).to.eql([1, null, 'Moose', null, mockRecord.team_id]);
      expect(sqlStub.firstCall.args[1]).to.equal(SeriesRecord);
    });

    it('resolves undefined when the statement returns no row', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.insertSeries({
        contributor_id: 1,
        parent_series_id: 10,
        name: '2025',
        description: 'Second year',
        team_id: mockRecord.team_id
      });

      expect(result).to.be.undefined;
      expect(sqlStub.firstCall.args[0].values).to.eql([1, 10, '2025', 'Second year', mockRecord.team_id]);
    });
  });

  describe('findSeriesWithPath', () => {
    it('reads an active series with its contributor, depth and path', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([mockSeriesWithPath]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSeriesWithPath(10);

      expect(result).to.equal(mockSeriesWithPath);
      expect(toSingleLine(sqlStub.firstCall.args[0].text)).to.equal(
        'SELECT s.series_id, s.parent_series_id, s.contributor_id, s.name, s.description, ' +
          'c.client_id AS contributor_name, sp.depth, (sp.depth < $1) AS can_have_subseries, sp.path ' +
          'FROM series s JOIN contributor c ON c.contributor_id = s.contributor_id ' +
          `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('s.series_id'))} sp ON true ` +
          'WHERE s.series_id = $2 AND s.record_end_date IS NULL;'
      );
      expect(sqlStub.firstCall.args[0].values).to.eql([MAX_SERIES_DEPTH, 10]);
      expect(sqlStub.firstCall.args[1]).to.equal(SeriesWithPath);
    });

    it('resolves undefined when no active series has the id', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSeriesWithPath(10);

      expect(result).to.be.undefined;
    });
  });

  describe('findSeriesByName', () => {
    it('reads the active series with the name at the level, ignoring case', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([mockRecord]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSeriesByName(1, null, 'Moose');

      expect(result).to.equal(mockRecord);
      expect(toSingleLine(sqlStub.firstCall.args[0].text)).to.equal(
        `SELECT ${SERIES_RECORD_COLUMNS} FROM series WHERE contributor_id = $1 ` +
          'AND parent_series_id IS NOT DISTINCT FROM $2 AND lower(name) = lower($3) AND record_end_date IS NULL;'
      );
      expect(sqlStub.firstCall.args[0].values).to.eql([1, null, 'Moose']);
      expect(sqlStub.firstCall.args[1]).to.equal(SeriesRecord);
    });

    it('resolves undefined when the name is free at the level', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSeriesByName(1, 10, '2025');

      expect(result).to.be.undefined;
      expect(sqlStub.firstCall.args[0].values).to.eql([1, 10, '2025']);
    });
  });

  describe('getSeriesList', () => {
    it('lists the active root series by name with their direct counts', async () => {
      const rows: SeriesWithCounts[] = [
        {
          series_id: 10,
          name: 'Moose',
          description: null,
          contributor_id: 1,
          contributor_name: 'SIMS',
          subseries_count: 2,
          submission_count: 3
        }
      ];
      const execute = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ knex: execute }));

      const result = await repository.getSeriesList({ parentSeriesId: null }, { page: 1, limit: 25 });

      expect(result).to.equal(rows);
      const query = execute.firstCall.args[0].toSQL();
      expect(query.sql).to.equal(
        `${SERIES_LIST_SELECT} where "s"."record_end_date" is null and "s"."parent_series_id" is null ` +
          'order by "name" asc, "s"."series_id" asc limit ?'
      );
      expect(query.bindings).to.deep.equal([25]);
      expect(execute.firstCall.args[1]).to.equal(SeriesWithCounts);
    });

    it('lists the active subseries of a series matching the keyword, sorted and paged as requested', async () => {
      const execute = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ knex: execute }));

      await repository.getSeriesList(
        { parentSeriesId: 7, keyword: 'moose' },
        { page: 3, limit: 10, sort: 'submission_count', order: 'desc' }
      );

      const query = execute.firstCall.args[0].toSQL();
      expect(query.sql).to.equal(
        `${SERIES_LIST_SELECT} where "s"."record_end_date" is null and "s"."parent_series_id" = ? ` +
          'and "s"."name" ilike ? order by "submission_count" desc, "s"."series_id" asc limit ? offset ?'
      );
      expect(query.bindings).to.deep.equal([7, '%moose%', 10, 20]);
    });
  });

  describe('getSeriesCount', () => {
    it('counts the active root series matching the keyword', async () => {
      const execute = sinon.stub().resolves(mockQueryResult([{ count: 21 }]));
      const repository = new SeriesRepository(getMockDBConnection({ knex: execute }));

      const result = await repository.getSeriesCount({ parentSeriesId: null, keyword: 'moose' });

      expect(result).to.equal(21);
      const query = execute.firstCall.args[0].toSQL();
      expect(query.sql).to.equal(
        'select count(*)::integer as count from "series" as "s" where "s"."record_end_date" is null ' +
          'and "s"."parent_series_id" is null and "s"."name" ilike ?'
      );
      expect(query.bindings).to.deep.equal(['%moose%']);
      expect(execute.firstCall.args[1]).to.equal(CountResult);
    });

    it('counts the active subseries of a series', async () => {
      const execute = sinon.stub().resolves(mockQueryResult([{ count: 2 }]));
      const repository = new SeriesRepository(getMockDBConnection({ knex: execute }));

      const result = await repository.getSeriesCount({ parentSeriesId: 7 });

      expect(result).to.equal(2);
      const query = execute.firstCall.args[0].toSQL();
      expect(query.sql).to.equal(
        'select count(*)::integer as count from "series" as "s" where "s"."record_end_date" is null ' +
          'and "s"."parent_series_id" = ?'
      );
      expect(query.bindings).to.deep.equal([7]);
    });
  });

  describe('getSeriesSubmissionList', () => {
    it('lists the active submissions of the series newest first with their active upload counts', async () => {
      const rows: SubmissionWithUploadCount[] = [
        {
          submission_id: 12,
          name: 'Moose survey',
          submitted_timestamp: '2026-10-01T00:00:00.000Z',
          upload_count: 2
        }
      ];
      const execute = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ knex: execute }));

      const result = await repository.getSeriesSubmissionList(7, { page: 1, limit: 25 });

      expect(result).to.equal(rows);
      const query = execute.firstCall.args[0].toSQL();
      expect(query.sql).to.equal(
        `${SERIES_SUBMISSION_LIST_SELECT} order by "submitted_timestamp" desc, "sub"."submission_id" desc limit ?`
      );
      expect(query.bindings).to.deep.equal([7, 25]);
      expect(execute.firstCall.args[1]).to.equal(SubmissionWithUploadCount);
    });

    it('sorts and pages as requested', async () => {
      const execute = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ knex: execute }));

      await repository.getSeriesSubmissionList(7, { page: 2, limit: 10, sort: 'upload_count', order: 'asc' });

      const query = execute.firstCall.args[0].toSQL();
      expect(query.sql).to.equal(
        `${SERIES_SUBMISSION_LIST_SELECT} order by "upload_count" asc, "sub"."submission_id" desc limit ? offset ?`
      );
      expect(query.bindings).to.deep.equal([7, 10, 10]);
    });
  });

  describe('getSeriesSubmissionCount', () => {
    it('counts the active submissions of the series', async () => {
      const execute = sinon.stub().resolves(mockQueryResult([{ count: 11 }]));
      const repository = new SeriesRepository(getMockDBConnection({ knex: execute }));

      const result = await repository.getSeriesSubmissionCount(7);

      expect(result).to.equal(11);
      const query = execute.firstCall.args[0].toSQL();
      expect(query.sql).to.equal(
        'select count(*)::integer as count from "submission" as "sub" where "sub"."series_id" = ? ' +
          'and "sub"."record_end_date" is null'
      );
      expect(query.bindings).to.deep.equal([7]);
      expect(execute.firstCall.args[1]).to.equal(CountResult);
    });
  });

  describe('getAssignableSubmissions', () => {
    it("searches the active submissions of the series' contributor that are not in the series", async () => {
      const rows: SubmissionWithSeriesPath[] = [
        { submission_id: 12, name: 'Moose survey', series_id: 10, series_path: [{ series_id: 10, name: 'Moose' }] }
      ];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getAssignableSubmissions(9, 'moose');

      expect(result).to.equal(rows);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        'SELECT sub.submission_id, sub.name, sub.series_id, sp.path AS series_path ' +
          'FROM series target ' +
          'JOIN submission sub ON sub.contributor_id = target.contributor_id ' +
          `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('sub.series_id'))} sp ON true ` +
          'WHERE target.series_id = $1 AND target.record_end_date IS NULL AND sub.record_end_date IS NULL ' +
          'AND sub.series_id IS DISTINCT FROM target.series_id ' +
          "AND (sub.submission_id::text || ' ' || sub.name) ILIKE '%' || $2 || '%' " +
          'ORDER BY (sub.submission_id::text = $3) DESC, lower(sub.name), sub.submission_id ' +
          'LIMIT $4;'
      );
      expect(statement.values).to.deep.equal([9, 'moose', 'moose', MAX_ASSIGNABLE_SUBMISSION_RESULTS]);
      expect(sqlStub.firstCall.args[1]).to.equal(SubmissionWithSeriesPath);
    });
  });

  describe('getMatchedSeries', () => {
    it('selects the active series of the contributor whose path contains the keyword, in path order, up to the limit', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      await repository.getMatchedSeries(7, 'moose');

      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        'SELECT s.series_id, s.name, sp.path FROM series s ' +
          `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('s.series_id'))} sp ON true ` +
          "WHERE s.contributor_id = $1 AND s.record_end_date IS NULL AND sp.path_text ILIKE '%' || $2 || '%' " +
          'ORDER BY sp.path_names, s.series_id LIMIT $3;'
      );
      expect(statement.values).to.deep.equal([7, 'moose', MAX_SERIES_SEARCH_RESULTS]);
    });

    it('validates rows as MatchedSeries and returns them', async () => {
      const rows: MatchedSeries[] = [
        {
          series_id: 2,
          name: '2025',
          path: [
            { series_id: 1, name: 'Moose' },
            { series_id: 2, name: '2025' }
          ]
        }
      ];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getMatchedSeries(7, 'moose');

      expect(result).to.equal(rows);
      expect(sqlStub.firstCall.args[1]).to.equal(MatchedSeries);
    });
  });

  describe('findSubmissionWithSeriesPath', () => {
    it('reads the active submission and its series path in one statement', async () => {
      const row: SubmissionWithSeriesPath = {
        submission_id: 7,
        name: 'Moose 2025',
        series_id: 3,
        series_path: [
          { series_id: 1, name: 'Moose Monitoring' },
          { series_id: 3, name: '2025' }
        ]
      };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSubmissionWithSeriesPath(7);

      expect(result).to.equal(row);
      expect(sqlStub).to.have.been.calledOnce;
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        'SELECT sub.submission_id, sub.name, sub.series_id, sp.path AS series_path FROM submission sub ' +
          `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('sub.series_id'))} sp ON true ` +
          'WHERE sub.submission_id = $1 AND sub.record_end_date IS NULL;'
      );
      expect(statement.values).to.deep.equal([7]);
      expect(sqlStub.firstCall.args[1]).to.equal(SubmissionWithSeriesPath);
    });

    it('resolves undefined when no active submission has the id', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSubmissionWithSeriesPath(7);

      expect(result).to.be.undefined;
    });
  });

  describe('getAccessibleSeriesList', () => {
    it('limits the list to series whose team the user is on, by path, and pages it', async () => {
      const rows: AccessibleSeries[] = [
        {
          series_id: 7,
          name: 'Moose',
          create_date: '2026-12-24T00:00:00.000Z',
          contributor_name: 'SIMS',
          path: [{ series_id: 7, name: 'Moose' }]
        }
      ];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getAccessibleSeriesList(5, {}, { page: 3, limit: 10 });

      expect(result).to.equal(rows);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        `${ACCESSIBLE_SERIES_LIST_SELECT} ORDER BY sp.path_names ASC, s.series_id LIMIT $2 OFFSET $3;`
      );
      expect(statement.values).to.deep.equal([5, 10, 20]);
      expect(sqlStub.firstCall.args[1]).to.equal(AccessibleSeries);
    });

    it('matches the keyword against the path text', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      await repository.getAccessibleSeriesList(5, { keyword: 'moose' }, { page: 1, limit: 10 });

      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        `${ACCESSIBLE_SERIES_LIST_SELECT} AND sp.path_text ILIKE '%' || $2 || '%' ` +
          'ORDER BY sp.path_names ASC, s.series_id LIMIT $3 OFFSET $4;'
      );
      expect(statement.values).to.deep.equal([5, 'moose', 10, 0]);
    });

    for (const { sort, order, orderBy } of [
      { sort: 'path', order: 'asc', orderBy: 'sp.path_names ASC' },
      { sort: 'path', order: 'desc', orderBy: 'sp.path_names DESC' },
      { sort: 'contributor_name', order: 'desc', orderBy: 'contributor_name DESC' },
      { sort: 'create_date', order: 'desc', orderBy: 's.create_date DESC' },
      { sort: 'name; DROP TABLE series', order: 'asc', orderBy: 'sp.path_names ASC' }
    ] as const) {
      it(`orders by ${orderBy} for the sort "${sort}" ${order}`, async () => {
        const sqlStub = sinon.stub().resolves(mockQueryResult([]));
        const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

        await repository.getAccessibleSeriesList(5, {}, { page: 1, limit: 10, sort, order });

        const statement = sqlStub.firstCall.args[0];
        expect(toSingleLine(statement.text)).to.equal(
          `${ACCESSIBLE_SERIES_LIST_SELECT} ORDER BY ${orderBy}, s.series_id LIMIT $2 OFFSET $3;`
        );
        expect(statement.values).to.deep.equal([5, 10, 0]);
      });
    }
  });

  describe('getAccessibleSeriesCount', () => {
    it('counts the series the list pages over', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ count: 4 }]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getAccessibleSeriesCount(5, { keyword: 'moose' });

      expect(result).to.equal(4);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        `${MEMBER_TEAM_CTE} SELECT count(*)::integer AS count ${ACCESSIBLE_SERIES_SOURCE} ` +
          "AND sp.path_text ILIKE '%' || $2 || '%';"
      );
      expect(statement.values).to.deep.equal([5, 'moose']);
      expect(sqlStub.firstCall.args[1]).to.equal(CountResult);
    });
  });

  describe('findSeriesWithAccessiblePath', () => {
    it("flags each path entry by the user's membership of that entry's own team", async () => {
      const row: SeriesWithAccessiblePath = {
        series_id: 7,
        contributor_id: 1,
        name: '2025',
        description: null,
        contributor_name: 'SIMS',
        depth: 2,
        can_have_subseries: true,
        path: [
          { series_id: 3, name: 'Moose', is_accessible: false },
          { series_id: 7, name: '2025', is_accessible: true }
        ]
      };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSeriesWithAccessiblePath(7, 5);

      expect(result).to.equal(row);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        `${MEMBER_TEAM_CTE} SELECT s.series_id, s.contributor_id, s.name, s.description, ` +
          'c.client_id AS contributor_name, sp.depth, (sp.depth < $2) AS can_have_subseries, ' +
          "( SELECT jsonb_agg( item.value || jsonb_build_object('is_accessible', EXISTS ( " +
          'SELECT 1 FROM series member_series ' +
          "WHERE member_series.series_id = (item.value->>'series_id')::integer " +
          'AND member_series.record_end_date IS NULL ' +
          'AND member_series.team_id IN (SELECT team_id FROM member_team) )) ORDER BY item.ordinality ) ' +
          'FROM jsonb_array_elements(sp.path) WITH ORDINALITY AS item(value, ordinality) ) AS path ' +
          'FROM series s JOIN contributor c ON c.contributor_id = s.contributor_id ' +
          `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('s.series_id'))} sp ON true ` +
          'WHERE s.series_id = $3 AND s.record_end_date IS NULL;'
      );
      expect(statement.values).to.deep.equal([5, MAX_SERIES_DEPTH, 7]);
      expect(sqlStub.firstCall.args[1]).to.equal(SeriesWithAccessiblePath);
    });

    it('resolves undefined when no active series has the id', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findSeriesWithAccessiblePath(7, 5);

      expect(result).to.be.undefined;
    });
  });

  describe('getAccessibleSubseries', () => {
    it('returns the direct subseries whose team the user is on, by name', async () => {
      const rows: Subseries[] = [{ series_id: 9, name: '2025', description: null }];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getAccessibleSubseries(7, 5);

      expect(result).to.equal(rows);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        `${MEMBER_TEAM_CTE} SELECT child.series_id, child.name, child.description FROM series child ` +
          'WHERE child.parent_series_id = $2 AND child.record_end_date IS NULL ' +
          'AND child.team_id IN (SELECT team_id FROM member_team) ORDER BY lower(child.name), child.series_id;'
      );
      expect(statement.values).to.deep.equal([5, 7]);
      expect(sqlStub.firstCall.args[1]).to.equal(Subseries);
    });
  });

  describe('getAccessibleSeriesSubmissions', () => {
    it('returns the submissions of the series whose team the user is on, newest first', async () => {
      const rows: SubmissionWithUploadCount[] = [
        { submission_id: 12, name: 'Moose survey', submitted_timestamp: '2026-10-01T00:00:00.000Z', upload_count: 2 }
      ];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getAccessibleSeriesSubmissions(7, 5);

      expect(result).to.equal(rows);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        `${MEMBER_TEAM_CTE} SELECT sub.submission_id, sub.name, sub.submitted_timestamp, ` +
          '(SELECT count(*)::integer FROM submission_upload su WHERE su.submission_id = sub.submission_id ' +
          'AND su.record_end_date IS NULL) AS upload_count FROM submission sub ' +
          'WHERE sub.series_id = $2 AND sub.record_end_date IS NULL ' +
          'AND sub.team_id IN (SELECT team_id FROM member_team) ' +
          'ORDER BY sub.submitted_timestamp DESC, sub.submission_id DESC;'
      );
      expect(statement.values).to.deep.equal([5, 7]);
      expect(sqlStub.firstCall.args[1]).to.equal(SubmissionWithUploadCount);
    });
  });

  describe('findPublicSeries', () => {
    it('reads the active public series with its path from the root down', async () => {
      const row: PublicSeries = {
        series_id: 7,
        name: '2025',
        description: null,
        path: [
          { series_id: 3, name: 'Moose' },
          { series_id: 7, name: '2025' }
        ]
      };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findPublicSeries(7);

      expect(result).to.equal(row);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        'SELECT s.series_id, s.name, s.description, sp.path FROM series s ' +
          `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('s.series_id'))} sp ON true ` +
          'WHERE s.series_id = $1 AND s.record_end_date IS NULL ' +
          `AND ${toSingleLine(buildSeriesIsPublicPredicate('s.series_id'))};`
      );
      expect(statement.values).to.deep.equal([7]);
      expect(sqlStub.firstCall.args[1]).to.equal(PublicSeries);
    });

    it('resolves undefined when no active public series has the id', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findPublicSeries(7);

      expect(result).to.be.undefined;
    });
  });

  describe('getPublicSubseries', () => {
    it('returns the active public direct subseries, by name', async () => {
      const rows: Subseries[] = [
        { series_id: 9, name: '2024', description: null },
        { series_id: 8, name: '2025', description: 'Annual surveys' }
      ];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getPublicSubseries(7);

      expect(result).to.equal(rows);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        'SELECT child.series_id, child.name, child.description FROM series child ' +
          'WHERE child.parent_series_id = $1 AND child.record_end_date IS NULL ' +
          `AND ${toSingleLine(buildSeriesIsPublicPredicate('child.series_id'))} ` +
          'ORDER BY lower(child.name), child.series_id;'
      );
      expect(statement.values).to.deep.equal([7]);
      expect(sqlStub.firstCall.args[1]).to.equal(Subseries);
    });
  });

  describe('findPublicSeriesPathBySubmissionFeatureId', () => {
    it("reads the path of the series the feature's submission is in, only when that series is public", async () => {
      const row: SubmissionFeatureSeriesPath = {
        series_path: [
          { series_id: 3, name: 'Moose' },
          { series_id: 7, name: '2025' }
        ]
      };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findPublicSeriesPathBySubmissionFeatureId(42);

      expect(result).to.equal(row);
      const statement = sqlStub.firstCall.args[0];
      expect(toSingleLine(statement.text)).to.equal(
        `SELECT CASE WHEN ${toSingleLine(buildSeriesIsPublicPredicate('s.series_id'))} ` +
          'THEN sp.path ELSE NULL END AS series_path FROM submission_feature sf ' +
          'JOIN submission s ON s.submission_id = sf.submission_id ' +
          `JOIN LATERAL ${toSingleLine(buildSeriesPathSubquery('s.series_id'))} sp ON true ` +
          'WHERE sf.submission_feature_id = $1;'
      );
      expect(statement.values).to.deep.equal([42]);
      expect(sqlStub.firstCall.args[1]).to.equal(SubmissionFeatureSeriesPath);
    });

    it('resolves undefined when no feature has the id', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const repository = new SeriesRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findPublicSeriesPathBySubmissionFeatureId(42);

      expect(result).to.be.undefined;
    });
  });
});
