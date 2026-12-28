import { expect } from 'chai';
import sinon from 'sinon';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { ApiExecuteSQLError } from '../errors/api-error';
import { isSecurityAssignmentActive, isSubmissionFeatureCurrent, isSubmissionFeaturePublished } from './sql-fragments';
import { SubmissionFeatureRepository } from './submission-feature-repository';

describe('SubmissionFeatureRepository feature lookup', () => {
  afterEach(() => sinon.restore());

  it('scopes a review feature by submission, upload, and feature IDs without requiring publication', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([{}], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    await repository.getSubmissionUploadFeature(16, '11111111-1111-4111-8111-111111111111', 12);

    const statement = sql.firstCall.args[0];
    expect(statement.text).to.include('sf.submission_feature_id =');
    expect(statement.text).to.include('sf.submission_id =');
    expect(statement.text).to.include('sf.submission_upload_id =');
    expect(statement.text).to.include('sf.create_date');
    expect(statement.text).to.include('sf.successor_submission_feature_id');
    expect(statement.text).to.include('c.client_id AS contributor_name');
    expect(statement.text).to.include('c.contributor_id = s.contributor_id');
    expect(statement.text).not.to.include('sf.record_effective_date');
    expect(statement.text).to.include('terminal.terminal_submission_feature_id');
    expect(statement.text).to.include('parent.submission_upload_id = sf.submission_upload_id');
    // Reasons come from the active assignment rows of the upload that name a feature on the upload-local walk, under
    // rules and categories that are not ended.
    expect(statement.text).to.include('assignment.submission_upload_id = ancestry.submission_upload_id');
    expect(statement.text).to.include(isSecurityAssignmentActive('assignment'));
    expect(statement.text).to.include('rb_contains(assignment.assigned_feature_ids, ancestry.submission_feature_id)');
    expect(statement.text).to.include('sr.record_end_date IS NULL');
    expect(statement.text).to.include('sc.record_end_date IS NULL');
    expect(statement.text).to.not.include('submission_feature_security');
    expect(statement.values).to.eql([12, 16, '11111111-1111-4111-8111-111111111111']);
  });

  it('counts every upload-owned feature that has ever been published', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([{ count: 2 }], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    expect(
      await repository.getActivatedSubmissionFeatureCountBySubmissionUploadId('550e8400-e29b-41d4-a716-446655440000')
    ).to.equal(2);
    const text = sql.firstCall.args[0].text as string;
    expect(text).to.include('record_effective_date IS NOT NULL');
    expect(text).to.not.include('record_end_date IS NULL');
  });

  it('counts every published feature across a submission', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([{ count: 3 }], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    expect(await repository.getActivatedSubmissionFeatureCountBySubmissionId(9)).to.equal(3);
    const text = sql.firstCall.args[0].text as string;
    expect(text).to.include('sf.submission_id =');
    expect(text).to.include('JOIN submission_upload');
    expect(text).to.include('su.record_end_date IS NULL');
  });

  it("reads only a published feature's submission ID", async () => {
    const sql = sinon.stub().resolves(mockQueryResult([{ submission_id: 2 }], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    expect(await repository.getSubmissionIdBySubmissionFeatureId(1)).to.eql({ submission_id: 2 });

    const statement = sql.firstCall.args[0];
    expect(statement.text).to.include(isSubmissionFeaturePublished('sf'));
    expect(statement.text).not.to.include('WITH RECURSIVE');
    expect(statement.values).to.eql([1]);
  });

  it("finds a feature's type name at any lifecycle stage, casting the id as the URN trigger does", async () => {
    // Verifies: the read joins the feature's type, has no lifecycle filter, and casts the URN part's text
    const sql = sinon.stub().resolves(mockQueryResult([{ feature_type_name: 'survey' }], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    expect(await repository.findSubmissionFeatureTypeName('7')).to.eql({ feature_type_name: 'survey' });

    const statement = sql.firstCall.args[0];
    expect(statement.text).to.include('JOIN feature_type ft');
    expect(statement.text).to.include('::integer');
    expect(statement.text).not.to.include(isSubmissionFeaturePublished('sf'));
    expect(statement.text).not.to.include(isSubmissionFeatureCurrent('sf'));
    expect(statement.values).to.eql(['7']);
  });

  it('returns null for the type name of a feature that does not exist', async () => {
    // Verifies: find* maps an empty result to null
    const sql = sinon.stub().resolves(mockQueryResult([], 0));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    expect(await repository.findSubmissionFeatureTypeName('7')).to.be.null;
  });

  it('rejects the submission ID read of a missing or unpublished feature', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([], 0));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    try {
      await repository.getSubmissionIdBySubmissionFeatureId(1);
      expect.fail('Expected the read to fail');
    } catch (error_) {
      expect(error_).to.be.instanceOf(ApiExecuteSQLError);
    }
  });

  it('resolves a feature id when it has been published', async () => {
    const row = {
      submission_feature_id: 1,
      uuid: 'uuid',
      urn: 'urn',
      create_date: '2026-01-02T12:00:00.000Z',
      submission_id: 2,
      feature_type_id: 3,
      source_id: 'A',
      feature_type_name: 'survey',
      submission_name: 'Submission',
      contributor_name: 'SIMS',
      secured: false,
      security_reasons: []
    };
    const sql = sinon.stub().resolves(mockQueryResult([row], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    expect(await repository.getSubmissionFeatureById(1)).to.eql(row);
    const text = sql.firstCall.args[0].text as string;
    expect(text).to.include(isSubmissionFeaturePublished('sf'));
    expect(text).to.include('WITH RECURSIVE successor_chain');
    expect(text.match(/WITH RECURSIVE successor_chain/g) || []).to.have.lengthOf(1);
    expect(text).to.include('terminal.terminal_submission_feature_id');
    expect(text).to.include('c.client_id as contributor_name');
    expect(text).to.include('c.contributor_id = s.contributor_id');
    expect(text).to.include('successor.submission_id = chain.submission_id');
    expect(text).to.include('WITH RECURSIVE historical_ancestry');
    expect(text).to.include(`NOT COALESCE((${isSubmissionFeatureCurrent('sf')}), false)`);
    expect(text).to.include('parent.parent_submission_feature_id');
    // A feature on the historical walk is looked up in the active assignment rows of its own upload.
    expect(text).to.include('assignment.submission_upload_id = ancestry.submission_upload_id');
    expect(text).to.include('rb_contains(assignment.assigned_feature_ids, ancestry.submission_feature_id)');
    expect(text).to.not.include('sf.record_end_date <= assignment.record_end_date');
    expect(text).to.not.include('assignment.record_effective_date <= sf.record_end_date');
    expect(text).to.include(isSecurityAssignmentActive('assignment'));
    expect(text).to.not.include('submission_feature_security');
    expect(text).to.not.include('submission_feature sf_sec');
    expect(text).to.not.match(/\bsf\.data\b/);
  });
});

describe('SubmissionFeatureRepository.getSubmissionFeatureBySubmissionId', () => {
  const row = {
    submission_feature_id: 20,
    uuid: '11111111-1111-1111-1111-111111111111',
    urn: 'urn:7:observation:20',
    create_date: '2026-01-01',
    submission_id: 7,
    feature_type_id: 3,
    source_id: null,
    successor_submission_feature_id: null,
    terminal_submission_feature_id: null,
    feature_type_name: 'observation',
    contributor_name: 'contributor',
    secured: false,
    security_reasons: []
  };

  it('reads the feature within the submission at any lifecycle stage', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([row], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    expect(await repository.getSubmissionFeatureBySubmissionId(7, 20)).to.eql(row);

    const { text, values } = sql.firstCall.args[0];
    expect(text).to.include('LEFT JOIN LATERAL');
    expect(text).to.include('sf.submission_id =');
    expect(text).not.to.include(isSubmissionFeaturePublished('sf') + ';');
    expect(values).to.include.members([20, 7]);
  });

  it('throws not found when the submission has no such feature', async () => {
    const repository = new SubmissionFeatureRepository(
      getMockDBConnection({ sql: sinon.stub().resolves(mockQueryResult([], 0)) })
    );

    try {
      await repository.getSubmissionFeatureBySubmissionId(7, 99);
      expect.fail('Expected not found');
    } catch (error_) {
      expect((error_ as Error).message).to.equal('Submission feature not found');
    }
  });

  it('keeps the public read limited to published features that resolve to a current feature', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([row], 1));
    const repository = new SubmissionFeatureRepository(getMockDBConnection({ sql }));

    await repository.getSubmissionFeatureById(20);

    const { text } = sql.firstCall.args[0];
    expect(text).not.to.include('LEFT JOIN LATERAL');
    expect(text).to.include(`AND ${isSubmissionFeaturePublished('sf')};`);
  });

  it('declares the active security coverage that the secured flag of a current feature reads', async () => {
    for (const read of [
      (repository: SubmissionFeatureRepository) => repository.getSubmissionFeatureById(20),
      (repository: SubmissionFeatureRepository) => repository.getSubmissionFeatureBySubmissionId(7, 20)
    ]) {
      const sql = sinon.stub().resolves(mockQueryResult([row], 1));

      await read(new SubmissionFeatureRepository(getMockDBConnection({ sql })));

      const { text } = sql.firstCall.args[0];
      expect(text).to.match(
        /^\s*WITH active_security_coverage AS MATERIALIZED \(\s*SELECT rb_or_agg\(active_coverage\.coverage_feature_ids\) AS feature_ids\s+FROM submission_upload_security_assignment active_coverage\s+WHERE \(active_coverage\.record_effective_date <= now\(\) AND \(active_coverage\.record_end_date IS NULL OR now\(\) < active_coverage\.record_end_date\)\)\s*\)\s*SELECT/
      );
      expect(text).to.include(
        'rb_contains((SELECT feature_ids FROM active_security_coverage), terminal.terminal_submission_feature_id)'
      );
    }
  });

  it('reads the security reasons of a current feature from the coverage of its submission, not the security rows', async () => {
    for (const read of [
      (repository: SubmissionFeatureRepository) => repository.getSubmissionFeatureById(20),
      (repository: SubmissionFeatureRepository) => repository.getSubmissionFeatureBySubmissionId(7, 20)
    ]) {
      const sql = sinon.stub().resolves(mockQueryResult([row], 1));

      await read(new SubmissionFeatureRepository(getMockDBConnection({ sql })));

      const { text } = sql.firstCall.args[0];
      const currentReasons = text.slice(text.indexOf('END AS secured'), text.indexOf('END AS security_reasons'));
      expect(currentReasons).to.include('reason_upload.submission_id = sf.submission_id');
      expect(currentReasons).to.include(
        'rb_contains(reason_assignment.coverage_feature_ids, terminal.terminal_submission_feature_id)'
      );
      expect(currentReasons).to.include(
        '(reason_assignment.record_effective_date <= now() AND (reason_assignment.record_end_date IS NULL OR now() < reason_assignment.record_end_date))'
      );
      expect(currentReasons).to.not.include('submission_feature_security');
      expect(currentReasons).to.not.include('submission_feature_closure');
    }
  });
});

describe('SubmissionFeatureRepository feature lists', () => {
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

    await new SubmissionFeatureRepository(connection).getSubmissionFeatures(7, { lifecycle: 'current' });

    const { sql, bindings } = queries[0];
    expect(sql).to.include('"submission_feature"."submission_id" = ?');
    expect(sql).to.include('submission_feature.record_effective_date <= now()');
    expect(sql).to.include('submission_feature.successor_submission_feature_id IS NULL');
    expect(sql).not.to.include('team_member');
    expect(bindings).to.include.members([7]);
  });

  it('lists only superseded or ended published features for the superseded lifecycle', async () => {
    const { connection, queries } = captureKnex();

    await new SubmissionFeatureRepository(connection).getSubmissionFeatures(7, { lifecycle: 'superseded' });

    expect(queries[0].sql).to.include('submission_feature.record_effective_date <= now()');
    expect(queries[0].sql).to.include('NOT (submission_feature.record_effective_date <= now() AND');
  });

  it('lists every published feature for the all lifecycle', async () => {
    const { connection, queries } = captureKnex();

    await new SubmissionFeatureRepository(connection).getSubmissionFeatures(7, { lifecycle: 'all' });

    expect(queries[0].sql).to.include('submission_feature.record_effective_date <= now()');
    expect(queries[0].sql).not.to.include('successor_submission_feature_id IS NULL');
  });

  it('counts with the same lifecycle predicates', async () => {
    const { connection, queries } = captureKnex([{ count: 42 }]);

    const count = await new SubmissionFeatureRepository(connection).getSubmissionFeaturesCount(7, {
      lifecycle: 'current'
    });

    expect(count).to.equal(42);
    expect(queries[0].sql).to.include('submission_feature.successor_submission_feature_id IS NULL');
    expect(queries[0].sql).not.to.include('team_member');
    expect(queries[0].bindings).to.include.members([7]);
  });

  it("lists an upload's features at any lifecycle stage without reading the closure", async () => {
    const { connection, queries } = captureKnex();

    await new SubmissionFeatureRepository(connection).getSubmissionUploadFeatures(7, 'upload-id', {});

    const { sql, bindings } = queries[0];
    expect(sql).to.include('"submission_feature"."submission_upload_id" = ?');
    expect(sql).not.to.include('team_member');
    expect(sql).not.to.include('record_effective_date');
    expect(sql).not.to.include('submission_feature_closure');
    expect(bindings).to.include.members([7, 'upload-id']);
  });

  it('orders pages by the requested sort, then by feature ID', async () => {
    const { connection, queries } = captureKnex();
    const repository = new SubmissionFeatureRepository(connection);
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
    const repository = new SubmissionFeatureRepository(connection);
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

    const count = await new SubmissionFeatureRepository(connection).getSubmissionUploadFeaturesCount(
      7,
      'upload-id',
      {}
    );

    expect(count).to.equal(3);
    expect(queries[0].sql).not.to.include('submission_feature_closure');
    expect(queries[0].bindings).to.include.members([7, 'upload-id']);
  });

  it('applies no feature type predicate when none is requested', async () => {
    const { connection, queries } = captureKnex([{ count: 0 }]);
    const repository = new SubmissionFeatureRepository(connection);

    await repository.getSubmissionFeatures(7, { lifecycle: 'current' });
    await repository.getSubmissionUploadFeatures(7, 'upload-id', {});

    for (const { sql } of queries) {
      expect(sql).not.to.include('"feature_type"."name" = ?');
    }
  });

  it('limits each page and its count to the requested feature type', async () => {
    const { connection, queries } = captureKnex([{ count: 0 }]);
    const repository = new SubmissionFeatureRepository(connection);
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

    const featureTypes = await new SubmissionFeatureRepository(connection).getSubmissionFeatureTypes(7, {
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

    await new SubmissionFeatureRepository(connection).getSubmissionUploadFeatureTypes(7, 'upload-id');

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
