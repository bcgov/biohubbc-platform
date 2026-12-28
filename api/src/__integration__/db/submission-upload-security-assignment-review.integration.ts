// Integration test for the security assignment bitmaps written by a security review.
//
// Adding a rule, removing a rule and resetting an upload each write the rule's bitmap rows in
// `submission_upload_security_assignment`. These tests drive the review service against the real database and
// check after every call which features each row holds, and that no feature is in two sources' rows of one
// rule, which only real SQL can show.
//
// Every fixture and write is rolled back.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ExpressionTree } from '../../models/expression-tree';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  getSecurityAssignmentBitmapRows,
  getSecurityAssignmentSourceOverlaps,
  SecurityAssignmentBitmapRow
} from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

describe('Submission upload security assignment bitmaps in a review (integration)', function () {
  this.timeout(20000);

  let connection: IDBConnection;
  let service: SubmissionUploadReviewSecurityService;
  let submissionId: number;
  let submissionUploadId: string;
  let otherUploadId: string;
  /** Four current features of the reviewed upload, in id order. */
  let featureIds: number[];
  /** A feature of the reviewed upload with `record_end_date` set. */
  let endedId: number;
  /** A current feature of another upload of the same submission. */
  let otherId: number;
  let reviewA: string;
  let reviewB: string;
  let securityRuleId: number;
  let secondRuleId: number;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();
    service = new SubmissionUploadReviewSecurityService(connection);

    submissionId = await createTestSubmission(connection);
    submissionUploadId = await createTestUpload(connection, submissionId);
    otherUploadId = await createTestUpload(connection, submissionId);

    const rules = await connection.sql(
      SQL`SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL ORDER BY security_rule_id LIMIT 2`
    );
    [securityRuleId, secondRuleId] = rules.rows.map((row) => row.security_rule_id);

    featureIds = await insertFeatures(submissionUploadId, 4);
    [endedId] = await insertFeatures(submissionUploadId, 1);
    await connection.sql(
      SQL`UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${endedId}`
    );
    [otherId] = await insertFeatures(otherUploadId, 1);

    const reviewService = new SubmissionUploadReviewService(connection);
    for (const name of ['A', 'B']) {
      const review = await reviewService.insertSubmissionUploadReview(submissionId, {
        submission_upload_id: submissionUploadId,
        name,
        description: null,
        scope: SubmissionUploadReviewScope.SECURITY,
        status: SubmissionUploadReviewStatus.IN_PROGRESS,
        requested_by: null
      });
      if (name === 'A') {
        reviewA = review.submission_upload_review_id;
      } else {
        reviewB = review.submission_upload_review_id;
      }
    }
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /**
   * Insert current, pending features into one upload of the fixture submission.
   *
   * @param {string} uploadId Upload the features belong to.
   * @param {number} count How many features to insert.
   * @returns {Promise<number[]>} The new feature ids, ascending.
   */
  async function insertFeatures(uploadId: string, count: number): Promise<number[]> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
      SELECT
        ${submissionId},
        ${uploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
        '{}'::jsonb,
        2,
        NULL
      FROM generate_series(1, ${count}::integer)
      RETURNING submission_feature_id;
    `);
    return result.rows.map((row) => row.submission_feature_id as number).sort((a, b) => a - b);
  }

  /**
   * Build an expression matching the given features of the reviewed upload. The other upload's feature and
   * the ended feature carry the same value, so a selection that leaks past the upload or its current
   * features would pick them up.
   *
   * @param {number[]} matches Features of the reviewed upload the expression should match.
   * @returns {Promise<ExpressionTree>} The expression.
   */
  async function assignmentExpression(matches: number[]): Promise<ExpressionTree> {
    const property = await connection.sql(SQL`
      INSERT INTO feature_property (name, display_name, feature_property_type_id)
      VALUES (gen_random_uuid()::text, 'Assignment scope', (SELECT feature_property_type_id FROM feature_property_type WHERE name = 'string'))
      RETURNING feature_property_id;
    `);
    const propertyId = property.rows[0].feature_property_id;
    const assignment = await connection.sql(SQL`
      INSERT INTO blueprint_feature_type_property (blueprint_feature_type_id, feature_property_id, required_value, allow_multiple)
      SELECT bft.blueprint_feature_type_id, ${propertyId}, false, false
      FROM blueprint_feature_type bft
      JOIN blueprint b ON b.blueprint_id = bft.blueprint_id AND b.is_default = true AND b.record_end_date IS NULL
      JOIN feature_type ft ON ft.feature_type_id = bft.feature_type_id AND ft.name = 'survey'
      WHERE bft.record_end_date IS NULL
      RETURNING blueprint_feature_type_property_id;
    `);
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
      SELECT id, ${assignment.rows[0].blueprint_feature_type_property_id}, 'match'
      FROM unnest(${[...matches, otherId, endedId]}::integer[]) AS id;
    `);
    return {
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: propertyId,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 'match'
        }
      ]
    };
  }

  /** Add a rule to the reviewed upload through the service, as the PUT handler does. */
  async function addRule(reviewId: string, ruleId: number, ids: number[], expression?: ExpressionTree): Promise<void> {
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewId,
      ruleId,
      ids,
      expression
    );
  }

  /** Remove a rule from the reviewed upload through the service, as the DELETE rule handler does. */
  async function removeRule(reviewId: string, ruleId: number, ids: number[]): Promise<void> {
    await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewId,
      ruleId,
      ids
    );
  }

  /** Assert no feature is in two sources' bitmaps of one rule, in either fixture upload. */
  async function expectOneSourcePerRule(step: string): Promise<void> {
    expect(
      await getSecurityAssignmentSourceOverlaps(connection, submissionUploadId),
      `features in two sources of a rule in the reviewed upload after ${step}`
    ).to.eql([]);
    expect(
      await getSecurityAssignmentSourceOverlaps(connection, otherUploadId),
      `features in two sources of a rule in the other upload after ${step}`
    ).to.eql([]);
  }

  /**
   * Flatten the reviewed upload's bitmap rows to `{ "<rule>:<review>": ids }`, with the review named A or B.
   *
   * @returns {Promise<Record<string, number[]>>} The feature ids held by each rule and review.
   */
  async function bitmapsByRuleAndReview(): Promise<Record<string, number[]>> {
    const rows = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
    return Object.fromEntries(rows.map((row) => [`${ruleLabel(row)}:${reviewLabel(row)}`, row.feature_ids]));
  }

  function ruleLabel(row: SecurityAssignmentBitmapRow): string {
    return row.security_rule_id === securityRuleId ? 'rule1' : 'rule2';
  }

  function reviewLabel(row: SecurityAssignmentBitmapRow): string {
    if (row.submission_upload_review_id === reviewA) {
      return 'A';
    }
    return row.submission_upload_review_id === reviewB ? 'B' : 'other';
  }

  /** Return which of the given feature ids sit in any bitmap row of any upload. */
  async function idsInAnyBitmap(ids: number[]): Promise<number[]> {
    const result = await connection.sql(SQL`
      SELECT id
      FROM unnest(${ids}::integer[]) AS id
      WHERE EXISTS (
        SELECT 1 FROM submission_upload_security_assignment WHERE rb_contains(assigned_feature_ids, id)
      );
    `);
    return result.rows.map((row) => row.id as number);
  }

  /** Assert no bitmap row of either fixture upload holds an empty bitmap. */
  async function expectNoEmptyBitmapRows(step: string): Promise<void> {
    const rows = [
      ...(await getSecurityAssignmentBitmapRows(connection, submissionUploadId)),
      ...(await getSecurityAssignmentBitmapRows(connection, otherUploadId))
    ];
    expect(
      rows.filter((row) => row.feature_ids.length === 0),
      `empty bitmap rows after ${step}`
    ).to.eql([]);
  }

  describe('AC2 — add', () => {
    it('AC2 explicit ids: the review row holds the selected current features, and no bitmap holds the other-upload or ended id', async () => {
      const [first, second] = featureIds;

      await addRule(reviewA, securityRuleId, [first, second, otherId, endedId]);

      await expectOneSourcePerRule('adding by explicit ids');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:A': [first, second] });
      expect(await idsInAnyBitmap([otherId, endedId]), 'ignored ids found in a bitmap').to.eql([]);
    });

    it('AC2 expression and no ids: the review row holds the expression matches of the upload only', async () => {
      const [, second, third] = featureIds;
      const expression = await assignmentExpression([second, third]);

      await addRule(reviewA, securityRuleId, [], expression);

      await expectOneSourcePerRule('adding by expression');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:A': [second, third] });
      expect(await idsInAnyBitmap([otherId, endedId]), 'ignored ids found in a bitmap').to.eql([]);
    });

    it('AC2 neither ids nor expression: the review row holds every current feature of the upload', async () => {
      await addRule(reviewA, securityRuleId, []);

      await expectOneSourcePerRule('adding to the whole upload');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:A': featureIds });
      expect(await idsInAnyBitmap([otherId, endedId]), 'ignored ids found in a bitmap').to.eql([]);
    });

    it('AC2 repeat: the same call again leaves assigned_feature_ids and revision_count unchanged', async () => {
      const [first, second] = featureIds;
      await addRule(reviewA, securityRuleId, [first, second]);
      await expectOneSourcePerRule('the first call');
      const before = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
      expect(before.map((row) => row.feature_ids)).to.eql([[first, second]]);

      await addRule(reviewA, securityRuleId, [first, second]);

      await expectOneSourcePerRule('the repeated call');
      expect(await getSecurityAssignmentBitmapRows(connection, submissionUploadId)).to.eql(before);
    });

    it('AC2 other review: a feature with an active row from another review stays only in that review bitmap', async () => {
      const [first, second] = featureIds;
      await addRule(reviewB, securityRuleId, [first]);
      await expectOneSourcePerRule('the other review adding the rule');

      await addRule(reviewA, securityRuleId, [first, second]);

      await expectOneSourcePerRule('adding over a feature the other review holds');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:A': [second], 'rule1:B': [first] });
    });

    it('AC2 other review: no row is created for the review when every selected feature is held by another review', async () => {
      const [first] = featureIds;
      await addRule(reviewB, securityRuleId, [first]);
      await expectOneSourcePerRule('the other review adding the rule');

      await addRule(reviewA, securityRuleId, [first]);

      await expectOneSourcePerRule('adding only a feature the other review holds');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:B': [first] });
    });

    it('AC2 whole upload: the stored bitmap is run-optimised', async () => {
      // A long consecutive range, so the run-optimised bytes differ from the bytes of a plain build.
      const rangeIds = await insertFeatures(submissionUploadId, 300);
      const expected = [...featureIds, ...rangeIds].sort((a, b) => a - b);

      await addRule(reviewA, securityRuleId, []);

      await expectOneSourcePerRule('adding to the whole upload');
      const rows = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
      expect(rows.map((row) => row.feature_ids)).to.eql([expected]);
      expect(rows.map((row) => row.is_run_optimised)).to.eql([true]);
    });
  });

  describe('AC4 — remove and reset', () => {
    it('AC4 remove from some features: the ids are subtracted from the rule row and the rest stay', async () => {
      const [first, second, third] = featureIds;
      await addRule(reviewA, securityRuleId, [first, second, third]);
      await expectOneSourcePerRule('the add');

      await removeRule(reviewA, securityRuleId, [first]);

      await expectOneSourcePerRule('removing the rule from one feature');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:A': [second, third] });
      await expectNoEmptyBitmapRows('removing the rule from one feature');
    });

    it('AC4 remove a rule that is not assigned: no bitmap row changes', async () => {
      const [first, second] = featureIds;
      await addRule(reviewA, securityRuleId, [first]);
      await expectOneSourcePerRule('the add');
      const before = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
      expect(before.map((row) => row.feature_ids)).to.eql([[first]]);

      // A rule no feature of the upload has, then the assigned rule on a feature that does not have it.
      await removeRule(reviewA, secondRuleId, []);
      await expectOneSourcePerRule('removing a rule the upload does not have');
      await removeRule(reviewA, securityRuleId, [second]);
      await expectOneSourcePerRule('removing the rule from a feature that does not have it');

      expect(await getSecurityAssignmentBitmapRows(connection, submissionUploadId)).to.eql(before);
      await expectNoEmptyBitmapRows('the not-assigned removals');
    });

    it('AC4 remove the last feature: the rule has no bitmap row left', async () => {
      const [first, second] = featureIds;
      await addRule(reviewA, securityRuleId, [first]);
      await addRule(reviewA, secondRuleId, [second]);
      await expectOneSourcePerRule('the adds');

      await removeRule(reviewA, securityRuleId, [first]);

      await expectOneSourcePerRule('removing the last feature of the rule');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule2:A': [second] });
      await expectNoEmptyBitmapRows('removing the last feature of the rule');
    });

    it('AC4 remove with rows from two sources: the ids leave every source row of the rule', async () => {
      const [first, second, third] = featureIds;
      await addRule(reviewB, securityRuleId, [first]);
      await addRule(reviewA, securityRuleId, [first, second, third]);
      await expectOneSourcePerRule('the adds');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:A': [second, third], 'rule1:B': [first] });

      await removeRule(reviewA, securityRuleId, [first, second]);

      await expectOneSourcePerRule('removing across two sources');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule1:A': [third] });
      await expectNoEmptyBitmapRows('removing across two sources');
    });

    it('AC4 reset with rows from two sources: every rule row is emptied for the selection whatever the source', async () => {
      const [first, second, third, fourth] = featureIds;
      await addRule(reviewB, securityRuleId, [first]);
      await addRule(reviewA, securityRuleId, [first, second]);
      await addRule(reviewA, secondRuleId, [second, third]);
      await addRule(reviewB, secondRuleId, [fourth]);
      await expectOneSourcePerRule('the adds');
      expect(await bitmapsByRuleAndReview()).to.eql({
        'rule1:A': [second],
        'rule1:B': [first],
        'rule2:A': [second, third],
        'rule2:B': [fourth]
      });

      // Review A resets a selection that holds review B's feature too.
      await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA, [
        first,
        second
      ]);

      await expectOneSourcePerRule('resetting a selection');
      expect(await bitmapsByRuleAndReview()).to.eql({ 'rule2:A': [third], 'rule2:B': [fourth] });
      await expectNoEmptyBitmapRows('resetting a selection');

      await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA);

      await expectOneSourcePerRule('resetting the whole upload');
      expect(await getSecurityAssignmentBitmapRows(connection, submissionUploadId)).to.eql([]);
    });
  });
});
