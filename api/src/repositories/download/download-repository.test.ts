import chai, { expect } from 'chai';
import { describe } from 'mocha';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../../__mocks__/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../../errors/api-error';
import { DownloadStatusEnum } from '../../models/download-status';
import { BaseFeatureRow, DownloadRepository } from './download-repository';

chai.use(sinonChai);

describe('DownloadRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('createDownload', () => {
    it('binds policyId, format, and requestedBy and returns the inserted row', async () => {
      const sqlStub = sinon
        .stub()
        .resolves(mockQueryResult([{ download_id: 'aaaa0000-0000-0000-0000-000000000001' }], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.createDownload({
        policyId: 'pppp0000-0000-0000-0000-000000000001',
        format: 'parquet',
        requestedBy: 42
      });

      expect(result).to.deep.equal({ download_id: 'aaaa0000-0000-0000-0000-000000000001' });
      expect(sqlStub).to.have.been.calledOnce;

      const sqlValues = sqlStub.firstCall.args[0].values;
      expect(sqlValues).to.include('pppp0000-0000-0000-0000-000000000001');
      expect(sqlValues).to.include('parquet');
      expect(sqlValues).to.include(42);
    });

    it('throws ApiExecuteSQLError when rowCount is not 1', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);

      try {
        await repo.createDownload({
          policyId: 'pppp0000-0000-0000-0000-000000000001',
          format: 'parquet',
          requestedBy: 42
        });
        expect.fail('Expected ApiExecuteSQLError');
      } catch (err: any) {
        expect(err).to.be.instanceOf(ApiExecuteSQLError);
        expect(err.message).to.equal('Failed to insert download record');
      }
    });
  });

  describe('createDownloadTeam', () => {
    it('inserts into download_team with downloadId and teamId', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.createDownloadTeam('aaaa0000-0000-0000-0000-000000000001', 'bbbb0000-0000-0000-0000-000000000001');

      expect(sqlStub).to.have.been.calledOnce;
      const sqlText = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.include('download_team');
      const sqlValues = sqlStub.firstCall.args[0].values;
      expect(sqlValues).to.include('aaaa0000-0000-0000-0000-000000000001');
      expect(sqlValues).to.include('bbbb0000-0000-0000-0000-000000000001');
    });

    it('throws ApiExecuteSQLError when rowCount is not 1', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);

      try {
        await repo.createDownloadTeam('aaaa0000-0000-0000-0000-000000000001', 'bbbb0000-0000-0000-0000-000000000001');
        expect.fail('Expected error');
      } catch (err: any) {
        expect(err.message).to.equal('Failed to link download to team');
      }
    });
  });

  describe('getDownloadById', () => {
    it('returns the download record when found', async () => {
      const row = { download_id: 'aaaa0000-0000-0000-0000-000000000001', download_status: DownloadStatusEnum.PENDING };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const download = await repo.getDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      expect(download).to.equal(row);
    });

    it('throws ApiNotFoundError when no row is returned', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);

      try {
        await repo.getDownloadById('aaaa0000-0000-0000-0000-000000000001', false);
        expect.fail('expected throw');
      } catch (err: any) {
        expect(err).to.be.instanceOf(ApiNotFoundError);
        expect(err.message).to.equal('Download not found');
      }
    });
  });

  describe('findDownloadById', () => {
    it('SQL includes create_date in SELECT', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      expect(sqlStub).to.have.been.calledOnce;
      const sqlText = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.include('create_date');
    });

    it('SQL LEFT JOINs the policy table for name and description', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      const sqlText = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.match(/LEFT JOIN\s+policy/i);
      expect(sqlText).to.include('p.name');
      expect(sqlText).to.include('p.description');
    });

    it('SQL selects the resolved dv.download_version_id', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      const sqlText = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.include('dv.download_version_id');
      // The dropped stored pointer must be gone — reads resolve the most-recent version instead.
      expect(sqlText).to.not.include('current_download_version_id');
    });

    it('SQL sources status/timing from the most-recent active version (INNER JOIN LATERAL)', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      const sqlText = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.match(/INNER JOIN\s+LATERAL/i);
      expect(sqlText).to.include('record_end_date IS NULL');
      expect(sqlText).to.match(/ORDER BY\s+create_date\s+DESC/i);
      expect(sqlText).to.match(/dv\.status\s+AS\s+download_status/i);
      expect(sqlText).to.include('dv.started_at');
      expect(sqlText).to.include('dv.completed_at');
    });

    it('returns the joined detail row when policy description is non-null', async () => {
      const mockRow = {
        download_id: 'aaaa0000-0000-0000-0000-000000000001',
        download_status: DownloadStatusEnum.READY,
        format: 'parquet',
        metadata: null,
        started_at: '2026-01-01T00:00:00.000Z',
        completed_at: '2026-01-01T00:01:00.000Z',
        downloaded_at: null,
        create_date: '2026-01-01T00:00:00.000Z',
        download_version_id: 'dddd0000-0000-0000-0000-000000000001',
        name: 'My download',
        description: 'A nice description'
      };
      const sqlStub = sinon.stub().resolves(mockQueryResult([mockRow], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      expect(result).to.not.be.null;
      expect(result?.name).to.equal('My download');
      expect(result?.description).to.equal('A nice description');
    });

    it('returns the joined detail row when policy description is null', async () => {
      const mockRow = {
        download_id: 'aaaa0000-0000-0000-0000-000000000001',
        download_status: DownloadStatusEnum.READY,
        format: 'parquet',
        metadata: null,
        started_at: null,
        completed_at: null,
        downloaded_at: null,
        create_date: '2026-01-01T00:00:00.000Z',
        download_version_id: 'dddd0000-0000-0000-0000-000000000002',
        name: 'My download',
        description: null
      };
      const sqlStub = sinon.stub().resolves(mockQueryResult([mockRow], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      expect(result).to.not.be.null;
      expect(result?.name).to.equal('My download');
      expect(result?.description).to.be.null;
    });
  });

  describe('approvedOnly', () => {
    it('findDownloadById binds approvedOnly into the latest-version predicate', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repo = new DownloadRepository(getMockDBConnection({ sql: sqlStub }));

      await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', true);
      await repo.findDownloadById('aaaa0000-0000-0000-0000-000000000001', false);

      const statement = sqlStub.firstCall.args[0];
      // The decision rule sits inside the LATERAL, before its ORDER BY, so "latest" is decided
      // among approved versions.
      expect(statement.text).to.match(/decision = 'approved'\)\s+ORDER BY create_date DESC/);
      expect(statement.values).to.eql([true, 'aaaa0000-0000-0000-0000-000000000001']);
      expect(sqlStub.secondCall.args[0].values).to.eql([false, 'aaaa0000-0000-0000-0000-000000000001']);
    });

    it('getDownloadsByTeamMembership binds approvedOnly into the latest-version predicate', async () => {
      const knexStub = sinon.stub().resolves({ rowCount: 0, rows: [] } as unknown as QueryResult<any>);
      const repo = new DownloadRepository(getMockDBConnection({ knex: knexStub }));

      await repo.getDownloadsByTeamMembership(123, true);
      await repo.getDownloadsByTeamMembership(123, false);

      const approvedSql = knexStub.firstCall.args[0].toString();
      expect(approvedSql).to.match(/\(NOT true::boolean OR decision = 'approved'\)\s+ORDER BY create_date DESC/);
      expect(knexStub.secondCall.args[0].toString()).to.include("(NOT false::boolean OR decision = 'approved')");
    });
  });

  describe('getDownloadsByTeamMembership', () => {
    it('returns download records and count from knex query', async () => {
      const mockRows = [
        { download_id: 'uuid-1', download_status: 'ready', total_count: 2 },
        { download_id: 'uuid-2', download_status: 'pending', total_count: 2 }
      ];
      const mockResponse = {
        rowCount: 2,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });
      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.getDownloadsByTeamMembership(123, false);

      expect(result.count).to.equal(2);
      expect(result.downloads).to.have.length(2);
      expect(result.downloads[0]).to.not.have.property('total_count');
    });

    it('SQL does not reference download_feature', async () => {
      const knexStub = sinon.stub().resolves({
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>);
      const mockDBConnection = getMockDBConnection({ knex: knexStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.getDownloadsByTeamMembership(123, false);

      expect(knexStub).to.have.been.calledOnce;
      const builtQuery = knexStub.firstCall.args[0];
      const sqlText = builtQuery.toString();
      expect(sqlText).to.not.include('download_feature');
      expect(sqlText).to.not.include('feature_count');
      expect(sqlText).to.include('join "team" as "t" on "t"."team_id" = "dt"."team_id"');
      expect(sqlText).to.include('"t"."record_end_date" is null');
    });

    it('SQL resolves the most-recent active version via INNER JOIN LATERAL', async () => {
      const knexStub = sinon.stub().resolves({
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>);
      const mockDBConnection = getMockDBConnection({ knex: knexStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.getDownloadsByTeamMembership(123, false);

      const sqlText = knexStub.firstCall.args[0].toString();
      expect(sqlText).to.match(/inner join lateral/i);
      expect(sqlText).to.include('"dv"."download_version_id"');
      expect(sqlText).to.include('record_end_date IS NULL');
      expect(sqlText).to.match(/order by\s+create_date\s+desc/i);
      // The dropped stored pointer must be gone.
      expect(sqlText).to.not.include('current_download_version_id');
    });

    it('returns paginated results when pagination is provided', async () => {
      const mockRows = [{ download_id: 'uuid-1', total_count: 5 }];
      const mockResponse = {
        rowCount: 1,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });
      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.getDownloadsByTeamMembership(123, false, { page: 2, limit: 10 });

      expect(result.count).to.equal(5);
      expect(result.downloads).to.have.length(1);
    });

    it('applies requested sorting to the joined download query', async () => {
      const knexStub = sinon.stub().resolves({
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>);
      const mockDBConnection = getMockDBConnection({ knex: knexStub });

      const repo = new DownloadRepository(mockDBConnection);
      await repo.getDownloadsByTeamMembership(123, false, {
        page: 1,
        limit: 10,
        sort: 'create_date',
        order: 'desc'
      });

      const sqlText = knexStub.firstCall.args[0].toString();
      expect(sqlText).to.include('order by "create_date" desc');
    });

    it('returns empty array and zero count when no downloads exist', async () => {
      const mockResponse = {
        rowCount: 0,
        rows: []
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });
      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.getDownloadsByTeamMembership(123, false);

      expect(result.downloads).to.eql([]);
      expect(result.count).to.equal(0);
    });
  });

  describe('getDownloadSource', () => {
    it('returns policy_id and requested_by for a download', async () => {
      const row = { policy_id: 'pppp0000-0000-0000-0000-000000000001', requested_by: 42 };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.getDownloadSource('aaaa0000-0000-0000-0000-000000000001');

      expect(result).to.deep.equal(row);
      expect(sqlStub).to.have.been.calledOnce;
      const sqlText = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.include('policy_id');
      expect(sqlText).to.include('requested_by');
    });

    it('throws ApiNotFoundError when download not found', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);

      try {
        await repo.getDownloadSource('bad-id');
        expect.fail('Expected ApiNotFoundError');
      } catch (err: any) {
        expect(err).to.be.instanceOf(ApiNotFoundError);
        expect(err.message).to.equal('Download not found');
      }
    });
  });

  describe('isUserAuthorizedForDownload', () => {
    it('checks authorization via download_team and team_member', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ authorized: true }], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', 42);

      expect(result).to.be.true;
      expect(sqlStub).to.have.been.calledOnce;
      const sqlText = sqlStub.firstCall.args[0].text.toLowerCase();
      expect(sqlText).to.include('download_team');
      expect(sqlText).to.include('join team t on t.team_id = dt.team_id');
      expect(sqlText).to.include('team_member');
      expect(sqlText).to.include('t.record_end_date is null');
      expect(sqlText).to.not.include('download_share');
      expect(sqlText).to.not.include('d.system_user_id');
    });

    it('returns false when user is not authorized', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ authorized: false }], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', 42);

      expect(result).to.be.false;
    });

    it('returns false when result rows are empty', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.isUserAuthorizedForDownload('aaaa0000-0000-0000-0000-000000000001', 42);

      expect(result).to.be.false;
    });
  });

  describe('isDownloadClaimedByTeam', () => {
    it('returns true when download has team associations', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ has_teams: true }], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.isDownloadClaimedByTeam('aaaa0000-0000-0000-0000-000000000001');

      expect(result).to.be.true;
      const sqlText = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.include('download_team');
      expect(sqlText).to.include('record_end_date IS NULL');
    });

    it('returns false when download has no team associations', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ has_teams: false }], 1));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.isDownloadClaimedByTeam('aaaa0000-0000-0000-0000-000000000001');

      expect(result).to.be.false;
    });

    it('returns false when result rows are empty', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repo = new DownloadRepository(mockDBConnection);
      const result = await repo.isDownloadClaimedByTeam('aaaa0000-0000-0000-0000-000000000001');

      expect(result).to.be.false;
    });
  });

  describe('isDownloadOfDeletedDataRequest', () => {
    const downloadId = 'aaaa0000-0000-0000-0000-000000000001';

    it('returns true when an ended data request owns the download', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ is_deleted: true }], 1));
      const repo = new DownloadRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repo.isDownloadOfDeletedDataRequest(downloadId);

      expect(result).to.equal(true);
      const sqlText: string = sqlStub.firstCall.args[0].text.replace(/\s+/g, ' ');
      expect(sqlText).to.include('SELECT EXISTS (');
      expect(sqlText).to.include('FROM data_request dr');
      expect(sqlText).to.include('dr.download_id = $1');
      expect(sqlText).to.include('dr.record_end_date IS NOT NULL');
      expect(sqlStub.firstCall.args[0].values).to.eql([downloadId]);
    });

    it('returns false when no ended data request owns the download', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ is_deleted: false }], 1));
      const repo = new DownloadRepository(getMockDBConnection({ sql: sqlStub }));

      expect(await repo.isDownloadOfDeletedDataRequest(downloadId)).to.equal(false);
    });
  });

  describe('findDataRequestStatusByDownloadId', () => {
    const downloadId = 'aaaa0000-0000-0000-0000-000000000001';

    it('returns the status of the active data request that owns the download, read from its policy', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([{ status: 'reviewed' }], 1));
      const repo = new DownloadRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repo.findDataRequestStatusByDownloadId(downloadId);

      expect(result).to.equal('reviewed');
      const sqlText: string = sqlStub.firstCall.args[0].text.replace(/\s+/g, ' ');
      expect(sqlText).to.include('SELECT p.status FROM data_request dr');
      expect(sqlText).to.include('JOIN download d ON d.download_id = dr.download_id');
      expect(sqlText).to.include('JOIN policy p ON p.policy_id = d.policy_id');
      expect(sqlText).to.include('dr.download_id = $1');
      expect(sqlText).to.include('dr.record_end_date IS NULL');
      expect(sqlText).to.include('d.record_end_date IS NULL');
      expect(sqlText).to.include('p.record_end_date IS NULL');
      // The status is returned, not judged: no status appears in the statement.
      expect(sqlText).not.to.include("'denied'");
      expect(sqlText).not.to.include("'approved'");
      expect(sqlStub.firstCall.args[0].values).to.eql([downloadId]);
    });

    it('returns null when no active data request owns the download', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repo = new DownloadRepository(getMockDBConnection({ sql: sqlStub }));

      expect(await repo.findDataRequestStatusByDownloadId(downloadId)).to.equal(null);
    });
  });

  describe('streamFeatureBaseByFeatureIds', () => {
    const DOWNLOAD_ID = 'dddd0000-0000-0000-0000-000000000001';
    const FEATURE_IDS = Buffer.from('feature-type-bitmap');

    it('declares a cursor over the given feature-id bitmap alone, with no feature type or version predicate', async () => {
      // Verifies: the cursor iterates the feature type's own part of the set, so it never walks the
      // version's whole set to filter it by type

      // Step 1: Setup the DECLARE, one FETCH with data, an empty FETCH and the CLOSE
      const queryStub = sinon.stub();
      queryStub.onCall(0).resolves({ rows: [], rowCount: 0 });
      const row: BaseFeatureRow = {
        submission_feature_id: 5,
        uuid: 'uuid-5',
        feature_type_name: 'observation',
        data: {},
        parent_uuid: 'parent-uuid-5'
      };
      queryStub.onCall(1).resolves({ rows: [row], rowCount: 1 });
      queryStub.onCall(2).resolves({ rows: [], rowCount: 0 });
      queryStub.onCall(3).resolves({ rows: [], rowCount: 0 });

      // Step 2: Create repository with mocked connection
      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      // Step 3: Consume the stream
      const batches: BaseFeatureRow[][] = [];
      for await (const batch of repo.streamFeatureBaseByFeatureIds(DOWNLOAD_ID, 'observation', FEATURE_IDS, 50)) {
        batches.push(batch);
      }

      // Step 4: The cursor iterates the bound bitmap (no array is built) and joins submission_feature
      // by primary key; it reads no version row and filters by no feature type
      const [declareSql, declareBindings] = queryStub.getCall(0).args;
      expect(declareSql).to.include('DECLARE dl_pq_version_cursor_dddd0000_0000_0000_0000_000000000001_observation');
      expect(declareSql).to.include('FROM rb_iterate($1::bytea::roaringbitmap)');
      expect(declareSql).to.not.include('rb_to_array');
      expect(declareSql).to.not.include('download_version');
      expect(declareSql).to.not.include('ft.name =');
      expect(declareSql).to.include('sf.submission_feature_id = version_feature.submission_feature_id');

      // Step 5: The only binding is the feature type's bitmap
      expect(declareBindings).to.deep.equal([FEATURE_IDS]);

      // Step 6: The batch size drives FETCH, and the cursor is closed
      expect(queryStub.getCall(1).args[0]).to.include('FETCH 50 FROM');
      expect(queryStub.getCall(3).args[0]).to.include('CLOSE');

      // Step 7: The fetched batch is yielded as it came from the cursor
      expect(batches).to.have.length(1);
      expect(batches[0][0]).to.have.property('submission_feature_id', 5);
    });

    it('calls CLOSE even when FETCH throws', async () => {
      // Verifies: a failed FETCH still closes the cursor before the error surfaces

      // Step 1: DECLARE succeeds, the first FETCH rejects, CLOSE succeeds
      const queryStub = sinon.stub();
      queryStub.onCall(0).resolves({ rows: [], rowCount: 0 });
      queryStub.onCall(1).rejects(new Error('Search cursor failure'));
      queryStub.onCall(2).resolves({ rows: [], rowCount: 0 });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      // Step 2: Pull the first batch and capture the error
      const stream = repo.streamFeatureBaseByFeatureIds(DOWNLOAD_ID, 'observation', FEATURE_IDS);
      try {
        await stream.next();
        expect.fail('Expected error');
      } catch (err: any) {
        expect(err.message).to.equal('Search cursor failure');
      }

      // Step 3: The cursor was closed

      const closeCall = queryStub.getCalls().find((c) => String(c.args[0]).includes('CLOSE'));
      expect(closeCall).to.not.be.undefined;
    });
  });

  describe('fetchTypedPropertyRows', () => {
    it('returns raw typed rows for string properties', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [{ submission_feature_id: 1, name: 'site_name', value: 'Alpha Site' }] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      const result = await repo.fetchTypedPropertyRows([1], ['string']);

      expect(result).to.have.length(1);
      expect(result[0]).to.deep.equal({ submission_feature_id: 1, name: 'site_name', value: 'Alpha Site' });
    });

    it('queries contributor_codeset_code for code properties', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [{ submission_feature_id: 1, name: 'status', value: 'Active' }] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      await repo.fetchTypedPropertyRows([1], ['code']);

      const codeQuery = queryStub.getCalls().find((c) => String(c.args[0]).includes('contributor_codeset_code'));
      expect(codeQuery).to.not.be.undefined;
    });

    it('queries taxon table for taxon properties', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [{ submission_feature_id: 1, name: 'species', value: 'Alces alces' }] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      await repo.fetchTypedPropertyRows([1], ['taxon']);

      const taxonQuery = queryStub.getCalls().find((c) => String(c.args[0]).includes('itis_scientific_name'));
      expect(taxonQuery).to.not.be.undefined;
    });

    it('expands datetime into UNION ALL of _date and _time arms over the timestamp table', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      await repo.fetchTypedPropertyRows([1], ['datetime']);

      const datetimeQuery = queryStub
        .getCalls()
        .map((c) => String(c.args[0]))
        .find((sql) => sql.includes('submission_feature_property_timestamp'));
      expect(datetimeQuery, 'expected datetime branch query').to.not.be.undefined;
      // The split read projection: each component is filtered to non-null and aliased
      // with the suffixed name. Two arms joined by UNION ALL preserve partial-component data.
      expect(datetimeQuery).to.include('date_value');
      expect(datetimeQuery).to.include('time_value');
      expect(datetimeQuery).to.include('_date');
      expect(datetimeQuery).to.include('_time');
      expect(datetimeQuery).to.include('UNION ALL');
      // The old `p.value` reference must be gone — the timestamp table no longer has that column.
      expect(/\bp\.value\b/.test(datetimeQuery!), 'datetime SQL must not reference p.value').to.be.false;
    });

    it('uses ST_AsGeoJSON for spatial properties', async () => {
      const queryStub = sinon.stub();
      const geoJson = { type: 'Point', coordinates: [-123.5, 48.4] };
      queryStub.resolves({ rows: [{ submission_feature_id: 1, name: 'location', value: geoJson }] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      const result = await repo.fetchTypedPropertyRows([1], ['spatial']);

      expect(result[0].value).to.deep.equal(geoJson);

      const spatialQuery = queryStub.getCalls().find((c) => String(c.args[0]).includes('ST_AsGeoJSON'));
      expect(spatialQuery).to.not.be.undefined;
    });

    it('queries only typed tables for property types requested', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      await repo.fetchTypedPropertyRows([1], ['string', 'number']);

      expect(queryStub.callCount).to.equal(2);

      const queryTexts = queryStub.getCalls().map((c) => String(c.args[0]));
      expect(queryTexts.some((t) => t.includes('submission_feature_property_string'))).to.be.true;
      expect(queryTexts.some((t) => t.includes('submission_feature_property_number'))).to.be.true;
      expect(queryTexts.some((t) => t.includes('submission_feature_property_code'))).to.be.false;
      // When `feature` is absent from the requested property types, the feature-arm SQL must not run.
      expect(queryTexts.some((t) => t.includes('submission_feature_property_feature'))).to.be.false;

      // When `feature` is present, the feature-arm SQL is included.
      queryStub.resetHistory();
      await repo.fetchTypedPropertyRows([1], ['string', 'feature']);
      const featureQueryTexts = queryStub.getCalls().map((c) => String(c.args[0]));
      expect(featureQueryTexts.some((t) => t.includes('submission_feature_property_feature'))).to.be.true;
    });

    it('returns a single-element string array for a feature property with one referenced feature', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({
        rows: [{ submission_feature_id: 100, name: 'related_feature', value: ['urn:1:obs:42'] }]
      });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      const result = await repo.fetchTypedPropertyRows([100], ['feature']);

      expect(result).to.deep.include({
        submission_feature_id: 100,
        name: 'related_feature',
        value: ['urn:1:obs:42']
      });

      const sqlText = String(queryStub.getCall(0).args[0]);
      expect(sqlText).to.include('jsonb_agg');
      expect(sqlText).to.include('submission_feature_property_feature');
      expect(sqlText).to.include('ORDER BY sf.submission_feature_id');
    });

    it('returns an ordered multi-element string array for a feature property with multiple referenced features', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({
        rows: [{ submission_feature_id: 100, name: 'related_feature', value: ['urn:1:obs:42', 'urn:1:obs:43'] }]
      });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      const result = await repo.fetchTypedPropertyRows([100], ['feature']);

      expect(result[0].value).to.deep.equal(['urn:1:obs:42', 'urn:1:obs:43']);
    });

    it('includes the referenced feature active-window filter', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      await repo.fetchTypedPropertyRows([100], ['feature']);

      const sqlText = String(queryStub.getCall(0).args[0]);
      expect(sqlText).to.include('sf.record_effective_date <= now()');
      expect(sqlText).to.include('sf.record_end_date IS NULL');
      expect(sqlText).to.include('now() < sf.record_end_date');
      expect(sqlText).to.include('referenced_submission_feature_id');
    });

    it('hydrates artifact_key rows only when the feature type has one artifact_key property', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      await repo.fetchTypedPropertyRows([100], ['artifact_key']);

      const sqlText = String(queryStub.getCall(0).args[0]);
      expect(sqlText).to.include('submission_feature_artifact sfa');
      expect(sqlText).to.include("a.artifact_status = 'uploaded'");
      expect(sqlText).to.include('artifact_bftp.feature_type_id = sf.feature_type_id');
      expect(sqlText).to.include("fpt.name = 'artifact_key'");
      expect(sqlText).to.include('HAVING COUNT(*) = 1');
    });

    it('skips unknown property type names', async () => {
      const queryStub = sinon.stub();
      queryStub.resolves({ rows: [] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      const result = await repo.fetchTypedPropertyRows([1], ['unknown_type']);

      expect(queryStub.callCount).to.equal(0);
      expect(result).to.have.length(0);
    });

    it('flattens results from multiple typed tables into a single array', async () => {
      const queryStub = sinon.stub();
      queryStub.onFirstCall().resolves({ rows: [{ submission_feature_id: 1, name: 'site_name', value: 'Alpha' }] });
      queryStub.onSecondCall().resolves({ rows: [{ submission_feature_id: 1, name: 'count', value: 42 }] });

      const mockDBConnection = getMockDBConnection({ query: queryStub });
      const repo = new DownloadRepository(mockDBConnection);

      const result = await repo.fetchTypedPropertyRows([1], ['string', 'number']);

      expect(result).to.have.length(2);
      expect(result.find((r) => r.name === 'site_name')?.value).to.equal('Alpha');
      expect(result.find((r) => r.name === 'count')?.value).to.equal(42);
    });
  });
});
