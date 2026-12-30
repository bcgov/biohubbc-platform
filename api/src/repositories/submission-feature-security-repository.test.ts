import chai, { expect } from 'chai';
import { describe } from 'mocha';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { FEATURE_PROPERTY_TYPE } from '../models/feature-property';
import { SubmissionFeatureSecurityRepository } from './submission-feature-security-repository';

chai.use(sinonChai);

/**
 * Build a normalized single-predicate string equality expression.
 *
 * @param {string} value Value the predicate compares against.
 * @returns {NormalizedExpressionTree} Normalized expression tree.
 */
function equalsExpression(value: string): NormalizedExpressionTree {
  return {
    type: 'expression',
    operator: 'AND',
    clauses: [
      {
        type: 'predicate',
        feature_property_id: 5,
        blueprint_feature_type_property_id: null,
        operator: 'Equals',
        value,
        feature_property_type_id: 1,
        feature_property_type_name: FEATURE_PROPERTY_TYPE.STRING,
        internal_predicate: { type: 'string', operator: 'Equals', value }
      }
    ]
  };
}

describe('SubmissionFeatureSecurityRepository', () => {
  describe('insertScreenedSubmissionFeatureSecurity', () => {
    afterEach(() => sinon.restore());

    it('returns zero counts without querying when no rule is screened', async () => {
      const knex = sinon.stub();
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      const result = await repository.insertScreenedSubmissionFeatureSecurity({
        submissionId: 1,
        submissionUploadId: 'upload-id',
        rules: [],
        submissionUploadSecurityId: 9001
      });

      expect(result).to.eql({ matched_feature_count: 0, inserted_count: 0 });
      expect(knex).not.to.have.been.called;
    });

    it('evaluates every rule over the upload in one statement and attributes rows and bitmaps to the event', async () => {
      const knex = sinon.stub().resolves({ rows: [{ matched_feature_count: 4, inserted_count: 3 }], rowCount: 1 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      const result = await repository.insertScreenedSubmissionFeatureSecurity({
        submissionId: 1,
        submissionUploadId: 'upload-id',
        rules: [
          { securityRuleId: 1101, expression: equalsExpression('first') },
          { securityRuleId: 1102, expression: equalsExpression('second') }
        ],
        submissionUploadSecurityId: 9001
      });

      expect(knex).to.have.been.calledOnce;
      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expect(sql.match(/\) AS anchor_sf/g)).to.have.lengthOf(2);
      expect(sql).to.include('union all');
      expect(sql).to.include('ON CONFLICT (submission_feature_id, security_rule_id)');
      expect(sql).to.include('submission_upload_security_id = EXCLUDED.submission_upload_security_id');
      expect(sql).to.include('submission_upload_review_id = NULL');
      expect(sql).to.include('count(DISTINCT submission_feature_id) FROM matches');
      expect(sql).not.to.include('submission_feature_closure');
      expect(sql).to.include('(SELECT count(*) FROM inserted)::integer AS inserted_count');
      expect(bindings.filter((binding: unknown) => binding === 1101 || binding === 1102)).to.eql([1101, 1102]);
      // The bitmaps are built from the returned rows, not from a second read of the rows table.
      expect(sql).to.include(
        'RETURNING submission_feature_id, security_rule_id, record_effective_date, record_end_date'
      );
      expect(sql.match(/submission_feature_security\b(?!\.)/g)).to.have.lengthOf(1);
      expect(sql).to.include('rb_build_agg(inserted.submission_feature_id)');
      // Other sources' rows of the rule lose the ids that now belong to the event.
      expect(sql).to.match(/other\.submission_upload_security_id IS DISTINCT FROM \$\d+::integer/);
      expect(sql).to.include('rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))');
      expect(sql).to.include(
        'ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)'
      );
      expect(sql).to.include('rb_runoptimize(rb_or(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids))');
      expect(sql).to.include('WHERE NOT rb_contains(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)');
      // The row insert's event, then upload and event for the move, then for the upsert.
      expect(bindings.slice(-5)).to.eql([9001, 'upload-id', 9001, 'upload-id', 9001]);
      expect(result).to.eql({ matched_feature_count: 4, inserted_count: 3 });
    });
  });

  describe('predecessor security copy', () => {
    afterEach(() => sinon.restore());

    it('preserves live predecessor provenance and expiry without changing existing assignments, and writes the copied rows to the successor bitmaps', async () => {
      const sql = sinon.stub().resolves({ rows: [], rowCount: 1 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      await repository.copySubmissionFeatureSecurityToSuccessors('upload-id');

      const statement = sql.firstCall.args[0];
      const text = statement.text as string;
      expect(text).to.include('predecessor_security.submission_feature_id = incoming.baseline_submission_feature_id');
      expect(text).to.include('incoming.reconciliation IS NOT NULL');
      expect(text).to.include('predecessor_security.submission_upload_review_id');
      expect(text).to.include('predecessor_security.record_effective_date <= now()');
      expect(text).not.to.include('predecessor_security.status');
      expect(text).to.include('predecessor_security.submission_upload_security_id');
      expect(text).to.include('record_effective_date, record_end_date)');
      expect(text).to.match(/now\(\),\s+predecessor_security\.record_end_date\s+FROM/);
      expect(text).to.include('ON CONFLICT (submission_feature_id, security_rule_id) DO NOTHING');
      expect(text).not.to.include('submission_feature_closure');
      // The bitmaps are built from the copied rows only, per rule and source.
      expect(text).to.match(
        /DO NOTHING\s+-- [^\n]+\s+RETURNING\s+submission_feature_id,\s+security_rule_id,\s+submission_upload_review_id,\s+submission_upload_security_id,\s+record_effective_date,\s+record_end_date\s+\)/
      );
      expect(text).to.include('rb_runoptimize(rb_build_agg(copied.submission_feature_id))');
      expect(text).to.include(
        'GROUP BY copied.security_rule_id, copied.submission_upload_review_id, copied.submission_upload_security_id'
      );
      expect(text).to.include(
        'ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)'
      );
      expect(text).to.include('rb_runoptimize(rb_or(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids))');
      expect(text).to.include('WHERE NOT rb_contains(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)');
      // One statement: the successor upload selects the rows and keys the bitmaps.
      expect(sql).to.have.been.calledOnce;
      expect(statement.values).to.eql(['upload-id', 'upload-id']);
    });
  });

  describe('insertSubmissionFeatureSecurity', () => {
    afterEach(() => sinon.restore());

    it('writes the rows and the review bitmaps in one statement, fed by the rows it inserted or reactivated', async () => {
      const knex = sinon.stub().resolves({ rows: [], rowCount: 1 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      await repository.insertSubmissionFeatureSecurity({
        submissionId: 1,
        submissionUploadId: 'upload-id',
        featureScope: { submissionFeatureIds: [11, 12] },
        securityRuleIds: [1101, 1102],
        submissionUploadReviewId: 'review-id'
      });

      expect(knex).to.have.been.calledOnce;
      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      // The selection is evaluated once, over current features only.
      expect(sql.match(/from "submission_feature"/g)).to.have.lengthOf(1);
      expect(sql).to.include('"record_end_date" is null');
      expect(sql).to.include('ON CONFLICT (submission_feature_id, security_rule_id)');
      expect(sql).to.include(
        'RETURNING submission_feature_id, security_rule_id, record_effective_date, record_end_date'
      );
      // The bitmaps are built from the returned rows, not from a second read of the rows table.
      expect(sql.match(/submission_feature_security\b(?!\.)/g)).to.have.lengthOf(1);
      expect(sql).to.include('rb_build_agg(inserted.submission_feature_id)');
      // Other sources' rows of the rule lose the ids that now belong to the review.
      expect(sql).to.match(/other\.submission_upload_review_id IS DISTINCT FROM \$\d+::uuid/);
      expect(sql).to.include('rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))');
      expect(sql).to.include(
        'ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)'
      );
      expect(sql).to.include('rb_runoptimize(rb_or(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids))');
      expect(sql).to.include('WHERE NOT rb_contains(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)');
      expect(bindings).to.eql([
        'review-id',
        1,
        'upload-id',
        11,
        12,
        [1101, 1102],
        'upload-id',
        'review-id',
        'upload-id',
        'review-id'
      ]);
    });
  });

  describe('assignment deletes', () => {
    afterEach(() => sinon.restore());

    const input = { submissionId: 1, submissionUploadId: 'upload-id', featureScope: {} };

    /**
     * Assert the statement subtracts the deleted rows' features from the upload's bitmaps, per rule.
     *
     * @param {string} sql Native SQL of the statement.
     */
    function expectBitmapSubtractOfDeletedRows(sql: string): void {
      expect(sql.match(/from "submission_feature"/g)).to.have.lengthOf(1);
      expect(sql).to.include('DELETE FROM submission_feature_security');
      expect(sql).to.include('RETURNING submission_feature_id, security_rule_id');
      expect(sql).to.include('rb_build_agg(deleted.submission_feature_id)');
      expect(sql).to.include('GROUP BY deleted.security_rule_id');
      expect(sql).to.include('rb_runoptimize(rb_andnot(t.assigned_feature_ids, gone.feature_ids))');
      expect(sql).to.include('t.security_rule_id = gone.security_rule_id');
      expect(sql).to.include('rb_intersect(t.assigned_feature_ids, gone.feature_ids)');
      // Every source's row of the rule loses the ids.
      expect(sql).not.to.include('submission_upload_review_id');
      expect(sql).not.to.include('rb_contains');
    }

    it('deleteSubmissionFeatureSecurityRules deletes the requested rules and subtracts them in one statement', async () => {
      const knex = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      await repository.deleteSubmissionFeatureSecurityRules({ ...input, securityRuleIds: [1101] });

      expect(knex).to.have.been.calledOnce;
      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expectBitmapSubtractOfDeletedRows(sql);
      expect(sql).to.match(/security_rule_id = ANY\(\$\d+::integer\[\]\)/);
      expect(bindings).to.eql([1, 'upload-id', [1101], 'upload-id']);
    });

    it('deleteSubmissionFeatureSecurityRules binds an empty rule list as an empty array, which matches no row', async () => {
      const knex = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      await repository.deleteSubmissionFeatureSecurityRules({ ...input, securityRuleIds: [] });

      expect(knex.firstCall.args[0].toSQL().toNative().bindings).to.eql([1, 'upload-id', [], 'upload-id']);
    });

    it('deleteSubmissionFeatureSecurity deletes every rule of the selection and subtracts them in one statement', async () => {
      const knex = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      await repository.deleteSubmissionFeatureSecurity(input);

      expect(knex).to.have.been.calledOnce;
      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expectBitmapSubtractOfDeletedRows(sql);
      expect(sql).not.to.include('ANY(');
      expect(bindings).to.eql([1, 'upload-id', 'upload-id']);
    });
  });

  describe('deleteEmptySubmissionUploadSecurityAssignments', () => {
    afterEach(() => sinon.restore());

    it('deletes only the empty bitmap rows of the upload', async () => {
      const sql = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      await repository.deleteEmptySubmissionUploadSecurityAssignments('upload-id');

      const statement = sql.firstCall.args[0];
      expect(statement.text).to.include('DELETE FROM submission_upload_security_assignment');
      expect(statement.text).to.include('rb_is_empty(assigned_feature_ids)');
      expect(statement.values).to.eql(['upload-id']);
    });
  });

  describe('getSubmissionFeatureSecurities', () => {
    it('should succeed with valid data', async () => {
      const mockQueryResponse = {
        rowCount: 1,
        rows: [
          {
            submission_feature_security_id: 1,
            submission_feature_id: 1,
            security_rule_id: 1,
            record_effective_date: '',
            record_end_date: null,
            create_date: 1,
            create_user: 1,
            update_date: 1,
            update_user: 1,
            revision_count: 1
          },
          {
            submission_feature_security_id: 2,
            submission_feature_id: 1,
            security_rule_id: 2,
            record_effective_date: '',
            record_end_date: null,
            create_date: 1,
            create_user: 1,
            update_date: 1,
            update_user: 1,
            revision_count: 1
          },
          {
            submission_feature_security_id: 3,
            submission_feature_id: 2,
            security_rule_id: 1,
            record_effective_date: '',
            record_end_date: null,
            create_date: 1,
            create_user: 1,
            update_date: 1,
            update_user: 1,
            revision_count: 1
          }
        ]
      } as any as Promise<QueryResult<any>>;

      const mockDBConnection = getMockDBConnection({
        knex: () => mockQueryResponse
      });

      const repo = new SubmissionFeatureSecurityRepository(mockDBConnection);
      const response = await repo.getSubmissionFeatureSecurities([1, 2]);
      expect(response).to.have.lengthOf(3);
    });
  });
});
