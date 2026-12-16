import chai, { expect } from 'chai';
import { describe } from 'mocha';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { ApiNotFoundError } from '../errors/api-error';
import { CreateDataRequest, DataRequest, UpdateDataRequest } from '../models/data-request';
import { DataRequestRepository } from './data-request-repository';

chai.use(sinonChai);

describe('DataRequestRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  const mockDataRequest: DataRequest = {
    data_request_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    reason: 'Research purposes',
    team_id: 'b2c3d4e5-f6a7-8901-bcde-f12345678901',
    requested_by: 1,
    ticket_id: 'd4e5f6a7-b8c9-0123-def0-234567890123',
    download_id: 'e5f6a7b8-c9d0-1234-efab-345678901234',
    policy_id: 'f5f6a7b8-c9d0-1234-efab-345678901234',
    status: 'requested',
    create_date: '2026-04-17T00:00:00.000Z'
  };

  /**
   * The read selects the newest active version of the request's download: correlated on the request's download,
   * ended versions left out, newest first with the id as the tie-break.
   */
  const expectLatestDownloadVersionSubquery = (sql: string) => {
    const normalized = sql.replace(/\s+/g, ' ');
    expect(normalized).to.include(
      '( SELECT dv.download_version_id FROM download_version dv WHERE dv.download_id = dr.download_id AND dv.record_end_date IS NULL ORDER BY dv.create_date DESC, dv.download_version_id DESC LIMIT 1 ) AS latest_download_version_id'
    );
  };

  describe('getDataRequestList', () => {
    it('returns one page of active data requests filtered by keyword', async () => {
      const mockRow = {
        data_request_id: mockDataRequest.data_request_id,
        reason: mockDataRequest.reason,
        status: mockDataRequest.status,
        create_date: mockDataRequest.create_date,
        requested_by: 1,
        requested_by_name: 'Test User',
        ticket_id: mockDataRequest.ticket_id,
        download_id: mockDataRequest.download_id,
        policy_id: mockDataRequest.policy_id,
        latest_download_version_id: '99999999-9999-4999-8999-999999999999'
      };
      const knex = sinon.stub().resolves({ rowCount: 1, rows: [mockRow] });
      const repo = new DataRequestRepository(getMockDBConnection({ knex }));

      const result = await repo.getDataRequestList(
        { keyword: 'research' },
        { page: 2, limit: 5, sort: 'create_date', order: 'desc' }
      );

      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expect(sql).to.include('inner join "download" as "d" on "d"."download_id" = "dr"."download_id"');
      expect(sql).to.include('inner join "policy" as "p" on "p"."policy_id" = "d"."policy_id"');
      expect(sql).to.include('"dr"."record_end_date" is null');
      expect(sql).to.include('"d"."record_end_date" is null');
      expect(sql).to.include('"p"."record_end_date" is null');
      expectLatestDownloadVersionSubquery(sql);
      expect(sql).to.include('order by "create_date" desc');
      expect(bindings).to.eql(['%research%', 5, 5]);
      expect(result).to.eql([mockRow]);
    });

    it('lists every active data request when no keyword is given', async () => {
      const knex = sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repo = new DataRequestRepository(getMockDBConnection({ knex }));

      const result = await repo.getDataRequestList({}, { page: 1, limit: 10 });

      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expect(sql).not.to.include('ilike');
      expect(bindings).to.eql([10]);
      expect(result).to.eql([]);
    });
  });

  describe('getDataRequestListItem', () => {
    it('returns the active data request for the ID', async () => {
      const mockRow = {
        data_request_id: mockDataRequest.data_request_id,
        reason: mockDataRequest.reason,
        status: mockDataRequest.status,
        create_date: mockDataRequest.create_date,
        requested_by: 1,
        requested_by_name: 'Test User',
        ticket_id: mockDataRequest.ticket_id,
        download_id: mockDataRequest.download_id,
        policy_id: mockDataRequest.policy_id,
        latest_download_version_id: '99999999-9999-4999-8999-999999999999'
      };
      const knex = sinon.stub().resolves({ rowCount: 1, rows: [mockRow] });
      const repo = new DataRequestRepository(getMockDBConnection({ knex }));

      const result = await repo.getDataRequestListItem(mockDataRequest.data_request_id);

      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expect(sql).to.include('inner join "download" as "d" on "d"."download_id" = "dr"."download_id"');
      expect(sql).to.include('inner join "policy" as "p" on "p"."policy_id" = "d"."policy_id"');
      expect(sql).to.include('"dr"."record_end_date" is null');
      expect(sql).to.include('"d"."record_end_date" is null');
      expect(sql).to.include('"p"."record_end_date" is null');
      expectLatestDownloadVersionSubquery(sql);
      expect(bindings).to.eql([mockDataRequest.data_request_id]);
      expect(result).to.eql(mockRow);
    });

    it('throws ApiNotFoundError when no active data request exists for the ID', async () => {
      const knex = sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repo = new DataRequestRepository(getMockDBConnection({ knex }));

      try {
        await repo.getDataRequestListItem(mockDataRequest.data_request_id);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }
    });
  });

  describe('getDataRequestCount', () => {
    it('counts active data requests matching the keyword', async () => {
      const knex = sinon.stub().resolves({ rowCount: 1, rows: [{ count: 7 }] });
      const repo = new DataRequestRepository(getMockDBConnection({ knex }));

      const result = await repo.getDataRequestCount({ keyword: 'research' });

      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expect(sql).to.include('inner join "download" as "d" on "d"."download_id" = "dr"."download_id"');
      expect(sql).to.include('inner join "policy" as "p" on "p"."policy_id" = "d"."policy_id"');
      expect(sql).to.include('"dr"."record_end_date" is null');
      expect(sql).to.include('"d"."record_end_date" is null');
      expect(sql).to.include('"p"."record_end_date" is null');
      expect(bindings).to.eql(['%research%']);
      expect(result).to.equal(7);
    });

    it('throws when the count query returns no row', async () => {
      const knex = sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repo = new DataRequestRepository(getMockDBConnection({ knex }));

      try {
        await repo.getDataRequestCount({});
        expect.fail();
      } catch (error) {
        expect((error as Error).message).to.equal('Failed to get data requests count');
      }
    });
  });

  describe('findDataRequests', () => {
    it('should return data requests when found', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [mockDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequests();

      expect(result).to.eql([mockDataRequest]);
    });

    it('should return empty array when no data requests found', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequests();

      expect(result).to.eql([]);
    });

    it('should return data requests when filtering by status', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [mockDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequests({ status: 'requested' });

      expect(result).to.eql([mockDataRequest]);
    });

    it('should return data requests when filtering by team_id', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [mockDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequests({
        team_id: mockDataRequest.team_id,
        requested_by: mockDataRequest.requested_by
      });

      expect(result).to.eql([mockDataRequest]);
    });
  });

  describe('findDataRequestsByTeamMembership', () => {
    it('should return data requests for a user based on their team memberships', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [mockDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequestsByTeamMembership([mockDataRequest.requested_by]);

      expect(result).to.eql([mockDataRequest]);
    });

    it('should return empty array when user has no team memberships with data requests', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequestsByTeamMembership([999]);

      expect(result).to.eql([]);
    });

    it('should return data requests scoped by team membership when filtering by status', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [mockDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequestsByTeamMembership([mockDataRequest.requested_by], {
        status: 'requested'
      });

      expect(result).to.eql([mockDataRequest]);
    });

    it('should return empty array when no system user ids are provided', async () => {
      const mockDBConnection = getMockDBConnection({
        knex: async () => {
          throw new Error('query should not execute');
        }
      });

      const repo = new DataRequestRepository(mockDBConnection);
      const result = await repo.findDataRequestsByTeamMembership([]);

      expect(result).to.eql([]);
    });

    it('should enforce active team membership in query', async () => {
      const mockDBConnection = getMockDBConnection({
        knex: async (query: any) => {
          const sql = query.toSQL().sql.toLowerCase();
          expect(sql).to.include('join "team" as "t" on "t"."team_id" = "dr"."team_id"');
          expect(sql).to.include('"t"."record_end_date" is null');
          expect(sql).to.include('"tm"."record_end_date" is null');
          return mockQueryResult([]);
        }
      });

      const repo = new DataRequestRepository(mockDBConnection);
      await repo.findDataRequestsByTeamMembership([1]);
    });

    it('limits the query to the requested page and sort', async () => {
      const mockDBConnection = getMockDBConnection({
        knex: async (query: any) => {
          const { sql, bindings } = query.toSQL();
          expect(sql.toLowerCase()).to.include('order by "create_date" desc');
          expect(sql.toLowerCase()).to.include('limit ?');
          expect(sql.toLowerCase()).to.include('offset ?');
          expect(bindings).to.include.members([10, 10]);
          return mockQueryResult([mockDataRequest]);
        }
      });

      const repo = new DataRequestRepository(mockDBConnection);
      const result = await repo.findDataRequestsByTeamMembership([1], undefined, {
        page: 2,
        limit: 10,
        sort: 'create_date',
        order: 'desc'
      });

      expect(result).to.eql([mockDataRequest]);
    });
  });

  describe('findDataRequestsByTeamMembershipCount', () => {
    it('counts the active team data requests matching the filters', async () => {
      const mockDBConnection = getMockDBConnection({
        knex: async (query: any) => {
          const sql = query.toSQL().sql.toLowerCase();
          expect(sql).to.include('count(*)::integer as count');
          expect(sql).to.include('"tm"."system_user_id" in (?)');
          expect(sql).to.include('"t"."record_end_date" is null');
          expect(sql).to.include('"tm"."record_end_date" is null');
          expect(sql).to.include('"p"."status" = ?');
          expect(sql).not.to.include('limit');
          return mockQueryResult([{ count: 3 }]);
        }
      });

      const repo = new DataRequestRepository(mockDBConnection);
      const result = await repo.findDataRequestsByTeamMembershipCount([1], { status: 'requested' });

      expect(result).to.equal(3);
    });

    it('returns 0 without querying when no system user ids are provided', async () => {
      const mockDBConnection = getMockDBConnection({
        knex: async () => {
          throw new Error('query should not execute');
        }
      });

      const repo = new DataRequestRepository(mockDBConnection);
      const result = await repo.findDataRequestsByTeamMembershipCount([]);

      expect(result).to.equal(0);
    });

    it('throws when the count query returns no row', async () => {
      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResult([])
      });

      const repo = new DataRequestRepository(mockDBConnection);

      try {
        await repo.findDataRequestsByTeamMembershipCount([1]);
        expect.fail('Expected count to throw');
      } catch (error) {
        expect((error as Error).message).to.equal('Failed to get team membership data requests count');
      }
    });
  });

  describe('getDataRequestById', () => {
    it('should return a data request when found', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [mockDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.getDataRequestById(mockDataRequest.data_request_id);

      expect(result).to.eql(mockDataRequest);
    });

    it('should throw error when data request is not found', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      try {
        await repo.getDataRequestById(mockDataRequest.data_request_id);
        throw new Error('Expected to throw');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiNotFoundError);
        expect((err as ApiNotFoundError).message).to.equal('Data request not found');
      }
    });
  });

  describe('findDataRequestById', () => {
    it('should return a data request when found', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [mockDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequestById(mockDataRequest.data_request_id);

      expect(result).to.eql(mockDataRequest);
    });

    it('should return null if data request does not exist', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.findDataRequestById(mockDataRequest.data_request_id);

      expect(result).to.be.null;
    });
  });

  describe('createDataRequest', () => {
    it('should create and return a new data request', async () => {
      const createdDataRequest: DataRequest = {
        ...mockDataRequest,
        status: 'reviewed'
      };
      const mockQueryResponse = {
        rowCount: 1,
        rows: [createdDataRequest]
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const payload: CreateDataRequest = {
        requested_by: mockDataRequest.requested_by,
        reason: 'New research project',
        team_id: mockDataRequest.team_id,
        ticket_id: mockDataRequest.ticket_id,
        download_id: mockDataRequest.download_id
      };

      const result = await repo.createDataRequest(payload);

      expect(result).to.eql(createdDataRequest);
    });

    it('should throw error when rowCount !== 1 on data request insert', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const payload: CreateDataRequest = {
        requested_by: mockDataRequest.requested_by,
        reason: 'Test',
        team_id: mockDataRequest.team_id,
        ticket_id: mockDataRequest.ticket_id,
        download_id: mockDataRequest.download_id
      };

      try {
        await repo.createDataRequest(payload);
        throw new Error('Expected to throw');
      } catch (err) {
        expect((err as Error).message).to.equal('Failed to create data request');
      }
    });
  });

  describe('updateDataRequest', () => {
    it('should update the data request and return void', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const payload: UpdateDataRequest = { reason: 'Updated reason' };

      const result = await repo.updateDataRequest(mockDataRequest.data_request_id, payload);

      expect(result).to.be.undefined;
    });

    it('should throw error when rowCount !== 1', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const payload: UpdateDataRequest = { reason: 'Updated' };

      try {
        await repo.updateDataRequest(mockDataRequest.data_request_id, payload);
        throw new Error('Expected to throw');
      } catch (err) {
        expect((err as Error).message).to.equal('Failed to update data request');
      }
    });
  });

  describe('deleteDataRequest', () => {
    it('should soft delete a data request successfully', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      const result = await repo.deleteDataRequest(mockDataRequest.data_request_id);

      expect(result).to.be.undefined;
    });

    it('should throw error when rowCount !== 1', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as unknown as QueryResult<any>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repo = new DataRequestRepository(mockDBConnection);

      try {
        await repo.deleteDataRequest(mockDataRequest.data_request_id);
        throw new Error('Expected to throw');
      } catch (err) {
        expect((err as Error).message).to.equal('Failed to delete data request');
      }
    });
  });
});
