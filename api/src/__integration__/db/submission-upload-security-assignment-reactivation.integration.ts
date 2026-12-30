// Integration test for the security assignment bitmaps when an ended assignment is added again.
//
// A feature held only by an assignment row that has ended is reactivated by the next add, under the review that
// adds it. The feature then belongs to that review's bitmap in `submission_upload_security_assignment` and must
// leave the bitmap of the source that held it. No code ends an assignment row today, so the test ends one
// directly in SQL; only real SQL can show where the feature lands. A row has one date pair, so ending it ends the
// assignment of every feature it holds.
//
// No write changes the dates of an existing row. An add whose own row (same upload, rule and source) is ended or
// not yet in effect is therefore refused: making that row active again would secure every other feature it holds,
// which the add did not name, and such a feature could then anchor a scope grant.
//
// Every fixture and write is rolled back.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  getActiveSecurityAssignments,
  getSecurityAssignmentBitmapRows,
  setSecurityAssignmentDates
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

  /**
   * End yesterday the assignment row that holds a feature for the rule, and with it the assignment of every feature
   * in that row. No code does this today; the next add reactivates the features it names.
   */
  async function endAssignment(submissionFeatureId: number): Promise<void> {
    await setSecurityAssignmentDates(connection, submissionFeatureId, securityRuleId, { endInDays: -1 });
  }

  /** Add one more current feature to the reviewed upload. */
  async function insertFeature(): Promise<number> {
    const feature = await connection.sql(SQL`
      INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
      VALUES (
        ${submissionId},
        ${submissionUploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
        '{}'::jsonb,
        2,
        NULL
      )
      RETURNING submission_feature_id;
    `);
    return feature.rows[0].submission_feature_id;
  }

  /** The features an active row assigns the rule, in id order. */
  async function getActivelyAssignedFeatureIds(): Promise<number[]> {
    const assignments = await getActiveSecurityAssignments(connection, featureIds);
    return assignments.map((assignment) => assignment.submission_feature_id);
  }

  /** The feature ids each review's bitmap row holds for the rule, keyed by review id. */
  async function getFeatureIdsByReview(): Promise<Record<string, number[]>> {
    const rows = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
    return Object.fromEntries(rows.map((row) => [String(row.submission_upload_review_id), row.feature_ids]));
  }

  it('moves a reactivated feature from the old review bitmap to the new one and leaves the rest', async () => {
    await addRule(reviewA, featureIds);
    await endAssignment(featureIds[0]);
    expect(await getActivelyAssignedFeatureIds()).to.eql([]);

    await addRule(reviewB, [featureIds[0]]);

    // The feature is in one source's bitmap: review B's. The other stays in review A's ended row.
    expect(await getFeatureIdsByReview()).to.eql({ [reviewA]: [featureIds[1]], [reviewB]: [featureIds[0]] });
    expect(await getActivelyAssignedFeatureIds()).to.eql([featureIds[0]]);
  });

  it('deletes the old review row when its only feature is reactivated under another review', async () => {
    await addRule(reviewA, [featureIds[0]]);
    await endAssignment(featureIds[0]);

    await addRule(reviewB, [featureIds[0]]);

    // The feature is in review B's bitmap only, and review A's emptied row is gone.
    expect(await getFeatureIdsByReview()).to.eql({ [reviewB]: [featureIds[0]] });
    expect(await getActivelyAssignedFeatureIds()).to.eql([featureIds[0]]);
  });

  /** Every assignment row of the upload: source, features, dates and revision, to show that nothing was written. */
  async function getRowsWithDates(): Promise<Record<string, unknown>[]> {
    const response = await connection.sql(SQL`
      SELECT
        security_rule_id,
        submission_upload_review_id,
        submission_upload_security_id,
        rb_to_array(assigned_feature_ids) AS feature_ids,
        record_effective_date::text AS record_effective_date,
        record_end_date::text AS record_end_date,
        revision_count
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid
      ORDER BY security_rule_id, submission_upload_review_id, submission_upload_security_id;
    `);
    return response.rows;
  }

  /** Run a write and return what it throws. */
  async function catchError(run: () => Promise<unknown>): Promise<unknown> {
    try {
      await run();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  const closedRows = [
    { name: 'ended', dates: { endInDays: -1 }, activeBefore: false },
    { name: 'future-dated', dates: { effectiveInDays: 7, endInDays: null }, activeBefore: false },
    { name: 'ending in the future', dates: { endInDays: 7 }, activeBefore: true }
  ];

  for (const { name, dates, activeBefore } of closedRows) {
    it(`adding a rule to an ${name} row of the same source is refused and changes no dates`, async () => {
      // Review A holds both features in one row; a third feature is added under review B, so a refusal that
      // wrote part of its work would show in B's row too.
      await addRule(reviewA, featureIds);
      await setSecurityAssignmentDates(connection, featureIds[0], securityRuleId, dates);
      const before = await getRowsWithDates();
      const activeFeatureIds = activeBefore ? featureIds : [];
      expect(await getActivelyAssignedFeatureIds()).to.eql(activeFeatureIds);

      // The ending row still holds the second feature actively, so only a feature it does not hold reaches it.
      const added = activeBefore ? await insertFeature() : featureIds[0];
      const thrown = await catchError(() => addRule(reviewA, [added]));

      expect(thrown).to.be.instanceOf(ApiConflictError);
      expect((thrown as ApiConflictError).errors).to.eql([{ securityRuleIds: [securityRuleId] }]);
      // No row gained a feature, changed its dates or was rewritten: the feature the add did not name is not
      // assigned again.
      expect(await getRowsWithDates()).to.eql(before);
      expect(await getActivelyAssignedFeatureIds()).to.eql(activeFeatureIds);
    });
  }

  it('refuses every rule of an add, and moves no feature, when one of its rules has an ended row of the same source', async () => {
    const other = await connection.sql(SQL`
      SELECT security_rule_id FROM security_rule
      WHERE record_end_date IS NULL AND security_rule_id <> ${securityRuleId}
      ORDER BY security_rule_id LIMIT 1
    `);
    const otherRuleId: number = other.rows[0].security_rule_id;
    // Review A's row of the first rule is ended. Review B's row of the second rule is ended too and holds the
    // feature, so an add under review A would move the feature out of it.
    await addRule(reviewA, featureIds);
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewB,
      otherRuleId,
      [featureIds[0]]
    );
    await endAssignment(featureIds[0]);
    await setSecurityAssignmentDates(connection, featureIds[0], otherRuleId, { endInDays: -1 });
    const before = await getRowsWithDates();

    const thrown = await catchError(() =>
      new SubmissionFeatureSecurityService(connection).insertSubmissionFeatureSecurity({
        submissionId,
        submissionUploadId,
        featureScope: { submissionFeatureIds: [featureIds[0]] },
        securityRuleIds: [securityRuleId, otherRuleId],
        submissionUploadReviewId: reviewA
      })
    );

    expect(thrown).to.be.instanceOf(ApiConflictError);
    expect((thrown as ApiConflictError).errors).to.eql([{ securityRuleIds: [securityRuleId] }]);
    expect(await getRowsWithDates()).to.eql(before);
  });

  it('adds to an open row of the same source without changing its dates', async () => {
    await addRule(reviewA, [featureIds[0]]);
    // Effective two days ago, no end date: open.
    await setSecurityAssignmentDates(connection, featureIds[0], securityRuleId, {
      effectiveInDays: -2,
      endInDays: null
    });
    const [before] = await getRowsWithDates();

    await addRule(reviewA, [featureIds[1]]);

    const [after] = await getRowsWithDates();
    expect(after.feature_ids).to.eql(featureIds);
    expect([after.record_effective_date, after.record_end_date]).to.eql([before.record_effective_date, null]);
    expect(await getActivelyAssignedFeatureIds()).to.eql(featureIds);
  });

  it('a repeat of an add whose features an ending row of the same source already holds is not refused', async () => {
    await addRule(reviewA, featureIds);
    await setSecurityAssignmentDates(connection, featureIds[0], securityRuleId, { endInDays: 7 });
    const before = await getRowsWithDates();

    // Both features are in an active row, so the add has nothing to write and no row to merge into.
    await addRule(reviewA, featureIds);

    expect(await getRowsWithDates()).to.eql(before);
  });
});
