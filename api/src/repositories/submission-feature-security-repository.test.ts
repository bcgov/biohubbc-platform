import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { FEATURE_PROPERTY_TYPE } from '../models/feature-property';
import { isSubmissionFeatureCurrent } from './sql-fragments';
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

/** The `ON CONFLICT` clause a writer statement ends its assignment bitmap upsert with, to the end of the statement. */
function bitmapMergeClause(sql: string): string {
  return sql.slice(
    sql.indexOf(
      'ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)'
    )
  );
}

/**
 * Assert the statement writes one per-feature row for each feature a bitmap row gains, guarded by the refusal, and
 * rewrites the row a feature already has for the rule to the proposed source and dates.
 *
 * @param {string} sql Native SQL of the statement.
 * @param {string} gained SQL expression of the bitmap of gained features.
 */
function expectFeatureRowsWrittenFor(sql: string, gained: string): void {
  expect(sql).to.include('INSERT INTO submission_feature_security AS feature_row (');
  expect(sql).to.include(`CROSS JOIN LATERAL rb_iterate(${gained}) AS feature(submission_feature_id)`);
  // The dates of the bitmap row the feature joins: its own when it exists, else from today.
  expect(sql).to.include('COALESCE(target.record_effective_date, now()::date)');
  // One row per feature and rule, whatever the source.
  expect(sql).to.include('ON CONFLICT (submission_feature_id, security_rule_id)');
  expect(sql).to.include('submission_upload_review_id = EXCLUDED.submission_upload_review_id');
  expect(sql).to.include('submission_upload_security_id = EXCLUDED.submission_upload_security_id');
  expect(sql).to.include('record_effective_date = EXCLUDED.record_effective_date');
  expect(sql).to.include('record_end_date = EXCLUDED.record_end_date');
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

      expect(result).to.eql({ matched_feature_count: 0, inserted_count: 0, refused_rule_ids: [] });
      expect(knex).not.to.have.been.called;
    });

    it('evaluates every rule over the upload in one statement and writes the event bitmaps and their rows', async () => {
      const knex = sinon
        .stub()
        .resolves({ rows: [{ matched_feature_count: 4, inserted_count: 3, refused_rule_ids: [] }], rowCount: 1 });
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
      expect(sql).not.to.include('submission_feature_closure');
      expect(bindings.filter((binding: unknown) => binding === 1101 || binding === 1102)).to.eql([1101, 1102]);
      // Each rule's matches are one bitmap, and what an active row of the upload holds is subtracted from it.
      expect(sql).to.include('rb_build_agg(matches.submission_feature_id)');
      expect(sql).to.include('GROUP BY matches.security_rule_id');
      expect(sql).to.include('SELECT rb_or_agg(active.assigned_feature_ids)');
      expect(sql).to.include('active.security_rule_id = selected.security_rule_id');
      expect(sql).to.include('(active.record_effective_date <= now()');
      expect(sql).to.include('WHERE NOT rb_is_empty(candidate.feature_ids)');
      // No stored bitmap is probed per feature.
      expect(
        sql.replace(/WHERE NOT rb_contains\(t\.assigned_feature_ids, EXCLUDED\.assigned_feature_ids\)/, '')
      ).not.to.include('rb_contains');
      // The counts come from the bitmaps: distinct matched features, and the pairs newly assigned.
      expect(sql).to.include('rb_cardinality(rb_or_agg(selected.feature_ids))');
      expect(sql).to.include('sum(rb_cardinality(own.feature_ids))');
      // Other sources' rows of the rule lose the ids that now belong to the event.
      expect(sql).to.match(/other\.submission_upload_security_id IS DISTINCT FROM \$\d+::integer/);
      expect(sql).to.include('rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))');
      expect(sql).to.include(
        'ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)'
      );
      expect(sql).to.include('rb_runoptimize(rb_or(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids))');
      expect(sql).to.include('WHERE NOT rb_contains(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)');
      // A bitmap row's dates are never changed: a row of the event that is not open refuses the whole write.
      expect(bitmapMergeClause(sql)).not.to.match(/record_(effective|end)_date\s*=/);
      expect(sql).to.include('NOT (target.record_effective_date <= now() AND target.record_end_date IS NULL)');
      // The move, the per-feature rows and the upsert are all guarded by the refusal.
      expect(sql.match(/NOT EXISTS \(SELECT 1 FROM refused\)/g)).to.have.lengthOf(3);
      // The per-feature rows of the features the event's bitmap gains, with the event as their source.
      expectFeatureRowsWrittenFor(sql, 'own.feature_ids');
      expect(sql).to.match(
        /target\.submission_upload_review_id IS NULL\s+AND target\.submission_upload_security_id = \$\d+::integer\s+WHERE NOT EXISTS/
      );
      // The upload for the active rows, then upload and event for the refusal and the move, the event and then
      // upload and event for the per-feature rows, and upload and event for the upsert.
      expect(bindings.slice(-10)).to.eql([
        'upload-id',
        'upload-id',
        9001,
        'upload-id',
        9001,
        9001,
        'upload-id',
        9001,
        'upload-id',
        9001
      ]);
      expect(result).to.eql({ matched_feature_count: 4, inserted_count: 3, refused_rule_ids: [] });
    });
  });

  describe('predecessor security copy', () => {
    afterEach(() => sinon.restore());

    it('copies active predecessor assignments to the successor bitmaps and their rows with their source and expiry, skipping what the upload already holds', async () => {
      const sql = sinon.stub().resolves({ rows: [], rowCount: 1 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      await repository.copySubmissionFeatureSecurityToSuccessors('upload-id', 'baseline');

      const statement = sql.firstCall.args[0];
      const text = statement.text as string;
      expect(text).not.to.include('submission_feature_closure');
      // The upload's reconciled, unpublished features and their baselines.
      expect(text).to.include('sf.reconciliation IS NOT NULL');
      expect(text).to.include('sf.record_effective_date IS NULL');
      expect(text).to.include('rb_build_agg(incoming.baseline_submission_feature_id)');
      // Active assignment rows of the submission's other uploads that hold a baseline.
      expect(text).to.include('predecessor_upload.submission_id = successor_upload.submission_id');
      expect(text).to.include('predecessor_upload.submission_upload_id <> successor_upload.submission_upload_id');
      // Judged at the statement's start: the copy waits for the baselines' locks, and the dates are days, so a rule
      // added after midnight must not read as future-dated to a transaction that began before it.
      expect(text).to.include(
        '(assignment.record_effective_date <= statement_timestamp() AND (assignment.record_end_date IS NULL OR statement_timestamp() < assignment.record_end_date))'
      );
      expect(text).to.include('rb_intersect(assignment.assigned_feature_ids, baselines.feature_ids)');
      // Only the intersection is expanded, and joined to the upload's features: no bitmap is probed per feature.
      expect(text).to.include('rb_iterate(predecessor.baseline_feature_ids)');
      expect(text).to.include('incoming.baseline_submission_feature_id = baseline.submission_feature_id');
      expect(
        text.replace(/WHERE NOT rb_contains\(t\.assigned_feature_ids, EXCLUDED\.assigned_feature_ids\)/, '')
      ).not.to.include('rb_contains');
      // What an active row of the upload already holds under the rule is left out. A successor only an ended row
      // holds is copied, and leaves that row.
      expect(text).to.include(
        '(own.record_effective_date <= statement_timestamp() AND (own.record_end_date IS NULL OR statement_timestamp() < own.record_end_date))'
      );
      expect(text).to.include('rb_andnot(mapped.feature_ids, COALESCE(held.feature_ids');
      expect(text).to.include('rb_runoptimize(rb_andnot(other.assigned_feature_ids, gained.feature_ids))');
      expect(text).to.include('AND other.record_end_date <= statement_timestamp()');
      // A row of the upload that holds such a successor from a later date refuses the copy: it is not dropped.
      expect(text).to.include('WHERE scheduled.record_effective_date > statement_timestamp()');
      expect(text).to.include('rb_intersect(scheduled.assigned_feature_ids, gained.feature_ids)');
      // So does a row that holds a baseline from a later date: the copy cannot carry the date.
      expect(text).to.match(
        /UNION ALL\s+(--[^\n]*\n\s*)*SELECT assignment\.security_rule_id[\s\S]+AND assignment\.record_effective_date > statement_timestamp\(\)\s+AND rb_intersect\(assignment\.assigned_feature_ids, baselines\.feature_ids\)\s+UNION ALL/
      );
      expect(text).to.include('WHERE NOT rb_is_empty(missing.feature_ids)');
      // Per rule and source, effective now, with the predecessor rows' one end date.
      expect(text).to.include(
        'GROUP BY missing.security_rule_id, missing.submission_upload_review_id, missing.submission_upload_security_id'
      );
      expect(text).to.include("count(DISTINCT COALESCE(missing.record_end_date, 'infinity'::date)) AS end_date_count");
      // Nothing is written when a row would need two date pairs: several end dates among the predecessor rows, or
      // an existing row of the upload that is future-dated or has another end date.
      expect(text).to.include('WHERE incoming_rows.end_date_count > 1');
      expect(text).to.include('OR target.record_effective_date > statement_timestamp()');
      expect(text).to.include('AND target.record_end_date IS DISTINCT FROM incoming_rows.record_end_date');
      expect(text.match(/NOT EXISTS \(SELECT 1 FROM refused\)/g)).to.have.lengthOf(3);
      expect(bitmapMergeClause(text)).not.to.match(/record_(effective|end)_date\s*=/);
      // The per-feature rows of the features the upload's bitmaps gain, with the source and end date of their
      // predecessor rows.
      expectFeatureRowsWrittenFor(text, 'incoming_rows.feature_ids');
      expect(text).to.match(/SELECT refused\.security_rule_id FROM refused\s*$/);
      expect(text).to.include(
        'ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)'
      );
      expect(text).to.include('rb_runoptimize(rb_or(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids))');
      expect(text).to.include('WHERE NOT rb_contains(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)');
      // One statement, keyed by the successor upload throughout.
      expect(sql).to.have.been.calledOnce;
      expect(statement.values).to.eql(Array(9).fill('upload-id'));
    });

    it('pairs each occurrence with the published feature approval ends when copying from the published features', async () => {
      const sql = sinon.stub().resolves({ rows: [], rowCount: 1 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      await repository.copySubmissionFeatureSecurityToSuccessors('upload-id', 'published');

      const text = sql.firstCall.args[0].text as string;
      // The stored baseline is not read: it can be an occurrence of a waiting upload this one superseded.
      expect(text).not.to.include('sf.baseline_submission_feature_id');
      expect(text).to.include('published.submission_feature_id AS baseline_submission_feature_id');
      expect(text).to.include('published.submission_id = sf.submission_id');
      expect(text).to.include('published.source_id = sf.source_id');
      // The predicate linkReconciledSubmissionFeaturePredecessors ends features by.
      expect(text).to.include(
        'published.record_effective_date <= now() AND (published.record_end_date IS NULL OR now() < published.record_end_date) AND published.successor_submission_feature_id IS NULL'
      );
      expect(text).to.include('sf.reconciliation IS NOT NULL');
      expect(text).to.include('sf.record_effective_date IS NULL');
    });
  });

  describe('getSubmissionFeatureSecurityReplacedState', () => {
    afterEach(() => sinon.restore());

    const UPLOAD_ENDED =
      'NOT EXISTS ( SELECT 1 FROM submission_feature WHERE submission_upload_id = $1::uuid AND record_end_date IS NULL ) AS upload_ended';
    // Replaced at approval: ended, with a successor. Ended with no successor does not count.
    const REPLACED =
      'EXISTS ( SELECT 1 FROM submission_feature WHERE submission_upload_id = $2::uuid AND record_end_date IS NOT NULL AND successor_submission_feature_id IS NOT NULL';

    it('reads whether the upload has no feature left without an end date, and whether a named feature has a successor', async () => {
      const state = { upload_ended: false, selection_replaced: true };
      const sql = sinon.stub().resolves({ rows: [state], rowCount: 1 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      const result = await repository.getSubmissionFeatureSecurityReplacedState('upload-id', [4, 5, 6]);

      const statement = sql.firstCall.args[0];
      const text = (statement.text as string).replace(/\s+/g, ' ');
      expect(text).to.include(UPLOAD_ENDED);
      expect(text).to.include(`${REPLACED} AND submission_feature_id = ANY($3::integer[]) ) AS selection_replaced`);
      expect(statement.values).to.eql(['upload-id', 'upload-id', [4, 5, 6]]);
      expect(result).to.eql(state);
    });

    it('reads whether any feature of the upload has a successor when the request names none', async () => {
      const sql = sinon.stub().resolves({ rows: [{ upload_ended: false, selection_replaced: false }], rowCount: 1 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      await repository.getSubmissionFeatureSecurityReplacedState('upload-id');

      const statement = sql.firstCall.args[0];
      const text = (statement.text as string).replace(/\s+/g, ' ');
      expect(text).to.include(UPLOAD_ENDED);
      // A selection by expression or of the whole upload is taken as the whole upload.
      expect(text).to.include(`${REPLACED} ) AS selection_replaced`);
      expect(text).not.to.include('ANY(');
      expect(statement.values).to.eql(['upload-id', 'upload-id']);
    });
  });

  describe('insertSubmissionFeatureSecurity', () => {
    afterEach(() => sinon.restore());

    it('writes the review bitmaps and their rows, in one statement, from the selection less what an active row holds', async () => {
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
      // The selection is evaluated once, over current features only, into one bitmap.
      expect(sql.match(/from "submission_feature"/g)).to.have.lengthOf(1);
      expect(sql).to.include('"record_end_date" is null');
      expect(sql).to.include('rb_build_agg(features.submission_feature_id)');
      // Per rule, what an active row of the upload holds is subtracted by a set operation.
      expect(sql).to.include('SELECT rb_or_agg(active.assigned_feature_ids)');
      expect(sql).to.include('active.security_rule_id = rules.security_rule_id');
      expect(sql).to.include('(active.record_effective_date <= now()');
      expect(sql).to.include('WHERE NOT rb_is_empty(candidate.feature_ids)');
      expect(
        sql.replace(/WHERE NOT rb_contains\(t\.assigned_feature_ids, EXCLUDED\.assigned_feature_ids\)/, '')
      ).not.to.include('rb_contains');
      // Other sources' rows of the rule lose the ids that now belong to the review.
      expect(sql).to.match(/other\.submission_upload_review_id IS DISTINCT FROM \$\d+::uuid/);
      expect(sql).to.include('rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))');
      expect(sql).to.include(
        'ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)'
      );
      expect(sql).to.include('rb_runoptimize(rb_or(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids))');
      expect(sql).to.include('WHERE NOT rb_contains(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)');
      expect(bindings).to.eql([
        1,
        'upload-id',
        11,
        12,
        'upload-id',
        [1101, 1102],
        'upload-id',
        'review-id',
        'upload-id',
        'review-id',
        'review-id',
        'upload-id',
        'review-id',
        'upload-id',
        'review-id'
      ]);
      // A bitmap row's dates are never changed: a row of the review that is not open refuses the whole write, and
      // the statement returns the refused rules.
      expect(bitmapMergeClause(sql)).not.to.match(/record_(effective|end)_date\s*=/);
      expect(sql).to.include('NOT (target.record_effective_date <= now() AND target.record_end_date IS NULL)');
      // The move, the per-feature rows and the upsert are all guarded by the refusal.
      expect(sql.match(/NOT EXISTS \(SELECT 1 FROM refused\)/g)).to.have.lengthOf(3);
      // The per-feature rows of the features the review's bitmap gains, with the review as their source.
      expectFeatureRowsWrittenFor(sql, 'own.feature_ids');
      expect(sql).to.match(/SELECT refused\.security_rule_id FROM refused\s*$/);
    });
  });

  describe('assignment deletes', () => {
    afterEach(() => sinon.restore());

    const input = { submissionId: 1, submissionUploadId: 'upload-id', featureScope: {} };

    /**
     * Assert the statement subtracts the selection, as one bitmap, from the upload's bitmaps, and deletes the
     * per-feature rows of the same selection.
     *
     * @param {string} sql Native SQL of the statement.
     */
    function expectBitmapSubtractOfSelection(sql: string): void {
      // The selection is evaluated once; the rows are deleted from its bitmap.
      expect(sql.match(/from "submission_feature"/g)).to.have.lengthOf(1);
      expect(sql).to.include('DELETE FROM submission_feature_security feature_row');
      expect(sql).to.include('CROSS JOIN LATERAL rb_iterate(selected.feature_ids) AS feature(submission_feature_id)');
      expect(sql).to.include('WHERE feature_row.submission_feature_id = feature.submission_feature_id');
      expect(sql).to.include('rb_build_agg(features.submission_feature_id)');
      expect(sql).to.include('rb_runoptimize(rb_andnot(t.assigned_feature_ids, selected.feature_ids))');
      expect(sql).to.include('rb_intersect(t.assigned_feature_ids, selected.feature_ids)');
      // Every source's row of the rule loses the ids, whatever its dates.
      expect(sql).not.to.include('submission_upload_review_id');
      expect(sql).not.to.include('record_effective_date');
      expect(sql).not.to.include('rb_contains');
    }

    it('deleteSubmissionFeatureSecurityRules subtracts the selection from the bitmaps of the requested rules in one statement', async () => {
      const knex = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      await repository.deleteSubmissionFeatureSecurityRules({ ...input, securityRuleIds: [1101] });

      expect(knex).to.have.been.calledOnce;
      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expectBitmapSubtractOfSelection(sql);
      expect(sql).to.match(/feature_row\.security_rule_id = ANY\(\$\d+::integer\[\]\)/);
      expect(sql).to.match(/t\.security_rule_id = ANY\(\$\d+::integer\[\]\)/);
      expect(bindings).to.eql([1, 'upload-id', [1101], 'upload-id', [1101]]);
    });

    it('deleteSubmissionFeatureSecurityRules binds an empty rule list as an empty array, which matches no row', async () => {
      const knex = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      await repository.deleteSubmissionFeatureSecurityRules({ ...input, securityRuleIds: [] });

      expect(knex.firstCall.args[0].toSQL().toNative().bindings).to.eql([1, 'upload-id', [], 'upload-id', []]);
    });

    it('deleteSubmissionFeatureSecurity subtracts the selection from the bitmaps of every rule in one statement', async () => {
      const knex = sinon.stub().resolves({ rows: [], rowCount: 0 });
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ knex }));

      await repository.deleteSubmissionFeatureSecurity(input);

      expect(knex).to.have.been.calledOnce;
      const { sql, bindings } = knex.firstCall.args[0].toSQL().toNative();
      expectBitmapSubtractOfSelection(sql);
      expect(sql).not.to.include('ANY(');
      // The caller recomputes the coverage of the rules that lost a feature.
      expect(sql).to.include('RETURNING t.security_rule_id');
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

  describe('lockSecurityCoverage', () => {
    afterEach(() => sinon.restore());

    for (const { mode, lockFunction } of [
      { mode: 'shared', lockFunction: 'pg_advisory_xact_lock_shared(' },
      { mode: 'exclusive', lockFunction: 'pg_advisory_xact_lock(' }
    ] as const) {
      it(`takes the submission's coverage lock in ${mode} mode`, async () => {
        // Verifies: the mode selects the lock function, and both modes use one key

        // Step 1: Create the repository with a mocked connection
        const sql = sinon.stub().resolves(mockQueryResult([], 1));
        const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

        // Step 2: Take the lock
        await repository.lockSecurityCoverage(7, mode);

        // Step 3: Verify the statement and its key
        expect(sql).to.have.been.calledOnce;
        const statement = sql.firstCall.args[0];
        expect(statement.text).to.include(lockFunction);
        expect(statement.values).to.eql(['submission-security-coverage', 7, 5]);
      });
    }
  });

  describe('lockSecurityAssignmentUpload', () => {
    afterEach(() => sinon.restore());

    it("takes the upload's assignment lock, exclusive, in a statement of its own", async () => {
      const sql = sinon.stub().resolves(mockQueryResult([], 1));
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      await repository.lockSecurityAssignmentUpload('upload-id');

      expect(sql).to.have.been.calledOnce;
      const statement = sql.firstCall.args[0];
      expect(statement.text).to.include('pg_advisory_xact_lock(');
      expect(statement.text).not.to.include('pg_advisory_xact_lock_shared');
      // A key of its own: another prefix and seed than the coverage lock.
      expect(statement.values).to.eql(['submission-upload-security-assignment', 'upload-id', 6]);
    });
  });

  describe('updateSecurityCoverage', () => {
    afterEach(() => sinon.restore());

    const uploadFilter = 'r.submission_upload_id = $';
    const ruleFilter = 'r.security_rule_id = ANY($';

    for (const { name, changed, filters, values } of [
      { name: 'every row of the submission by default', changed: undefined, filters: [], values: [7, 7] },
      {
        name: "one upload's rows",
        changed: { submissionUploadId: 'upload-id' },
        filters: [uploadFilter],
        values: ['upload-id', 'upload-id', 7, 'upload-id']
      },
      {
        name: "one upload's rows of the given rules",
        changed: { submissionUploadId: 'upload-id', securityRuleIds: [8, 9] },
        filters: [uploadFilter, ruleFilter],
        values: ['upload-id', 'upload-id', 7, 'upload-id', [8, 9]]
      },
      {
        name: 'no row for an empty rule list, which is not the same as every rule',
        changed: { submissionUploadId: 'upload-id', securityRuleIds: [] },
        filters: [uploadFilter, ruleFilter],
        values: ['upload-id', 'upload-id', 7, 'upload-id', []]
      }
    ]) {
      it(`recomputes ${name}`, async () => {
        // Verifies: `changed` limits which rows are recomputed

        // Step 1: Create the repository with a mocked connection
        const sql = sinon.stub().resolves(mockQueryResult([], 0));
        const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

        // Step 2: Recompute
        await repository.updateSecurityCoverage(7, changed);

        // Step 3: Verify the filters present in the one statement, and their values
        expect(sql).to.have.been.calledOnce;
        const statement = sql.firstCall.args[0];
        expect([uploadFilter, ruleFilter].filter((filter) => statement.text.includes(filter))).to.eql(filters);
        expect(statement.values).to.eql(values);
      });
    }

    it("leaves out features that are no longer current only when it recomputes every row, by the closure's definition", async () => {
      // Verifies: the whole-submission recompute does not look up replaced uploads' features, and a writer, which
      // runs later than the rebuild and so at another now(), relies on the closure alone

      // Step 1: Create the repository with a mocked connection
      const sql = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new SubmissionFeatureSecurityRepository(getMockDBConnection({ sql }));

      // Step 2: Recompute the whole submission, then one upload
      await repository.updateSecurityCoverage(7);
      await repository.updateSecurityCoverage(7, { submissionUploadId: 'upload-id' });

      // Step 3: Verify which statement filters, and how
      const [wholeSubmission, oneUpload] = sql.args.map(([statement]) => statement.text);
      expect(wholeSubmission).to.include(isSubmissionFeatureCurrent('sf'));
      expect(wholeSubmission).to.include('rb_and(r.assigned_feature_ids, (SELECT feature_ids FROM current_features))');
      expect(oneUpload).not.to.include('current_features');
      // An upload with nothing published has no closure rows, so its features are not looked up.
      expect(oneUpload).to.include('THEN r.assigned_feature_ids END');
      expect(wholeSubmission).not.to.include('THEN r.assigned_feature_ids END');
    });
  });
});
