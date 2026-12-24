import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { MAX_SERIES_DEPTH } from '../constants/series';
import { SeriesRecord, SeriesWithPath } from '../models/series';
import { SeriesRepository } from './series-repository';
import { buildSeriesPathSubquery } from './sql-fragments';

chai.use(sinonChai);

const SERIES_RECORD_COLUMNS =
  'series_id, parent_series_id, contributor_id, team_id, name, description, record_end_date, create_date, ' +
  'create_user, update_date, update_user, revision_count';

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
});
