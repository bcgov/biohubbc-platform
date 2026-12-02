import chai, { expect } from 'chai';
import { describe } from 'mocha';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../../__mocks__/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../../errors/api-error';
import { Policy } from '../../models/policy';
import { PolicyRepository } from './policy-repository';

chai.use(sinonChai);

describe('PolicyRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('insertPolicy', () => {
    it('returns a policy record on success', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [{ policy_id: 1, name: 'Policy', description: 'Test policy', status: 'approved' }]
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.insertPolicy({ name: 'Policy', description: 'Test policy', status: 'requested' });

      expect(result).to.eql({ policy_id: 1, name: 'Policy', description: 'Test policy', status: 'approved' });
    });

    it('throws error if insert fails', async () => {
      const mockQueryResponse = { rowCount: 0, rows: [] } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockQueryResponse
      });

      const repository = new PolicyRepository(mockDBConnection);

      try {
        await repository.insertPolicy({ name: 'Policy', description: 'Test policy', status: 'requested' });
        expect.fail();
      } catch (error) {
        expect((error as ApiExecuteSQLError).message).to.equal('Failed to insert policy');
      }
    });
  });

  describe('getPolicy', () => {
    it('returns a policy record by ID', async () => {
      const mockResponse = {
        rowCount: 1,
        rows: [{ policy_id: 1, name: 'Policy', description: 'Test', status: 'approved' }]
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: async () => mockResponse
      });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPolicy('1');

      expect(result).to.eql({ policy_id: 1, name: 'Policy', description: 'Test', status: 'approved' });
    });

    it('throws error if not found', async () => {
      const mockResponse = { rowCount: 0, rows: [] } as unknown as Promise<QueryResult<any>>;
      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);

      try {
        await repository.getPolicy('1');
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
        expect((error as ApiNotFoundError).message).to.equal('Policy not found');
      }
    });
  });

  describe('getPolicyWithLock', () => {
    it('reads the active policy by id with a row lock that leaves foreign key checks unblocked', async () => {
      const policy = { policy_id: '1', name: 'Policy', description: 'Test', status: 'reviewed' };
      const sqlStub = sinon.stub().resolves(mockQueryResult([policy], 1));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getPolicyWithLock('1');

      expect(result).to.equal(policy);

      const sqlText: string = sqlStub.firstCall.args[0].text;
      expect(sqlText).to.include('FROM policy');
      expect(sqlText).to.include('record_end_date IS NULL');
      expect(sqlText).to.include('FOR NO KEY UPDATE');
      expect(sqlStub.firstCall.args[0].values).to.eql(['1']);
    });

    it('throws ApiNotFoundError when no active policy matches', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      try {
        await repository.getPolicyWithLock('1');
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
        expect((error as ApiNotFoundError).message).to.equal('Policy not found');
      }
    });
  });

  describe('findPolicyDataRequest', () => {
    it('finds the active data request whose active download owns the policy', async () => {
      const row = { data_request_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row], 1));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findPolicyDataRequest('1');

      expect(result).to.equal(row);

      const sqlText: string = sqlStub.firstCall.args[0].text.replace(/\s+/g, ' ');
      expect(sqlText).to.include('FROM data_request dr');
      expect(sqlText).to.include('JOIN download d ON d.download_id = dr.download_id');
      expect(sqlText).to.include('d.policy_id = $1');
      expect(sqlText).to.include('dr.record_end_date IS NULL');
      expect(sqlText).to.include('d.record_end_date IS NULL');
      expect(sqlStub.firstCall.args[0].values).to.eql(['1']);
    });

    it('returns null when the policy belongs to no data request', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      expect(await repository.findPolicyDataRequest('1')).to.equal(null);
    });
  });

  describe('findPolicyDataRequests', () => {
    it('finds the active data requests whose active downloads own any of the policies, in one read', async () => {
      const rows = [{ data_request_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' }];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows, 1));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findPolicyDataRequests(['1', '2']);

      expect(result).to.equal(rows);
      expect(sqlStub).to.have.been.calledOnce;

      const sqlText: string = sqlStub.firstCall.args[0].text.replace(/\s+/g, ' ');
      expect(sqlText).to.include('FROM data_request dr');
      expect(sqlText).to.include('JOIN download d ON d.download_id = dr.download_id');
      expect(sqlText).to.include('d.policy_id = ANY($1::uuid[])');
      expect(sqlText).to.include('dr.record_end_date IS NULL');
      expect(sqlText).to.include('d.record_end_date IS NULL');
      expect(sqlStub.firstCall.args[0].values).to.eql([['1', '2']]);
    });

    it('returns an empty list when no data request owns any of the policies', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      expect(await repository.findPolicyDataRequests(['1', '2'])).to.eql([]);
    });
  });

  describe('findPolicyDownload', () => {
    it('finds the active download that owns the policy', async () => {
      const row = { download_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' };
      const sqlStub = sinon.stub().resolves(mockQueryResult([row], 1));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.findPolicyDownload('1');

      expect(result).to.equal(row);

      const sqlText: string = sqlStub.firstCall.args[0].text.replace(/\s+/g, ' ');
      expect(sqlText).to.include('SELECT download_id FROM download');
      expect(sqlText).to.include('policy_id = $1');
      expect(sqlText).to.include('record_end_date IS NULL');
      expect(sqlStub.firstCall.args[0].values).to.eql(['1']);
    });

    it('returns null when no download owns the policy', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new PolicyRepository(getMockDBConnection({ sql: sqlStub }));

      expect(await repository.findPolicyDownload('1')).to.equal(null);
    });
  });

  describe('getPolicies', () => {
    it('returns multiple policies', async () => {
      const mockRows = [
        { policy_id: 1, name: 'Policy1', description: 'Test1', status: 'approved' },
        { policy_id: 2, name: 'Policy2', description: 'Test2', status: 'approved' }
      ];
      const mockResponse = {
        rowCount: 2,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPolicies();

      expect(result).to.eql(mockRows);
    });
  });

  describe('getPolicies', () => {
    it('returns paginated policies', async () => {
      const mockPolicies: Policy[] = [
        {
          policy_id: '11111111-1111-1111-1111-111111111111',
          name: 'Policy1',
          description: 'Test1',
          status: 'approved'
        },
        {
          policy_id: '22222222-2222-2222-2222-222222222222',
          name: 'Policy2',
          description: 'Test2',
          status: 'approved'
        }
      ];

      const mockResponse = {
        rowCount: 2,
        rows: mockPolicies
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPolicies(undefined, { page: 1, limit: 2 });

      expect(result).to.eql(mockPolicies);
    });

    it('filters by search term', async () => {
      const mockPolicies = [{ policy_id: '1', name: 'Telemetry Policy', description: 'Test', status: 'approved' }];

      const mockResponse = {
        rowCount: 1,
        rows: mockPolicies
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPolicies({ search: 'Telemetry' }, { page: 1, limit: 50 });

      expect(result).to.eql(mockPolicies);
    });

    it('returns empty array when no policies exist', async () => {
      const mockResponse = {
        rowCount: 0,
        rows: []
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPolicies(undefined, { page: 1, limit: 50 });

      expect(result).to.eql([]);
    });
  });

  describe('ended policies', () => {
    it('lists ended policies with their end date', async () => {
      const knex = sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repository = new PolicyRepository(getMockDBConnection({ knex }));

      await repository.getPolicies({ search: 'Telemetry' }, { page: 1, limit: 50 });

      const { sql } = knex.firstCall.args[0].toSQL().toNative();
      expect(sql).to.include('"record_end_date"');
      expect(sql).not.to.include('"record_end_date" is null');
    });

    it('counts ended policies so the total matches the list', async () => {
      const knex = sinon.stub().resolves({ rowCount: 1, rows: [{ count: 3 }] });
      const repository = new PolicyRepository(getMockDBConnection({ knex }));

      await repository.getPoliciesCount({ search: 'Telemetry' });

      const { sql } = knex.firstCall.args[0].toSQL().toNative();
      expect(sql).not.to.include('record_end_date');
    });
  });

  describe('getPoliciesCount', () => {
    it('returns count for matching policies', async () => {
      const mockResponse = {
        rowCount: 1,
        rows: [{ count: 2 }]
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPoliciesCount();

      expect(result).to.equal(2);
    });

    it('returns zero when no rows are returned', async () => {
      const mockResponse = {
        rowCount: 1,
        rows: [{ count: 0 }]
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPoliciesCount({ search: 'none' });

      expect(result).to.equal(0);
    });
  });

  describe('getPoliciesThatAuthorizeFeatureAccessByUrn', () => {
    it('returns policies matching URN and user', async () => {
      const mockRows = [
        { policy_id: 1, name: 'Telemetry', description: 'Access telemetry features', status: 'approved' }
      ];
      const mockResponse = {
        rowCount: 1,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockResponse
      });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.getPoliciesThatAuthorizeFeatureAccessByUrn(
        { submissionId: '1', featureTypeName: 'telemetry', submissionFeatureId: '1' },
        10
      );

      expect(result).to.eql(mockRows);
    });

    it('includes active team guard in SQL', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const repository = new PolicyRepository(mockDBConnection);
      await repository.getPoliciesThatAuthorizeFeatureAccessByUrn(
        { submissionId: '1', featureTypeName: 'telemetry', submissionFeatureId: '1' },
        10
      );

      const sqlText = sqlStub.firstCall.args[0].text.toLowerCase();
      expect(sqlText).to.include('inner join team t');
      expect(sqlText).to.include('and t.record_end_date is null');
    });
  });

  describe('updatePolicy', () => {
    it('returns updated policy record', async () => {
      const mockRows = [{ policy_id: 1, name: 'Updated', description: 'Updated desc', status: 'approved' }];
      const mockResponse = {
        rowCount: 1,
        rows: mockRows
      } as unknown as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);
      const result = await repository.updatePolicy('1', {
        name: 'Updated',
        description: 'Updated desc'
      });

      expect(result).to.eql(mockRows[0]);
    });

    it('throws error if update fails', async () => {
      const mockResponse = { rowCount: 0, rows: [] } as unknown as Promise<QueryResult<any>>;
      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);

      try {
        await repository.updatePolicy('1', {
          name: 'Updated',
          description: 'Updated desc'
        });
        expect.fail();
      } catch (error) {
        expect((error as ApiExecuteSQLError).message).to.equal('Failed to update policy');
      }
    });
  });

  describe('deletePolicy', () => {
    it('successfully soft deletes a policy', async () => {
      const mockResponse = { rowCount: 1, rows: [{ policy_id: 1 }] } as unknown as Promise<QueryResult<any>>;

      const knexStub = sinon.stub().resolves(mockResponse);
      const mockDBConnection = getMockDBConnection({
        knex: knexStub
      });

      const repository = new PolicyRepository(mockDBConnection);
      await repository.deletePolicy('1');

      expect(knexStub).to.have.been.calledOnce;
    });

    it('throws error if delete fails', async () => {
      const mockResponse = { rowCount: 0, rows: [] } as unknown as Promise<QueryResult<any>>;
      const mockDBConnection = getMockDBConnection({ knex: async () => mockResponse });

      const repository = new PolicyRepository(mockDBConnection);

      try {
        await repository.deletePolicy('1');
        expect.fail();
      } catch (error) {
        expect((error as ApiExecuteSQLError).message).to.equal('Failed to delete policy');
      }
    });
  });
});
