import chai, { expect } from 'chai';
import { describe } from 'mocha';
import { QueryResult } from 'pg';
import Sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { getMockDBConnection } from '../__mocks__/db';
import {
  SearchSummaryFeature,
  SearchSummarySubmission,
  SearchSummaryTaxon,
  SearchTaxonResult,
  WithCount
} from '../models/search';
import { SearchRepository } from './search-repository';

chai.use(sinonChai);

describe('SearchRepository', () => {
  afterEach(() => {
    Sinon.restore();
  });

  describe('findTaxon', () => {
    it('returns paginated local taxon results', async () => {
      const mockTaxonData: SearchTaxonResult[] = [
        {
          taxon_id: 100,
          itis_tsn: 180702,
          itis_scientific_name: 'Ovis dalli',
          common_name: "Dall's sheep",
          rank: 'Species',
          relevancy_score: 1
        }
      ];
      const mockRows: WithCount<typeof SearchTaxonResult>[] = [{ data: mockTaxonData, total: 1 }];

      const mockQueryResponse = {
        rowCount: 1,
        rows: mockRows.map((r) => ({ result: r }))
      } as unknown as Promise<QueryResult<any>>;

      const knexStub = Sinon.stub().resolves(mockQueryResponse);
      const mockDBConnection = getMockDBConnection({ knex: knexStub });

      const repo = new SearchRepository(mockDBConnection);

      const result = await repo.findTaxon({ keyword: 'Ovis dalli' });

      expect(result).to.eql(mockRows[0]);
      expect(knexStub).to.have.been.calledOnce;
      const sql = knexStub.firstCall.args[0].toSQL().sql;
      expect(sql).to.include('"record_end_date" is null');
      expect(sql).to.include('1.0 as relevancy_score');
      expect(sql).to.not.include('case when');
    });
  });

  describe('findFeatureSummary', () => {
    it('returns feature summary rows', async () => {
      const mockRows: SearchSummaryFeature[] = [
        { feature_type_name: 'Habitat', total: 5 },
        { feature_type_name: 'Species', total: 3 }
      ];

      const mockQueryResponse = {
        rowCount: mockRows.length,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new SearchRepository(mockDBConnection);

      const result = await repo.findFeatureSummary({ keyword: 'test' }, null);

      expect(result).to.eql(mockRows);
    });

    it('returns empty array when no rows', async () => {
      const mockRows: SearchSummaryFeature[] = [];

      const mockQueryResponse = {
        rowCount: 0,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new SearchRepository(mockDBConnection);

      const result = await repo.findFeatureSummary({ keyword: 'none' }, null);

      expect(result).to.eql(mockRows);
    });

    it('counts only unsecured features for anonymous callers', async () => {
      const knexStub = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repo = new SearchRepository(getMockDBConnection({ knex: knexStub }));

      await repo.findFeatureSummary({ keyword: 'moose' }, null);

      const { sql } = knexStub.firstCall.args[0].toSQL();
      expect(sql).to.include('NOT (');
      // caller_grants is declared for every caller, but the anonymous filter never reads it.
      expect(sql.match(/caller_grants/g)).to.have.length(1);
      expect(sql).to.not.include('FROM caller_grants');
      // The anonymous filter reads coverage, declared once.
      expect(sql.match(/active_security_coverage AS MATERIALIZED \(/g)).to.have.length(1);
      expect(sql).to.include('(SELECT feature_ids FROM active_security_coverage), sf.submission_feature_id)');
      expect(sql).to.not.include('submission_feature_security');
    });

    it('counts features reachable through the caller team scopes for authenticated callers', async () => {
      const knexStub = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repo = new SearchRepository(getMockDBConnection({ knex: knexStub }));

      await repo.findFeatureSummary({ keyword: 'moose' }, 42);

      const { sql, bindings } = knexStub.firstCall.args[0].toSQL();
      expect(sql).to.include('WITH caller_grants AS MATERIALIZED (');
      expect(sql.match(/rb_or_agg\(caller_scope\.feature_ids\)/g)).to.have.length(1);
      // The caller's union and active coverage, and no other union in the statement.
      expect(sql.match(/rb_or_agg/g)).to.have.length(2);
      expect(sql).to.include('(SELECT feature_ids FROM caller_grants), sf.submission_feature_id)');
      expect(sql.match(/active_security_coverage AS MATERIALIZED \(/g)).to.have.length(1);
      expect(sql).to.include('(SELECT feature_ids FROM active_security_coverage), sf.submission_feature_id)');
      expect(sql).to.include('tm.system_user_id = ?');
      expect(bindings[0]).to.equal(42);
    });
  });

  describe('findSubmissionSummary', () => {
    it('returns submission summary count', async () => {
      const mockRows: SearchSummarySubmission[] = [{ total: 10 }];

      const mockQueryResponse = {
        rowCount: 1,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new SearchRepository(mockDBConnection);

      const result = await repo.findSubmissionSummary({ keyword: 'test' });

      expect(result).to.eql(mockRows[0]);
    });

    it('returns total 0 when no rows', async () => {
      const mockRows: SearchSummarySubmission[] = [];

      const mockQueryResponse = {
        rowCount: 0,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new SearchRepository(mockDBConnection);

      const result = await repo.findSubmissionSummary({ keyword: 'none' });

      expect(result).to.eql({ total: 0 });
    });
  });

  describe('findTaxonSummary', () => {
    it('returns taxon summary count', async () => {
      const mockRows: SearchSummaryTaxon[] = [{ total: 15 }];

      const mockQueryResponse = {
        rowCount: 1,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const knexStub = Sinon.stub().resolves(mockQueryResponse);
      const mockDBConnection = getMockDBConnection({ knex: knexStub });

      const repo = new SearchRepository(mockDBConnection);

      const result = await repo.findTaxonSummary({ keyword: 'test' });

      expect(result).to.eql(mockRows[0]);
      expect(knexStub).to.have.been.calledOnce;
      expect(knexStub.firstCall.args[0].toSQL().sql).to.include('"record_end_date" is null');
    });

    it('returns total 0 when no rows', async () => {
      const mockRows: SearchSummaryTaxon[] = [];

      const mockQueryResponse = {
        rowCount: 0,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new SearchRepository(mockDBConnection);

      const result = await repo.findTaxonSummary({ keyword: 'none' });

      expect(result).to.eql({ total: 0 });
    });
  });
});
