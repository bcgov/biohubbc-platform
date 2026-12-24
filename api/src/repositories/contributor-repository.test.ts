import chai, { expect } from 'chai';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../../src/__mocks__/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../../src/errors/api-error';
import { Contributor } from '../../src/models/contributor';
import { ContributorRepository } from '../../src/repositories/contributor-repository';

chai.use(sinonChai);

describe('ContributorRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('createContributor', () => {
    it('returns contributor_id when insert succeeds', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [{ contributor_id: 42 }]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      const result = await repository.createContributor('my-client-id');

      expect(result).to.equal(42);
    });

    it('throws ApiExecuteSQLError when rowCount !== 1', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      try {
        await repository.createContributor('my-client-id');
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiExecuteSQLError);
        expect((err as ApiExecuteSQLError).message).to.equal('Failed to create contributor');
      }
    });

    it('throws error when database query throws', async () => {
      const mockDBConnection = getMockDBConnection({
        sql: async () => {
          throw new Error('DB failure');
        }
      });

      const repository = new ContributorRepository(mockDBConnection);

      try {
        await repository.createContributor('my-client-id');
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(Error);
        expect((err as Error).message).to.equal('DB failure');
      }
    });
  });

  describe('findContributorByClientId', () => {
    it('returns contributor when found', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [{ contributor_id: 42, client_id: 'my-client-id' }]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      const result = await repository.findContributorByClientId('my-client-id');

      expect(result).to.eql({ contributor_id: 42, client_id: 'my-client-id' });
    });

    it('returns null when contributor not found', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      const result = await repository.findContributorByClientId('non-existent-client-id');

      expect(result).to.equal(null);
    });

    it('throws ApiExecuteSQLError when duplicate rows are returned', async () => {
      const mockQueryResponse = {
        rowCount: 2,
        rows: [
          { contributor_id: 1, client_id: 'a' },
          { contributor_id: 2, client_id: 'b' }
        ]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      try {
        await repository.findContributorByClientId('duplicate-client-id');
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiExecuteSQLError);
        expect((err as ApiExecuteSQLError).message).to.equal('Unexpected row count');
      }
    });
  });

  describe('findContributorById', () => {
    it('reads the active contributor with the id', async () => {
      const contributor = { contributor_id: 4, client_id: 'SIMS' };
      const sql = sinon.stub().resolves({ rowCount: 1, rows: [contributor] });
      const repository = new ContributorRepository(getMockDBConnection({ sql }));

      const result = await repository.findContributorById(4);

      expect(result).to.deep.equal({ contributor_id: 4, client_id: 'SIMS' });
      const statement = sql.firstCall.args[0];
      expect(statement.text.replace(/\s+/g, ' ').trim()).to.equal(
        'SELECT contributor_id, client_id FROM contributor WHERE contributor_id = $1 AND record_end_date IS NULL;'
      );
      expect(statement.values).to.deep.equal([4]);
    });

    it('resolves undefined when no active contributor has the id', async () => {
      const sql = sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repository = new ContributorRepository(getMockDBConnection({ sql }));

      const result = await repository.findContributorById(4);

      expect(result).to.be.undefined;
    });
  });

  describe('getContributorBySubmissionUploadId', () => {
    it('queries submission.contributor_id through submission_upload and submission CTEs', async () => {
      const mockDBConnection = getMockDBConnection({
        sql: async (sqlStatement: any) => {
          expect(sqlStatement.text).to.include('WITH w_submission_upload AS');
          expect(sqlStatement.text).to.include('FROM w_submission_upload wsu');
          expect(sqlStatement.text).to.include('INNER JOIN submission s ON s.submission_id = wsu.submission_id');
          expect(sqlStatement.text).to.include('FROM w_submission ws');
          expect(sqlStatement.text).to.include('INNER JOIN contributor c ON c.contributor_id = ws.contributor_id');

          return {
            rowCount: 1,
            rows: [{ contributor_id: 42, client_id: 'my-client-id' }]
          } as any as Promise<QueryResult<any>>;
        }
      });

      const repository = new ContributorRepository(mockDBConnection);

      const result = await repository.getContributorBySubmissionUploadId('00000000-0000-0000-0000-000000000001');

      expect(result).to.eql({ contributor_id: 42, client_id: 'my-client-id' });
    });

    it('returns contributor when found', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [{ contributor_id: 42, client_id: 'my-client-id' }]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      const result = await repository.getContributorBySubmissionUploadId('00000000-0000-0000-0000-000000000001');

      expect(result).to.eql({ contributor_id: 42, client_id: 'my-client-id' });
    });

    it('throws ApiNotFoundError when contributor not found for submission upload', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      try {
        await repository.getContributorBySubmissionUploadId('00000000-0000-0000-0000-000000000001');
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiNotFoundError);
        expect((err as ApiNotFoundError).message).to.equal('Contributor not found for submission upload');
      }
    });

    it('throws ApiExecuteSQLError when rowCount !== 1', async () => {
      const mockQueryResponse = {
        rowCount: 2,
        rows: [
          { contributor_id: 1, client_id: 'a' },
          { contributor_id: 2, client_id: 'b' }
        ]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      try {
        await repository.getContributorBySubmissionUploadId('00000000-0000-0000-0000-000000000001');
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiExecuteSQLError);
        expect((err as ApiExecuteSQLError).message).to.equal('Unexpected row count');
      }
    });
  });

  describe('getContributorBySubmissionId', () => {
    it('queries submission.contributor_id with contributor-system-user fallback', async () => {
      const mockDBConnection = getMockDBConnection({
        sql: async (sqlStatement: any) => {
          expect(sqlStatement.text).to.include('WITH w_submission AS');
          expect(sqlStatement.text).to.include('FROM w_submission ws');
          expect(sqlStatement.text).to.include('INNER JOIN contributor c ON c.contributor_id = ws.contributor_id');

          return {
            rowCount: 1,
            rows: [{ contributor_id: 42, client_id: 'my-client-id' }]
          } as any as Promise<QueryResult<any>>;
        }
      });

      const repository = new ContributorRepository(mockDBConnection);

      const result = await repository.getContributorBySubmissionId(123);

      expect(result).to.eql({ contributor_id: 42, client_id: 'my-client-id' });
    });

    it('returns contributor when found', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [{ contributor_id: 42, client_id: 'my-client-id' }]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      const result = await repository.getContributorBySubmissionId(123);

      expect(result).to.eql({ contributor_id: 42, client_id: 'my-client-id' });
    });

    it('throws ApiNotFoundError when contributor not found for submission', async () => {
      const mockQueryResponse = {
        rowCount: 0,
        rows: []
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      try {
        await repository.getContributorBySubmissionId(123);
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiNotFoundError);
        expect((err as ApiNotFoundError).message).to.equal('Contributor not found for submission');
      }
    });

    it('throws ApiExecuteSQLError when rowCount !== 1', async () => {
      const mockQueryResponse = {
        rowCount: 2,
        rows: [
          { contributor_id: 1, client_id: 'a' },
          { contributor_id: 2, client_id: 'b' }
        ]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: async () => mockQueryResponse
      });

      const repository = new ContributorRepository(mockDBConnection);

      try {
        await repository.getContributorBySubmissionId(123);
        expect.fail('Expected error to be thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiExecuteSQLError);
        expect((err as ApiExecuteSQLError).message).to.equal('Unexpected row count');
      }
    });
  });

  describe('getContributorsBySystemUserId', () => {
    it('reads the active contributors the user is an active member of, by client id', async () => {
      const rows: Contributor[] = [
        { contributor_id: 3, client_id: 'SIMS' },
        { contributor_id: 1, client_id: 'wild' }
      ];
      const sqlStub = sinon.stub().resolves(mockQueryResult(rows));
      const repository = new ContributorRepository(getMockDBConnection({ sql: sqlStub }));

      const result = await repository.getContributorsBySystemUserId(5);

      expect(result).to.equal(rows);
      const statement = sqlStub.firstCall.args[0];
      expect(statement.text.replace(/\s+/g, ' ').trim()).to.equal(
        'SELECT c.contributor_id, c.client_id FROM contributor c ' +
          'JOIN contributor_system_user csu ON csu.contributor_id = c.contributor_id ' +
          'WHERE csu.system_user_id = $1 AND csu.record_end_date IS NULL AND c.record_end_date IS NULL ' +
          'ORDER BY lower(c.client_id);'
      );
      expect(statement.values).to.deep.equal([5]);
      expect(sqlStub.firstCall.args[1]).to.equal(Contributor);
    });
  });
});
