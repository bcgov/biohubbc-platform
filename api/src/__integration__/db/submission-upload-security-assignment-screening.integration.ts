// Integration test for the security assignment bitmaps written by automatic screening.
//
// Screening writes `submission_feature_security` rows with the screening event as their source and, in the
// same transaction, each rule's bitmap row for that event in `submission_upload_security_assignment`. These
// tests drive `screenSubmissionUpload` against the real database and check that the bitmaps and the rows
// describe the same assignments, that the event's counts still mean what they meant, and that screening an
// unchanged upload again changes no bitmap. Only real SQL can show that.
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
import { ExpressionTree } from '../../models/expression-tree';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { SubmissionUploadSecurityService } from '../../services/submission-upload-security-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createAssignedFeatureProperty, createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  getSecurityAssignmentBitmapRows,
  getSecurityAssignmentParityMismatches
} from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

interface ScreeningEvent {
  submission_upload_security_id: number;
  status: string;
  metadata: Record<string, number>;
}

describe('Submission upload security assignment bitmaps in screening (integration)', function () {
  this.timeout(20000);

  let connection: IDBConnection;
  let submissionId: number;
  let submissionUploadId: string;
  let securityCategoryId: number;
  /** The manual review that holds a feature before screening runs. */
  let reviewId: string;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();

    submissionId = await createTestSubmission(connection);
    submissionUploadId = await createTestUpload(connection, submissionId);

    await connection.sql(SQL`UPDATE security_rule SET is_active = false WHERE is_active`);
    const category = await connection.sql(SQL`
      SELECT security_category_id FROM security_category WHERE record_end_date IS NULL
      ORDER BY security_category_id LIMIT 1
    `);
    securityCategoryId = category.rows[0].security_category_id;

    const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(submissionId, {
      submission_upload_id: submissionUploadId,
      name: 'Manual review',
      description: null,
      scope: SubmissionUploadReviewScope.SECURITY,
      status: SubmissionUploadReviewStatus.IN_PROGRESS,
      requested_by: null
    });
    reviewId = review.submission_upload_review_id;
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /**
   * Insert current, pending survey features into the screened upload.
   *
   * @param {number} count How many features to insert.
   * @returns {Promise<number[]>} The new feature ids, ascending.
   */
  async function insertFeatures(count: number): Promise<number[]> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
      SELECT
        ${submissionId},
        ${submissionUploadId}::uuid,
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
   * Create an active, screenable rule whose one expression matches exactly the given features: a new string
   * property carries the value `sensitive` on those features only.
   *
   * @param {number[]} matches Features of the screened upload the rule should match.
   * @returns {Promise<number>} The new security_rule_id.
   */
  async function createRuleMatching(matches: number[]): Promise<number> {
    const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'string', ['survey']);
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
      SELECT id, ${assignments['survey']}, 'sensitive'
      FROM unnest(${matches}::integer[]) AS id;
    `);
    const expression: ExpressionTree = {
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
    };
    const rule = await connection.sql(SQL`
      INSERT INTO security_rule (name, description, security_category_id, is_active)
      VALUES (${`Assignment screening test ${randomUUID()}`}, 'Assignment screening test rule', ${securityCategoryId}, true)
      RETURNING security_rule_id;
    `);
    const securityRuleId = rule.rows[0].security_rule_id as number;
    const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree(expression);
    await connection.sql(SQL`
      INSERT INTO security_rule_expression (security_rule_id, expression_id)
      VALUES (${securityRuleId}, ${expression_id}::uuid)
    `);
    return securityRuleId;
  }

  /** Assign a rule to features through the manual review, so the rows and the bitmaps start in parity. */
  async function addRuleInReview(securityRuleId: number, ids: number[]): Promise<void> {
    await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewId,
      securityRuleId,
      ids
    );
  }

  /** Screen the upload under test, as the screening job does. */
  async function screen(): Promise<void> {
    await new SubmissionUploadSecurityService(connection).screenSubmissionUpload(
      submissionUploadId,
      submissionId,
      null
    );
  }

  /** Read the screening events of the upload under test, oldest first. */
  async function getEvents(): Promise<ScreeningEvent[]> {
    const result = await connection.sql(SQL`
      SELECT submission_upload_security_id, status, metadata FROM submission_upload_security
      WHERE submission_upload_id = ${submissionUploadId}::uuid ORDER BY submission_upload_security_id
    `);
    return result.rows;
  }

  /**
   * Read the upload's `submission_feature_security` rows as `[feature, rule, review, event]`, ordered by
   * feature and then rule.
   */
  async function getAssignmentRows(): Promise<Array<[number, number, string | null, number | null]>> {
    const result = await connection.sql(SQL`
      SELECT sfs.submission_feature_id, sfs.security_rule_id, sfs.submission_upload_review_id, sfs.submission_upload_security_id
      FROM submission_feature_security sfs
      JOIN submission_feature sf ON sf.submission_feature_id = sfs.submission_feature_id
      WHERE sf.submission_upload_id = ${submissionUploadId}::uuid
      ORDER BY sfs.submission_feature_id, sfs.security_rule_id
    `);
    return result.rows.map((row) => [
      row.submission_feature_id,
      row.security_rule_id,
      row.submission_upload_review_id,
      row.submission_upload_security_id
    ]);
  }

  /**
   * Flatten the upload's bitmap rows to `{ "<rule id>:<source>": ids }`, where the source is `review` for the
   * manual review, `event:<id>` for a screening event, and `other` for anything else.
   */
  async function bitmapsByRuleAndSource(): Promise<Record<string, number[]>> {
    const rows = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
    return Object.fromEntries(
      rows.map((row) => {
        let source = 'other';
        if (row.submission_upload_security_id !== null && row.submission_upload_review_id === null) {
          source = `event:${row.submission_upload_security_id}`;
        } else if (row.submission_upload_review_id === reviewId && row.submission_upload_security_id === null) {
          source = 'review';
        }
        return [`${row.security_rule_id}:${source}`, row.feature_ids];
      })
    );
  }

  /** Assert the bitmaps equal the rows for the screened upload. */
  async function expectParity(step: string): Promise<void> {
    expect(
      await getSecurityAssignmentParityMismatches(connection, submissionUploadId),
      `parity mismatches in the screened upload after ${step}`
    ).to.eql([]);
  }

  it('AC5 screening: each rule has a bitmap row for the screening event holding the features whose row names it, the event counts match the fixture, and screening again changes no bitmap row', async () => {
    // Rule one matches the first three features and rule two the last two; the third matches both, the fifth
    // none. The review already holds rule one on the first feature.
    const [reviewed, onlyFirstRule, bothRules, onlySecondRule] = await insertFeatures(5);
    const firstRuleId = await createRuleMatching([reviewed, onlyFirstRule, bothRules]);
    const secondRuleId = await createRuleMatching([bothRules, onlySecondRule]);
    await addRuleInReview(firstRuleId, [reviewed]);
    await expectParity('the review adding the rule');

    await screen();

    const [event] = await getEvents();
    const eventId = event.submission_upload_security_id;
    // What screening writes to the rows today: the reviewed feature's row keeps naming the review.
    expect(await getAssignmentRows()).to.eql([
      [reviewed, firstRuleId, reviewId, null],
      [onlyFirstRule, firstRuleId, null, eventId],
      [bothRules, firstRuleId, null, eventId],
      [bothRules, secondRuleId, null, eventId],
      [onlySecondRule, secondRuleId, null, eventId]
    ]);
    // Four distinct features matched a rule; four rows were inserted (the reviewed feature's row was not).
    expect(event.status).to.equal('completed');
    expect(event.metadata).to.eql({
      evaluatedRuleCount: 2,
      skippedRuleCount: 0,
      matchedFeatureCount: 4,
      insertedAssignmentCount: 4
    });
    expect(await bitmapsByRuleAndSource()).to.eql({
      [`${firstRuleId}:review`]: [reviewed],
      [`${firstRuleId}:event:${eventId}`]: [onlyFirstRule, bothRules],
      [`${secondRuleId}:event:${eventId}`]: [bothRules, onlySecondRule]
    });
    await expectParity('screening');
    const afterFirstRun = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
    expect(afterFirstRun.map((row) => row.is_run_optimised)).to.eql([true, true, true]);

    await screen();

    const [, secondEvent] = await getEvents();
    expect(secondEvent.metadata).to.eql({
      evaluatedRuleCount: 2,
      skippedRuleCount: 0,
      matchedFeatureCount: 4,
      insertedAssignmentCount: 0
    });
    // No row changed (`revision_count`, bitmap) and none was added for the second event.
    expect(await getSecurityAssignmentBitmapRows(connection, submissionUploadId)).to.eql(afterFirstRun);
    await expectParity('screening again');
  });

  it('AC5 screening over a review: a rule whose every match is held by a review gets no bitmap row for the screening event', async () => {
    const [reviewed, screened] = await insertFeatures(3);
    const heldRuleId = await createRuleMatching([reviewed]);
    const screenedRuleId = await createRuleMatching([screened]);
    await addRuleInReview(heldRuleId, [reviewed]);
    await expectParity('the review adding the rule');

    await screen();

    const [event] = await getEvents();
    const eventId = event.submission_upload_security_id;
    expect(event.metadata).to.eql({
      evaluatedRuleCount: 2,
      skippedRuleCount: 0,
      matchedFeatureCount: 2,
      insertedAssignmentCount: 1
    });
    expect(await bitmapsByRuleAndSource()).to.eql({
      [`${heldRuleId}:review`]: [reviewed],
      [`${screenedRuleId}:event:${eventId}`]: [screened]
    });
    await expectParity('screening');
  });
});
