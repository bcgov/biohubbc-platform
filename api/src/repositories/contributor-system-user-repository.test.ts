import chai, { expect } from 'chai';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../../src/__mocks__/db';
import { ApiExecuteSQLError } from '../../src/errors/api-error';
import { ContributorSubmitter } from '../../src/models/system-user';
import { ContributorSystemUserRepository } from '../../src/repositories/contributor-system-user-repository';

chai.use(sinonChai);

describe('ContributorSystemUserRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('findContributorSystemUser', () => {
    it('returns contributor-system-user relationship when found', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [{ contributor_system_user_id: 1, contributor_id: 123, system_user_id: 456 }]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorSystemUserRepository(mockDBConnection);

      const result = await repository.findContributorSystemUser(123, 456);

      expect(result).to.eql({ contributor_system_user_id: 1, contributor_id: 123, system_user_id: 456 });
    });

    it('returns null when relationship does not exist', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorSystemUserRepository(mockDBConnection);

      const result = await repository.findContributorSystemUser(123, 456);

      expect(result).to.equal(null);
    });

    it('throws ApiExecuteSQLError when duplicate rows are returned', async () => {
      const mockQueryResponse = {
        rowCount: 2,
        rows: [
          { contributor_system_user_id: 1, contributor_id: 123, system_user_id: 456 },
          { contributor_system_user_id: 2, contributor_id: 123, system_user_id: 456 }
        ]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorSystemUserRepository(mockDBConnection);

      try {
        await repository.findContributorSystemUser(123, 456);
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiExecuteSQLError);
        expect((err as ApiExecuteSQLError).message).to.equal('Unexpected row count');
      }
    });
  });

  describe('createContributorSystemUser', () => {
    it('calls SQL insert with correct table and columns', async () => {
      const sqlSpy = sinon.stub().resolves({ rowCount: 1 });

      const mockDBConnection = getMockDBConnection({
        sql: sqlSpy
      });

      const repository = new ContributorSystemUserRepository(mockDBConnection);

      await repository.createContributorSystemUser(123, 456);

      expect(sqlSpy).to.have.been.calledOnce;
      const insertQueryText = sqlSpy.getCall(0).args[0].text;
      expect(insertQueryText).to.contain('INSERT INTO contributor_system_user');
      expect(insertQueryText).to.contain('(contributor_id, system_user_id)');
    });

    it('throws error if insert fails (e.g., FK constraint)', async () => {
      const mockDBConnection = getMockDBConnection({
        sql: async () => {
          throw new Error('insert or update on table "contributor_system_user" violates foreign key constraint');
        }
      });

      const repository = new ContributorSystemUserRepository(mockDBConnection);

      try {
        await repository.createContributorSystemUser(999, 999);
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(Error);
        expect((err as Error).message).to.contain('violates foreign key constraint');
      }
    });
  });

  describe('getContributorSubmitters', () => {
    it('reads the other active members who are people, by name', async () => {
      const rows: ContributorSubmitter[] = [
        { user_guid: 'g1', user_identifier: 'aperson', display_name: 'Alpha Person', identity_source: 'IDIR' }
      ];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new ContributorSystemUserRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getContributorSubmitters(3, 5);

      expect(result).to.equal(rows);
      const statement = sqlStub.firstCall.args[0];
      expect(statement.text.replace(/\s+/g, ' ').trim()).to.equal(
        'SELECT su.user_guid, su.user_identifier, su.display_name, uis.name AS identity_source ' +
          'FROM contributor_system_user csu ' +
          'JOIN "system_user" su ON su.system_user_id = csu.system_user_id ' +
          'JOIN user_identity_source uis ON uis.user_identity_source_id = su.user_identity_source_id ' +
          'WHERE csu.contributor_id = $1 AND csu.record_end_date IS NULL AND su.record_end_date IS NULL ' +
          'AND su.system_user_id <> $2 AND uis.name = ANY($3) ' +
          'ORDER BY lower(coalesce(su.display_name, su.user_identifier)), su.system_user_id;'
      );
      expect(statement.values).to.deep.equal([3, 5, ['IDIR', 'BCEIDBASIC', 'BCEIDBUSINESS']]);
      expect(sqlStub.firstCall.args[1]).to.equal(ContributorSubmitter);
    });
  });
});
