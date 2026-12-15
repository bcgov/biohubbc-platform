// Integration test for the security assignment bitmaps when an ended assignment is added again.
//
// An assignment row that has ended is reactivated by the next add, under the review that adds it. The
// feature then belongs to that review's bitmap in `submission_upload_security_assignment` and must leave
// the bitmap of the source that held it. No code ends an assignment row today, so the test ends one
// directly in SQL; only real SQL can show where the feature lands.
//
// Every fixture and write is rolled back.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  getSecurityAssignmentBitmapRows,
  getSecurityAssignmentParityMismatches
} from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

describe('Submission upload security assignment bitmaps on reactivation (integration)', function () {
  this.timeout(20000);

  let connection: IDBConnection;
  let service: SubmissionUploadReviewSecurityService;
  let submissionId: number;
  let submissionUploadId: string;
  /** Two current features of the reviewed upload, in id order. */
  let featureIds: number[];
  let reviewA: string;
  let reviewB: string;
  let securityRuleId: number;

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
    service = new SubmissionUploadReviewSecurityService(connection);

    submissionId = await createTestSubmission(connection);
    submissionUploadId = await createTestUpload(connection, submissionId);

    const rules = await connection.sql(
      SQL`SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL ORDER BY security_rule_id LIMIT 1`
    );
    securityRuleId = rules.rows[0].security_rule_id;

    const features = await connection.sql(SQL`
      INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
      SELECT
        ${submissionId},
        ${submissionUploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
        '{}'::jsonb,
        2,
        NULL
      FROM generate_series(1, 2)
      RETURNING submission_feature_id;
    `);
    featureIds = features.rows.map((row) => row.submission_feature_id as number).sort((a, b) => a - b);

    const reviewService = new SubmissionUploadReviewService(connection);
    const reviewIds: string[] = [];
    for (const name of ['A', 'B']) {
      const review = await reviewService.insertSubmissionUploadReview(submissionId, {
        submission_upload_id: submissionUploadId,
        name,
        description: null,
        scope: SubmissionUploadReviewScope.SECURITY,
        status: SubmissionUploadReviewStatus.IN_PROGRESS,
        requested_by: null
      });
      reviewIds.push(review.submission_upload_review_id);
    }
    [reviewA, reviewB] = reviewIds;
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /** Add the rule to features of the reviewed upload through the service, as the PUT handler does. */
  async function addRule(reviewId: string, ids: number[]): Promise<void> {
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewId,
      securityRuleId,
      ids
    );
  }

  /** End a feature's assignment row yesterday. No code does this today; the next add reactivates the row. */
  async function endAssignment(submissionFeatureId: number): Promise<void> {
    await connection.sql(SQL`
      UPDATE submission_feature_security
      SET record_end_date = now() - interval '1 day'
      WHERE submission_feature_id = ${submissionFeatureId}
        AND security_rule_id = ${securityRuleId};
    `);
  }

  /** The feature ids each review's bitmap row holds for the rule, keyed by review id. */
  async function getFeatureIdsByReview(): Promise<Record<string, number[]>> {
    const rows = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
    return Object.fromEntries(rows.map((row) => [String(row.submission_upload_review_id), row.feature_ids]));
  }

  it('moves a reactivated feature from the old review bitmap to the new one and leaves the rest', async () => {
    await addRule(reviewA, featureIds);
    await endAssignment(featureIds[0]);

    await addRule(reviewB, [featureIds[0]]);

    expect(await getFeatureIdsByReview()).to.eql({ [reviewA]: [featureIds[1]], [reviewB]: [featureIds[0]] });
    expect(await getSecurityAssignmentParityMismatches(connection, submissionUploadId)).to.eql([]);
  });

  it('deletes the old review row when its only feature is reactivated under another review', async () => {
    await addRule(reviewA, [featureIds[0]]);
    await endAssignment(featureIds[0]);

    await addRule(reviewB, [featureIds[0]]);

    // The feature is in review B's bitmap only, and review A's emptied row is gone.
    expect(await getFeatureIdsByReview()).to.eql({ [reviewB]: [featureIds[0]] });
    expect(await getSecurityAssignmentParityMismatches(connection, submissionUploadId)).to.eql([]);
  });

  it('keeps a reactivated feature in the same review bitmap when that review adds it again', async () => {
    await addRule(reviewA, featureIds);
    await endAssignment(featureIds[0]);

    await addRule(reviewA, [featureIds[0]]);

    expect(await getFeatureIdsByReview()).to.eql({ [reviewA]: featureIds });
    expect(await getSecurityAssignmentParityMismatches(connection, submissionUploadId)).to.eql([]);
  });
});
