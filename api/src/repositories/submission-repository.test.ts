import chai, { expect } from 'chai';
import { describe } from 'mocha';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiExecuteSQLError, ApiGeneralError, ApiNotFoundError } from '../errors/api-error';
import { SubmissionFeatureRepository } from './submission-feature-repository';
import {
  ISourceTransformModel,
  ISpatialComponentCount,
  ISubmissionModel,
  SUBMISSION_MESSAGE_TYPE,
  SUBMISSION_STATUS_TYPE,
  SubmissionFeatureRecord,
  SubmissionRepository
} from './submission-repository';

chai.use(sinonChai);

describe('SubmissionRepository', () => {
  describe('administrative submission list', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('pages active submissions by the requested sort with a stable tie-breaker', async () => {
      const execute = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repo = new SubmissionRepository(getMockDBConnection({ knex: execute }));

      const result = await repo.getAdminSubmissionList({}, { page: 3, limit: 10, sort: 'name', order: 'asc' });
      const query = execute.firstCall.args[0].toSQL();

      expect(result).to.eql([]);
      expect(execute).to.have.been.calledOnce;
      expect(query.sql).to.include('"s"."record_end_date" is null');
      expect(query.sql).not.to.include('ilike');
      expect(query.sql).to.include('order by "name" asc, "s"."submission_id" desc');
      expect(query.bindings).to.eql([10, 20]);
    });

    it('defaults to newest submitted first and matches the keyword against the submission name', async () => {
      const execute = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repo = new SubmissionRepository(getMockDBConnection({ knex: execute }));

      await repo.getAdminSubmissionList({ keyword: 'moose' }, { page: 1, limit: 25 });
      const query = execute.firstCall.args[0].toSQL();

      expect(query.sql).to.include('"s"."record_end_date" is null and "s"."name" ilike ?');
      expect(query.sql).to.include('order by "submitted_timestamp" desc, "s"."submission_id" desc');
      expect(query.bindings[0]).to.equal('%moose%');
    });

    it('counts only active submissions matching the keyword, including zero matches', async () => {
      const execute = sinon.stub().resolves({ rows: [{ count: 0 }], rowCount: 1 });
      const repo = new SubmissionRepository(getMockDBConnection({ knex: execute }));

      expect(await repo.getAdminSubmissionCount({ keyword: 'moose' })).to.equal(0);
      const query = execute.firstCall.args[0].toSQL();

      expect(execute).to.have.been.calledOnce;
      expect(query.sql).to.include('"s"."record_end_date" is null and "s"."name" ilike ?');
      expect(query.bindings).to.eql(['%moose%']);
    });
  });

  describe('insertSubmissionRecord', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.insertSubmissionRecord({
          uuid: '',
          comment: 'comment',
          description: 'description',
          name: 'name',
          contributor_id: 1,
          system_user_id: 1,
          team_id: '11111111-1111-1111-1111-111111111111',
          default_blueprint_id: 4
        });
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to insert submission record');
      }
    });

    it('should succeed with valid data', async () => {
      const mockQueryResponse = { rowCount: 1, rows: [{ submission_id: 1 }] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.insertSubmissionRecord({
        uuid: 'uuid',
        comment: 'comment',
        description: 'description',
        name: 'name',
        contributor_id: 1,
        system_user_id: 1,
        team_id: '11111111-1111-1111-1111-111111111111',
        default_blueprint_id: 1
      });

      expect(response.submission_id).to.equal(1);
    });
  });

  describe('getSubmissionRecordBySubmissionId', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw a not-found error when no submission has the id', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.getSubmissionRecordBySubmissionId(1);
        expect.fail();
      } catch (actualError) {
        expect(actualError).to.be.instanceOf(ApiNotFoundError);
        expect((actualError as ApiNotFoundError).message).to.equal('Submission not found');
      }
    });

    it('should succeed with valid data', async () => {
      const mockResponse: ISubmissionModel = {
        uuid: '123-456-789',
        system_user_id: 1,
        team_id: '11111111-1111-1111-1111-111111111111',
        name: 'Submission'
      };
      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSubmissionRecordBySubmissionId(1);

      expect(response).to.eql(mockResponse);
    });
  });

  describe('getSubmissionIdByRecordByUUID', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should succeed with valid data', async () => {
      const mockQueryResponse = { rowCount: 1, rows: [{ submission_id: 1 }] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSubmissionIdByUUID('test_uuid');

      expect(response.submission_id).to.equal(1);
    });

    it('should throw ApiNotFoundError when submission not found', async () => {
      const mockQueryResponse = { rowCount: 0, rows: [] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.getSubmissionIdByUUID('test_uuid');
        expect.fail('Expected ApiNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ApiNotFoundError);
        expect((err as ApiNotFoundError).message).to.equal('Submission not found');
      }
    });
  });

  describe('getSpatialComponentCountBySurveyId', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should succeed with valid data', async () => {
      const mockResponse = [{ spatial_type: 'occurrence', count: 10 }] as ISpatialComponentCount[];

      const mockQueryResponse = {
        rowCount: 1,
        rows: mockResponse
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSpatialComponentCountBySurveyId('111-222-333');

      expect(response).to.eql(mockResponse);
    });
  });

  describe('getSourceTransformRecordBySystemUserId', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.getSourceTransformRecordBySystemUserId(1);
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to get submission source transform record');
      }
    });

    it('should succeed with valid data, without optional version parameter', async () => {
      const mockResponse = {} as unknown as ISourceTransformModel;

      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSourceTransformRecordBySystemUserId(1);

      expect(response).to.eql(mockResponse);
    });

    it('should succeed with valid data, with optional version parameter', async () => {
      const mockResponse = {} as unknown as ISourceTransformModel;

      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSourceTransformRecordBySystemUserId(1, 'v1');

      expect(response).to.eql(mockResponse);
    });
  });

  describe('getSourceTransformRecordBySourceTransformId', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.getSourceTransformRecordBySourceTransformId(1);
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to get submission source transform record');
      }
    });

    it('should succeed with valid data, without optional version parameter', async () => {
      const mockResponse = {} as unknown as ISourceTransformModel;

      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSourceTransformRecordBySourceTransformId(1);

      expect(response).to.eql(mockResponse);
    });
  });

  describe('insertSubmissionStatus', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.insertSubmissionStatus(1, SUBMISSION_STATUS_TYPE.INGESTED);
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to insert submission status record');
      }
    });

    it('should succeed with valid data', async () => {
      const mockResponse = {
        submission_status_id: 1,
        submission_status_type_id: 2
      };
      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.insertSubmissionStatus(1, SUBMISSION_STATUS_TYPE.INGESTED);

      expect(response).to.eql(mockResponse);
    });
  });

  describe('insertSubmissionMessage', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.insertSubmissionMessage(1, SUBMISSION_MESSAGE_TYPE.ERROR, 'some message');
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to insert submission message record');
      }
    });

    it('should succeed with valid data', async () => {
      const mockResponse = {
        submission_status_id: 1,
        submission_message_type_id: 2
      };
      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        sql: () => mockQueryResponse
      });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.insertSubmissionMessage(1, SUBMISSION_MESSAGE_TYPE.ERROR, '');

      expect(response).to.eql(mockResponse);
    });
  });

  describe('updateSubmissionDefaultBlueprint', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('updates only the active submission', async () => {
      const sql = sinon.stub().resolves({ rowCount: 1, rows: [] });
      const submissionRepository = new SubmissionRepository(getMockDBConnection({ sql }));

      await submissionRepository.updateSubmissionDefaultBlueprint(7, 4);

      expect(sql).to.have.been.calledOnce;
      const statement = sql.firstCall.args[0];
      expect(statement.text).to.match(/submission_id = \$2\s+AND record_end_date IS NULL/);
      expect(statement.values).to.deep.equal([4, 7]);
    });

    it('throws not found when no active submission was updated', async () => {
      const sql = sinon.stub().resolves({ rowCount: 0, rows: [] });
      const submissionRepository = new SubmissionRepository(getMockDBConnection({ sql }));

      try {
        await submissionRepository.updateSubmissionDefaultBlueprint(7, 4);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }
    });
  });

  describe('insertSubmissionRecordWithPotentialConflict', () => {
    it('should insert or retrieve a submission successfully', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [{ submission_id: 20 }]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: async () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.insertSubmissionRecordWithPotentialConflict(
        '123-456-789',
        'submission name',
        'submission desc',
        'submission comment',
        3,
        1,
        '11111111-1111-1111-1111-111111111111'
      );

      expect(response).to.eql({ submission_id: 20 });
    });

    it('should throw an error', async () => {
      const mockQueryResponse = { rowCount: 0, rows: undefined } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: async () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.insertSubmissionRecordWithPotentialConflict(
          '123-456-789',
          'submission name',
          'submission desc',
          'submission comment',
          3,
          1,
          '11111111-1111-1111-1111-111111111111'
        );
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiExecuteSQLError).message).to.equal('Failed to get or insert submission record');
      }
    });
  });

  describe('getMessages', () => {
    beforeEach(() => {
      sinon.restore();
    });

    it('should get messages', async () => {
      const mockQueryResponse = { rowCount: 1, rows: [{ message: 'message' }] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getMessages(1);

      expect(response).to.eql([{ message: 'message' }]);
    });
  });

  describe('createMessages', () => {
    beforeEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockMessages = [
        {
          submission_id: 1,
          submission_message_type_id: 2,
          label: 'label1',
          message: 'message1',
          data: null
        },
        {
          submission_id: 2,
          submission_message_type_id: 3,
          label: 'label2',
          message: 'message2',
          data: {
            dataField: 'dataField'
          }
        }
      ];

      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.createMessages(mockMessages);
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to create submission messages');
      }
    });

    it('should create messages and return void', async () => {
      const mockMessages = [
        {
          submission_id: 1,
          submission_message_type_id: 2,
          label: 'label1',
          message: 'message1',
          data: null
        },
        {
          submission_id: 2,
          submission_message_type_id: 3,
          label: 'label2',
          message: 'message2',
          data: {
            dataField: 'dataField'
          }
        }
      ];

      const mockQueryResponse = { rowCount: 2, rows: [] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.createMessages(mockMessages);

      expect(response).to.be.undefined;
    });
  });

  describe('getFeatureTypeIdByName', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.getFeatureTypeIdByName('name');
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to get feature type record');
      }
    });

    it('should succeed with valid data', async () => {
      const mockResponse = {
        feature_type_id: 1
      };

      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getFeatureTypeIdByName('name');

      expect(response).to.eql(mockResponse);
    });
  });

  describe('getSubmissionRecordBySubmissionIdWithSecurity', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ knex: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.getSubmissionRecordBySubmissionIdWithSecurity(1, null);
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal(
          'Failed to get submission record with security status'
        );
      }
    });

    it('should succeed with valid data', async () => {
      const mockResponse = {
        feature_type_name: 'name',
        last_approved_upload_date: '2026-02-03T12:00:00.000Z',
        submission_feature_security_ids: [1]
      };

      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const sqlSpy = sinon.stub().returns(mockQueryResponse);
      const mockDBConnection = getMockDBConnection({ knex: sqlSpy });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSubmissionRecordBySubmissionIdWithSecurity(1, null);

      expect(response).to.eql(mockResponse);
      const { sql, bindings } = sqlSpy.firstCall.args[0].toSQL();
      expect(sql).to.include('latest_approved_upload.create_date as last_approved_upload_date');
      expect(sql).to.include("submission_upload.decision = 'approved'");
      expect(sql).to.include('submission_upload.record_end_date IS NULL OR now() < submission_upload.record_end_date');
      expect(sql).to.include('submission_upload.create_date DESC');
      expect(sql).to.include('submission_feature_types.feature_types');
      expect(sql).to.include('ORDER BY feature_types.is_root DESC, feature_types.name');
      expect(sql).to.not.include("'display_name', feature_types.display_name");
      expect(sql).to.include('tab_submission_feature.submission_id = submission.submission_id');
      expect(sql).to.include('NOT (');
      expect(sql).to.include('current_submission_feature.successor_submission_feature_id IS NULL');
      expect(bindings[bindings.length - 1]).to.equal(1);
    });

    it('filters feature type tabs by the caller team scope for an authenticated caller', async () => {
      const sqlSpy = sinon.stub().resolves({ rowCount: 1, rows: [{}] });
      const submissionRepository = new SubmissionRepository(getMockDBConnection({ knex: sqlSpy }));

      await submissionRepository.getSubmissionRecordBySubmissionIdWithSecurity(1, 42);

      const { sql, bindings } = sqlSpy.firstCall.args[0].toSQL();
      expect(sql).to.include('tm.system_user_id = ?');
      expect(bindings).to.include(42);
    });
  });

  describe('getSubmissionFeatureByUuid', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should succeed with valid data', async () => {
      const submissionFeatureRecord: SubmissionFeatureRecord = {
        submission_feature_id: 2,
        uuid: '234-456-234',
        urn: 'urn:3:survey:2',
        submission_id: 3,
        feature_type_id: 1,
        source_id: 'source-id',
        data: {},
        content_hash: null,
        reconciliation: null,
        successor_submission_feature_id: null,
        parent_submission_feature_id: 1,
        record_effective_date: '2024-01-01',
        record_end_date: null,
        create_date: '2024-01-01'
      };

      const mockQueryResponse = { rowCount: 1, rows: [submissionFeatureRecord] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionUuid = '123-456-789';

      const submissionFeatureRepository = new SubmissionFeatureRepository(mockDBConnection);

      const response = await submissionFeatureRepository.getSubmissionFeatureByUuid(submissionUuid);

      expect(response).to.eql(submissionFeatureRecord);
    });
  });

  describe('getSubmissionRootFeature', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should throw an error when insert sql fails', async () => {
      const mockQueryResponse = { rowCount: 0 } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      try {
        await submissionRepository.getSubmissionRootFeature(1);
        expect.fail();
      } catch (actualError) {
        expect((actualError as ApiGeneralError).message).to.equal('Failed to get root submission feature record');
      }
    });

    it('should succeed with valid data', async () => {
      const mockResponse = {
        submission_id: 1,
        uuid: 'string',
        security_review_timestamp: null,
        submitted_timestamp: 'string',
        contributor_id: 1,
        name: 'string',
        description: null,
        create_date: 'string',
        create_user: 1,
        update_date: null,
        update_user: null,
        revision_count: 1
      };

      const mockQueryResponse = { rowCount: 1, rows: [mockResponse] } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({ sql: () => mockQueryResponse });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      const response = await submissionRepository.getSubmissionRootFeature(1);

      expect(response).to.eql(mockResponse);
    });
  });

  describe('submission feature lists', () => {
    const captureKnex = (rows: unknown[] = []) => {
      const queries: { sql: string; bindings: readonly unknown[] }[] = [];
      const connection = getMockDBConnection({
        knex: async (query: any) => {
          const compiled = query.toSQL();
          queries.push({ sql: compiled.sql, bindings: compiled.bindings });
          return { rows, rowCount: rows.length } as any;
        }
      });
      return { connection, queries };
    };

    it("lists only the submission's published current features, with no access predicate", async () => {
      const { connection, queries } = captureKnex();

      await new SubmissionRepository(connection).getSubmissionFeatures(7, { lifecycle: 'current' });

      const { sql, bindings } = queries[0];
      expect(sql).to.include('"submission_feature"."submission_id" = ?');
      expect(sql).to.include('submission_feature.record_effective_date <= now()');
      expect(sql).to.include('submission_feature.successor_submission_feature_id IS NULL');
      expect(sql).not.to.include('team_member');
      expect(bindings).to.include.members([7]);
    });

    it('lists only superseded or ended published features for the superseded lifecycle', async () => {
      const { connection, queries } = captureKnex();

      await new SubmissionRepository(connection).getSubmissionFeatures(7, { lifecycle: 'superseded' });

      expect(queries[0].sql).to.include('submission_feature.record_effective_date <= now()');
      expect(queries[0].sql).to.include('NOT (submission_feature.record_effective_date <= now() AND');
    });

    it('lists every published feature for the all lifecycle', async () => {
      const { connection, queries } = captureKnex();

      await new SubmissionRepository(connection).getSubmissionFeatures(7, { lifecycle: 'all' });

      expect(queries[0].sql).to.include('submission_feature.record_effective_date <= now()');
      expect(queries[0].sql).not.to.include('successor_submission_feature_id IS NULL');
    });

    it('counts with the same lifecycle predicates', async () => {
      const { connection, queries } = captureKnex([{ count: 42 }]);

      const count = await new SubmissionRepository(connection).getSubmissionFeaturesCount(7, {
        lifecycle: 'current'
      });

      expect(count).to.equal(42);
      expect(queries[0].sql).to.include('submission_feature.successor_submission_feature_id IS NULL');
      expect(queries[0].sql).not.to.include('team_member');
      expect(queries[0].bindings).to.include.members([7]);
    });

    it("lists an upload's features at any lifecycle stage without reading the closure", async () => {
      const { connection, queries } = captureKnex();

      await new SubmissionRepository(connection).getSubmissionUploadFeatures(7, 'upload-id', {});

      const { sql, bindings } = queries[0];
      expect(sql).to.include('"submission_feature"."submission_upload_id" = ?');
      expect(sql).not.to.include('team_member');
      expect(sql).not.to.include('record_effective_date');
      expect(sql).not.to.include('submission_feature_closure');
      expect(bindings).to.include.members([7, 'upload-id']);
    });

    it('orders pages by the requested sort, then by feature ID', async () => {
      const { connection, queries } = captureKnex();
      const repository = new SubmissionRepository(connection);
      const pagination = { page: 2, limit: 10, sort: 'feature_type_name', order: 'desc' as const };

      await repository.getSubmissionFeatures(7, { lifecycle: 'all' }, pagination);
      await repository.getSubmissionUploadFeatures(7, 'upload-id', {}, pagination);

      for (const { sql } of queries) {
        expect(sql).to.include('order by "feature_type_name" desc, "submission_feature_id" asc');
      }
      expect(queries).to.have.lengthOf(2);
    });

    it('orders pages by feature ID when no sort is requested', async () => {
      const { connection, queries } = captureKnex();
      const repository = new SubmissionRepository(connection);
      const pagination = { page: 1, limit: 10 };

      await repository.getSubmissionFeatures(7, { lifecycle: 'all' }, pagination);
      await repository.getSubmissionUploadFeatures(7, 'upload-id', {}, pagination);

      for (const { sql } of queries) {
        expect(sql).to.include('order by "submission_feature_id" asc');
      }
      expect(queries).to.have.lengthOf(2);
    });

    it("counts an upload's features with the same predicates", async () => {
      const { connection, queries } = captureKnex([{ count: 3 }]);

      const count = await new SubmissionRepository(connection).getSubmissionUploadFeaturesCount(7, 'upload-id', {});

      expect(count).to.equal(3);
      expect(queries[0].sql).not.to.include('submission_feature_closure');
      expect(queries[0].bindings).to.include.members([7, 'upload-id']);
    });

    it('applies no feature type predicate when none is requested', async () => {
      const { connection, queries } = captureKnex([{ count: 0 }]);
      const repository = new SubmissionRepository(connection);

      await repository.getSubmissionFeatures(7, { lifecycle: 'current' });
      await repository.getSubmissionUploadFeatures(7, 'upload-id', {});

      for (const { sql } of queries) {
        expect(sql).not.to.include('"feature_type"."name" = ?');
      }
    });

    it('limits each page and its count to the requested feature type', async () => {
      const { connection, queries } = captureKnex([{ count: 0 }]);
      const repository = new SubmissionRepository(connection);
      const submissionFilters = { lifecycle: 'current' as const, featureTypeName: 'observation' };
      const uploadFilters = { featureTypeName: 'observation' };

      await repository.getSubmissionFeatures(7, submissionFilters);
      await repository.getSubmissionFeaturesCount(7, submissionFilters);
      await repository.getSubmissionUploadFeatures(7, 'upload-id', uploadFilters);
      await repository.getSubmissionUploadFeaturesCount(7, 'upload-id', uploadFilters);

      expect(queries).to.have.lengthOf(4);
      for (const { sql, bindings } of queries) {
        expect(sql).to.include('"submission_feature"."submission_id" = ?');
        expect(sql).to.include('"feature_type"."name" = ?');
        expect(bindings).to.include.members([7, 'observation']);
      }
    });

    it("lists the distinct feature types of the submission's published current features", async () => {
      const rows = [{ feature_type_name: 'dataset' }, { feature_type_name: 'observation' }];
      const { connection, queries } = captureKnex(rows);

      const featureTypes = await new SubmissionRepository(connection).getSubmissionFeatureTypes(7, {
        lifecycle: 'current'
      });

      const { sql, bindings } = queries[0];
      expect(featureTypes).to.eql(rows);
      expect(sql).to.include('select distinct "feature_type_name"');
      expect(sql).to.include('order by "feature_type_name" asc');
      expect(sql).to.include('"submission_feature"."submission_id" = ?');
      expect(sql).to.include('submission_feature.record_effective_date <= now()');
      expect(sql).to.include('submission_feature.successor_submission_feature_id IS NULL');
      expect(sql).not.to.include('team_member');
      expect(sql).not.to.include('security');
      expect(sql).not.to.include('policy');
      expect(sql).not.to.include('submission_feature_closure');
      expect(bindings).to.eql([7]);
    });

    it("lists the distinct feature types of an upload's features at any lifecycle stage", async () => {
      const { connection, queries } = captureKnex();

      await new SubmissionRepository(connection).getSubmissionUploadFeatureTypes(7, 'upload-id');

      const { sql, bindings } = queries[0];
      expect(sql).to.include('select distinct "feature_type_name"');
      expect(sql).to.include('"submission_feature"."submission_upload_id" = ?');
      expect(sql).not.to.include('record_effective_date');
      expect(sql).not.to.include('team_member');
      expect(sql).not.to.include('security');
      expect(sql).not.to.include('policy');
      expect(sql).not.to.include('submission_feature_closure');
      expect(bindings).to.eql([7, 'upload-id']);
    });
  });

  describe('updateSubmissionFeatureParent', () => {
    it('should update the parent submission feature id successfully', async () => {
      const mockQueryResponse: QueryResult<never> = {
        rowCount: 1,
        rows: [],
        command: '',
        oid: 0,
        fields: []
      };

      const sqlStub = sinon.stub().resolves(mockQueryResponse);
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      await submissionRepository.updateSubmissionFeatureParent(10, 5);

      expect(sqlStub).to.have.been.calledOnce;
    });
  });

  describe('updateSubmissionFeatureParents', () => {
    it('should bulk update parent submission feature ids scoped by submission_upload_id', async () => {
      const sqlStub = sinon.stub().resolves({ rowCount: 2, rows: [] });
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      await submissionRepository.updateSubmissionFeatureParents('123e4567-e89b-12d3-a456-426614174000', [
        { submission_feature_id: 10, parent_submission_feature_id: 5 },
        { submission_feature_id: 11, parent_submission_feature_id: 5 }
      ]);

      expect(sqlStub).to.have.been.calledOnce;
      const calledSql = sqlStub.args[0][0];
      expect(calledSql.text).to.include('FROM unnest');
      expect(calledSql.text).to.include('sf.submission_upload_id');
    });

    it('should not execute SQL when pairs array is empty', async () => {
      const sqlStub = sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      await submissionRepository.updateSubmissionFeatureParents('123e4567-e89b-12d3-a456-426614174000', []);

      expect(sqlStub).not.to.have.been.called;
    });
  });

  describe('deleteSubmissionFeatureRelationshipsBySubmissionUploadId', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('should delete relationship rows for features belonging to submission upload', async () => {
      const mockQueryResponse: QueryResult<never> = {
        rowCount: 5,
        rows: [],
        command: '',
        oid: 0,
        fields: []
      };

      const sqlStub = sinon.stub().resolves(mockQueryResponse);
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });

      const submissionRepository = new SubmissionRepository(mockDBConnection);

      await submissionRepository.deleteSubmissionFeatureRelationshipsBySubmissionUploadId(
        '123e4567-e89b-12d3-a456-426614174000'
      );

      expect(sqlStub).to.have.been.calledOnce;
      const calledSql = sqlStub.args[0][0];
      expect(calledSql.text).to.include('submission_feature_feature');
      expect(calledSql.text).to.include('submission_upload_id');
    });
  });

  describe('team membership authorization guards', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('getSubmissionsByUserId should use active submission-team membership', async () => {
      const knexStub = sinon.stub().callsFake(async (query: any) => {
        const sql = query.toSQL().sql.toLowerCase();
        expect(sql).to.include('inner join "team" as "t"');
        expect(sql).to.include('inner join "submission" as "s"');
        expect(sql).to.include('"s"."team_id" = "tm"."team_id"');
        expect(sql).to.not.include('submission_upload');
        expect(sql).to.not.include('submission_team');
        expect(sql).to.include('left join "submission_feature" as "sf"');
        expect(sql).to.include('"sf"."submission_id" = "s"."submission_id"');
        expect(sql).to.include('record_effective_date <= now()');
        expect(sql).to.include('record_end_date is null');
        expect(sql).to.not.include('parent_submission_feature_id');
        expect(sql).to.not.include('feature_type');
        expect(sql).to.include('"t"."record_end_date" is null');
        return { rowCount: 0, rows: [] } as any as Promise<QueryResult<any>>;
      });
      const mockDBConnection = getMockDBConnection({ knex: knexStub });
      const submissionRepository = new SubmissionRepository(mockDBConnection);

      await submissionRepository.getSubmissionsByUserId(1, { page: 1, limit: 10 });

      expect(knexStub).to.have.been.calledOnce;
    });

    it('getSubmissionsByUserIdCount should use active submission-team membership', async () => {
      const sqlStub = sinon.stub().resolves({ rowCount: 1, rows: [{ count: 0 }] } as QueryResult<any>);
      const mockDBConnection = getMockDBConnection({ sql: sqlStub });
      const submissionRepository = new SubmissionRepository(mockDBConnection);

      await submissionRepository.getSubmissionsByUserIdCount(1);

      expect(sqlStub).to.have.been.calledOnce;
      const sqlText = sqlStub.firstCall.args[0].text.toLowerCase();
      expect(sqlText).to.include('inner join team t');
      expect(sqlText).to.include('inner join submission s');
      expect(sqlText).to.include('s.team_id = tm.team_id');
      expect(sqlText).to.not.include('submission_upload');
      expect(sqlText).to.not.include('submission_team');
      expect(sqlText).to.include('and t.record_end_date is null');
    });
  });
});
