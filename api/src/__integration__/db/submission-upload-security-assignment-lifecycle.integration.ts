// Integration test for what each writer leaves in the security assignment bitmaps.
//
// The readers use the bitmaps of `submission_upload_security_assignment`. These tests drive the successor copy on its
// own, and then every writer in turn (review add, remove and reset, screening, re-screening and the successor copy),
// against the real database, and check the features, source and dates of the upload's bitmap rows after each step.
// Only real SQL can show that.
//
// Every fixture and write is rolled back, including the seeded rules this suite deactivates so that only its
// own rules are screened.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadSecurityService } from '../../services/submission-upload-security-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createAssignedFeatureProperty, createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  getSecurityAssignmentBitmapRows,
  insertSecurityAssignments
} from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** One bitmap row of an upload: its key, its features and its dates. */
interface AssignmentGroup {
  security_rule_id: number;
  submission_upload_review_id: string | null;
  submission_upload_security_id: number | null;
  feature_ids: number[];
  record_effective_date: string;
  record_end_date: string | null;
}

describe('Submission upload security assignment lifecycle (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let reviewSecurityService: SubmissionUploadReviewSecurityService;
  let submissionId: number;
  /** The upload that is reviewed and screened, and the baseline of the successor upload. */
  let baselineUploadId: string;
  let successorUploadId: string;
  let securityCategoryId: number;
  /** A manual review of the baseline upload. */
  let reviewId: string;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();
    reviewSecurityService = new SubmissionUploadReviewSecurityService(connection);

    submissionId = await createTestSubmission(connection);
    baselineUploadId = await createTestUpload(connection, submissionId);
    successorUploadId = await createTestUpload(connection, submissionId);

    await connection.sql(SQL`UPDATE security_rule SET is_active = false WHERE is_active`);
    const category = await connection.sql(SQL`
      SELECT security_category_id FROM security_category WHERE record_end_date IS NULL
      ORDER BY security_category_id LIMIT 1
    `);
    securityCategoryId = category.rows[0].security_category_id;

    reviewId = await insertReview('Manual review');
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /** Open an in-progress security review of the baseline upload. */
  async function insertReview(name: string): Promise<string> {
    const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(submissionId, {
      submission_upload_id: baselineUploadId,
      name,
      description: null,
      scope: SubmissionUploadReviewScope.SECURITY,
      status: SubmissionUploadReviewStatus.IN_PROGRESS,
      requested_by: null
    });
    return review.submission_upload_review_id;
  }

  /**
   * Insert current, pending survey features into the baseline upload.
   *
   * @param {number} count How many features to insert.
   * @returns {Promise<number[]>} The new feature ids, ascending.
   */
  async function insertBaselineFeatures(count: number): Promise<number[]> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
      SELECT
        ${submissionId},
        ${baselineUploadId}::uuid,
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
   * Publish the baseline upload's features, then insert one pending successor occurrence per given baseline
   * feature into the successor upload, in the state reconciliation leaves it: the same `source_id`,
   * `reconciliation` set, `baseline_submission_feature_id` pointing at its baseline and no effective date.
   *
   * @param {number[]} baselineIds Baseline features that get a successor.
   * @returns {Promise<number[]>} The successor feature ids, in the order of `baselineIds`.
   */
  async function insertSuccessors(baselineIds: number[]): Promise<number[]> {
    await connection.sql(SQL`
      UPDATE submission_feature
      SET record_effective_date = now(), source_id = 'assignment-lifecycle-' || submission_feature_id
      WHERE submission_upload_id = ${baselineUploadId}::uuid;
    `);
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature
        (submission_id, submission_upload_id, feature_type_id, source_id, data, data_byte_size, record_effective_date,
         reconciliation, baseline_submission_feature_id)
      SELECT
        baseline.submission_id,
        ${successorUploadId}::uuid,
        baseline.feature_type_id,
        baseline.source_id,
        '{}'::jsonb,
        2,
        NULL,
        'modified',
        baseline.submission_feature_id
      FROM submission_feature baseline
      WHERE baseline.submission_feature_id = ANY(${baselineIds}::integer[])
      RETURNING submission_feature_id, baseline_submission_feature_id;
    `);
    const successorByBaseline = new Map<number, number>(
      result.rows.map((row) => [row.baseline_submission_feature_id, row.submission_feature_id])
    );
    return baselineIds.map((baselineId) => successorByBaseline.get(baselineId) ?? -1);
  }

  /**
   * Create an active rule. With `matches`, the rule is screenable: its one expression matches exactly those
   * features, through a new string property that carries the value `sensitive` on them only.
   *
   * @param {number[]} [matches] Features the rule's expression should match. Omit for a rule with no expression.
   * @returns {Promise<number>} The new security_rule_id.
   */
  async function createRule(matches?: number[]): Promise<number> {
    const rule = await connection.sql(SQL`
      INSERT INTO security_rule (name, description, security_category_id, is_active)
      VALUES (${`Assignment lifecycle test ${randomUUID()}`}, 'Assignment lifecycle test rule', ${securityCategoryId}, true)
      RETURNING security_rule_id;
    `);
    const securityRuleId = rule.rows[0].security_rule_id as number;
    if (!matches) {
      return securityRuleId;
    }
    const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'string', ['survey']);
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
      SELECT id, ${assignments['survey']}, 'sensitive'
      FROM unnest(${matches}::integer[]) AS id;
    `);
    const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: featurePropertyId,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 'sensitive'
        }
      ]
    });
    await connection.sql(SQL`
      INSERT INTO security_rule_expression (security_rule_id, expression_id)
      VALUES (${securityRuleId}, ${expression_id}::uuid)
    `);
    return securityRuleId;
  }

  /** Read an upload's bitmap rows with their dates, ordered by rule and then by the first feature each holds. */
  async function getBitmapGroups(uploadId: string): Promise<AssignmentGroup[]> {
    const result = await connection.sql(SQL`
      SELECT
        security_rule_id,
        submission_upload_review_id,
        submission_upload_security_id,
        rb_to_array(assigned_feature_ids) AS feature_ids,
        record_effective_date::text AS record_effective_date,
        record_end_date::text AS record_end_date
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${uploadId}::uuid
      ORDER BY security_rule_id, rb_min(assigned_feature_ids);
    `);
    return result.rows;
  }

  /** The database's current date, `YYYY-MM-DD`. */
  async function getToday(): Promise<string> {
    const result = await connection.sql(SQL`SELECT current_date::text AS today;`);
    return result.rows[0].today;
  }

  it('AC6 successor copy: the successor bitmap rows hold the incoming features per rule and source, effective today with the end date of their predecessor, and a second copy changes nothing', async () => {
    const [reviewed, reviewedToo, screened, unsourcedEnding, screenedEnding, screenedEndingLater, unassigned] =
      await insertBaselineFeatures(7);
    const firstRuleId = await createRule();
    const secondRuleId = await createRule();
    const thirdRuleId = await createRule();

    // Baseline assignments from the review, through the review service.
    await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      baselineUploadId,
      reviewId,
      firstRuleId,
      [reviewed, reviewedToo]
    );
    const dates = await connection.sql(SQL`
      SELECT current_date::text AS today, (current_date + 30)::text AS ending, (current_date + 60)::text AS ending_later;
    `);
    const {
      today,
      ending,
      ending_later: endingLater
    } = dates.rows[0] as { today: string; ending: string; ending_later: string };

    // No service writes the remaining baseline states for an arbitrary fixture, so they are stored directly.
    // A screening event belongs to its own review. One rule and source has one date pair: the
    // copy refuses predecessor rows of one rule and source that end on different days.
    const event = await connection.sql(SQL`
      INSERT INTO submission_upload_security (submission_upload_id, submission_upload_review_id)
      VALUES (${baselineUploadId}::uuid, ${await insertReview('Automatic screening')}::uuid)
      RETURNING submission_upload_security_id;
    `);
    const eventId = event.rows[0].submission_upload_security_id as number;
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [screened],
      securityRuleIds: [firstRuleId],
      submissionUploadSecurityId: eventId,
      effectiveInDays: 0,
      endInDays: null
    });
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [unsourcedEnding],
      securityRuleIds: [secondRuleId],
      submissionUploadSecurityId: null,
      effectiveInDays: -3,
      endInDays: 30
    });
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [screenedEnding],
      securityRuleIds: [secondRuleId],
      submissionUploadSecurityId: eventId,
      effectiveInDays: -10,
      endInDays: 30
    });
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [screenedEndingLater],
      securityRuleIds: [thirdRuleId],
      submissionUploadSecurityId: eventId,
      effectiveInDays: -5,
      endInDays: 60
    });
    const baselineGroups = await getBitmapGroups(baselineUploadId);
    expect(baselineGroups, 'fixture: baseline bitmap rows').to.have.lengthOf(5);

    // Every baseline feature gets a successor, including the one with no assignment.
    const [
      reviewedNext,
      reviewedTooNext,
      screenedNext,
      unsourcedEndingNext,
      screenedEndingNext,
      screenedEndingLaterNext,
      unassignedNext
    ] = await insertSuccessors([
      reviewed,
      reviewedToo,
      screened,
      unsourcedEnding,
      screenedEnding,
      screenedEndingLater,
      unassigned
    ]);

    const service = new SubmissionFeatureSecurityService(connection);
    await service.copySubmissionFeatureSecurityToSuccessors(submissionId, successorUploadId, 'baseline');

    // What the copy writes: each incoming feature under its baseline's rule and source, effective today, with the
    // end date of the baseline's row.
    const expected: AssignmentGroup[] = [
      {
        security_rule_id: firstRuleId,
        submission_upload_review_id: reviewId,
        submission_upload_security_id: null,
        feature_ids: [reviewedNext, reviewedTooNext],
        record_effective_date: today,
        record_end_date: null
      },
      {
        security_rule_id: firstRuleId,
        submission_upload_review_id: null,
        submission_upload_security_id: eventId,
        feature_ids: [screenedNext],
        record_effective_date: today,
        record_end_date: null
      },
      {
        security_rule_id: secondRuleId,
        submission_upload_review_id: null,
        submission_upload_security_id: null,
        feature_ids: [unsourcedEndingNext],
        record_effective_date: today,
        record_end_date: ending
      },
      {
        security_rule_id: secondRuleId,
        submission_upload_review_id: null,
        submission_upload_security_id: eventId,
        feature_ids: [screenedEndingNext],
        record_effective_date: today,
        record_end_date: ending
      },
      {
        security_rule_id: thirdRuleId,
        submission_upload_review_id: null,
        submission_upload_security_id: eventId,
        feature_ids: [screenedEndingLaterNext],
        record_effective_date: today,
        record_end_date: endingLater
      }
    ];
    const successorGroups = await getBitmapGroups(successorUploadId);
    expect(successorGroups, 'successor bitmap rows per rule and source').to.eql(expected);
    expect(successorGroups.flatMap((group) => group.feature_ids)).to.not.include(unassignedNext);
    expect(await getBitmapGroups(baselineUploadId), 'baseline bitmap rows after the copy').to.eql(baselineGroups);
    const afterFirstCopy = await getSecurityAssignmentBitmapRows(connection, successorUploadId);
    expect(afterFirstCopy.map((row) => row.is_run_optimised)).to.eql([true, true, true, true, true]);

    await service.copySubmissionFeatureSecurityToSuccessors(submissionId, successorUploadId, 'baseline');

    expect(await getSecurityAssignmentBitmapRows(connection, successorUploadId)).to.eql(afterFirstCopy);
    expect(await getBitmapGroups(successorUploadId)).to.eql(successorGroups);
  });

  it('reactivation: a feature held by an ended screening row moves to the review that adds it again', async () => {
    const [featureId] = await insertBaselineFeatures(1);
    const ruleId = await createRule();
    const event = await connection.sql(SQL`
      INSERT INTO submission_upload_security (submission_upload_id, submission_upload_review_id)
      VALUES (${baselineUploadId}::uuid, ${await insertReview('Automatic screening')}::uuid)
      RETURNING submission_upload_security_id;
    `);
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [featureId],
      securityRuleIds: [ruleId],
      submissionUploadSecurityId: event.rows[0].submission_upload_security_id as number,
      effectiveInDays: -10,
      endInDays: -1
    });

    await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      baselineUploadId,
      reviewId,
      ruleId,
      [featureId]
    );

    // The screening event's row held only this feature, so the review's row is the one left.
    expect(await getBitmapGroups(baselineUploadId)).to.eql([
      {
        security_rule_id: ruleId,
        submission_upload_review_id: reviewId,
        submission_upload_security_id: null,
        feature_ids: [featureId],
        record_effective_date: await getToday(),
        record_end_date: null
      }
    ]);
  });

  it('AC8 sequence: add, remove, reset, add, screening, re-screening and successor copy each leave the expected features, source and dates in the bitmap rows', async () => {
    // Rule one matches the first three features and rule two the last two; the third matches both.
    const featureIds = await insertBaselineFeatures(4);
    const [first, second, third, fourth] = featureIds;
    const firstRuleId = await createRule([first, second, third]);
    const secondRuleId = await createRule([third, fourth]);
    const screeningService = new SubmissionUploadSecurityService(connection);
    const today = await getToday();

    /** A bitmap row effective today with no end date, from the screening event when one is given, else the review. */
    const openRow = (securityRuleId: number, ids: number[], eventId: number | null = null): AssignmentGroup => ({
      security_rule_id: securityRuleId,
      submission_upload_review_id: eventId === null ? reviewId : null,
      submission_upload_security_id: eventId,
      feature_ids: ids,
      record_effective_date: today,
      record_end_date: null
    });

    await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      baselineUploadId,
      reviewId,
      firstRuleId,
      [first, second]
    );
    expect(await getBitmapGroups(baselineUploadId), 'after add').to.eql([openRow(firstRuleId, [first, second])]);

    await reviewSecurityService.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      baselineUploadId,
      reviewId,
      firstRuleId,
      [second]
    );
    expect(await getBitmapGroups(baselineUploadId), 'after remove').to.eql([openRow(firstRuleId, [first])]);

    await reviewSecurityService.deleteSubmissionUploadReviewSecurityAssignments(
      submissionId,
      baselineUploadId,
      reviewId
    );
    expect(await getBitmapGroups(baselineUploadId), 'after reset').to.eql([]);

    await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      baselineUploadId,
      reviewId,
      firstRuleId,
      [first]
    );
    expect(await getBitmapGroups(baselineUploadId), 'after the second add').to.eql([openRow(firstRuleId, [first])]);

    // The review keeps rule one on the first feature; screening adds rule one to two features and rule two to two.
    await screeningService.screenSubmissionUpload(baselineUploadId, submissionId, null);
    const event = await connection.sql(SQL`
      SELECT submission_upload_security_id FROM submission_upload_security
      WHERE submission_upload_id = ${baselineUploadId}::uuid;
    `);
    const eventId = event.rows[0].submission_upload_security_id as number;
    const screened = [
      openRow(firstRuleId, [first]),
      openRow(firstRuleId, [second, third], eventId),
      openRow(secondRuleId, [third, fourth], eventId)
    ];
    expect(await getBitmapGroups(baselineUploadId), 'after screening').to.eql(screened);

    await screeningService.screenSubmissionUpload(baselineUploadId, submissionId, null);
    expect(await getBitmapGroups(baselineUploadId), 'after re-screening').to.eql(screened);

    const [firstNext, secondNext, thirdNext, fourthNext] = await insertSuccessors(featureIds);
    await new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
      submissionId,
      successorUploadId,
      'baseline'
    );
    expect(await getBitmapGroups(successorUploadId), 'successor upload after the copy').to.eql([
      openRow(firstRuleId, [firstNext]),
      openRow(firstRuleId, [secondNext, thirdNext], eventId),
      openRow(secondRuleId, [thirdNext, fourthNext], eventId)
    ]);
    expect(await getBitmapGroups(baselineUploadId), 'baseline upload after the copy').to.eql(screened);
  });
});
