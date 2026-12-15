// Integration test for two administrators adding the same security rule to one upload at the same time.
//
// Each add ORs its features into the rule's bitmap row for the review. Two adds that run together must both
// land: neither may overwrite the other's ids, and neither may fail on the row the other one creates.
//
// The race is only observable across sessions, so this one COMMITS: fixtures are committed on their own
// connection, each add runs and commits on its own connection, and everything committed is deleted
// explicitly in FK order after each test, whether or not it passed.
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

describe('Submission upload security assignment concurrent adds (integration)', function () {
  this.timeout(30000);

  let submissionId: number | undefined;
  let submissionUploadId: string | undefined;
  /** Six current features of the upload, in id order. */
  let featureIds: number[];
  let reviewId: string;
  let securityRuleId: number;
  let openConnections: IDBConnection[];

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    submissionId = undefined;
    submissionUploadId = undefined;
    openConnections = [];

    const fixtureConnection = getAPIUserDBConnection();

    try {
      await fixtureConnection.open();
      submissionId = await createTestSubmission(fixtureConnection);
      submissionUploadId = await createTestUpload(fixtureConnection, submissionId);

      const rule = await fixtureConnection.sql(
        SQL`SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL ORDER BY security_rule_id LIMIT 1`
      );
      securityRuleId = rule.rows[0].security_rule_id;

      const features = await fixtureConnection.sql(SQL`
        INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
        SELECT
          ${submissionId},
          ${submissionUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
          '{}'::jsonb,
          2,
          NULL
        FROM generate_series(1, 6)
        RETURNING submission_feature_id;
      `);
      featureIds = features.rows.map((row) => row.submission_feature_id as number).sort((a, b) => a - b);

      const review = await new SubmissionUploadReviewService(fixtureConnection).insertSubmissionUploadReview(
        submissionId,
        {
          submission_upload_id: submissionUploadId,
          name: 'Concurrent adds review',
          description: null,
          scope: SubmissionUploadReviewScope.SECURITY,
          status: SubmissionUploadReviewStatus.IN_PROGRESS,
          requested_by: null
        }
      );
      reviewId = review.submission_upload_review_id;

      await fixtureConnection.commit();
    } finally {
      fixtureConnection.release();
    }
  });

  afterEach(async () => {
    sinon.restore();

    try {
      for (const connection of openConnections) {
        await connection.rollback();
        connection.release();
      }
    } finally {
      await deleteCommittedRows();
    }
  });

  /**
   * Delete everything this test committed, in FK order. The upload, ticket and team scaffolding the fixture
   * helpers create is not submission-anchored and stays behind as inert rows.
   *
   * @returns {Promise<void>} Resolves once the rows are deleted and the delete is committed.
   */
  async function deleteCommittedRows(): Promise<void> {
    if (submissionId === undefined) {
      return;
    }

    const cleanupConnection = getAPIUserDBConnection();

    try {
      await cleanupConnection.open();
      await cleanupConnection.sql(SQL`
        DELETE FROM submission_upload_security_assignment
        WHERE submission_upload_id IN (
          SELECT submission_upload_id FROM submission_upload WHERE submission_id = ${submissionId}
        );
      `);
      await cleanupConnection.sql(SQL`
        DELETE FROM submission_feature_security
        WHERE submission_feature_id IN (
          SELECT submission_feature_id FROM submission_feature WHERE submission_id = ${submissionId}
        );
      `);
      await cleanupConnection.sql(SQL`DELETE FROM submission_feature WHERE submission_id = ${submissionId};`);
      await cleanupConnection.sql(SQL`
        DELETE FROM submission_upload_review
        WHERE submission_upload_id IN (
          SELECT submission_upload_id FROM submission_upload WHERE submission_id = ${submissionId}
        );
      `);
      await cleanupConnection.sql(SQL`
        DELETE FROM submission_upload_status
        WHERE submission_upload_id IN (
          SELECT submission_upload_id FROM submission_upload WHERE submission_id = ${submissionId}
        );
      `);
      await cleanupConnection.sql(SQL`DELETE FROM submission_upload WHERE submission_id = ${submissionId};`);
      await cleanupConnection.sql(SQL`DELETE FROM submission WHERE submission_id = ${submissionId};`);
      await cleanupConnection.commit();
    } finally {
      cleanupConnection.release();
    }
  }

  /**
   * Add the fixture rule to the given features on a connection of its own, then commit.
   *
   * @param {number[]} ids Features of the fixture upload to assign.
   * @returns {Promise<void>} Resolves once the add is committed.
   */
  async function addRuleAndCommit(ids: number[]): Promise<void> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    // Fail fast instead of hanging if the two adds block each other for good.
    await connection.sql(SQL`SET LOCAL lock_timeout = '10s';`);
    await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
      Number(submissionId),
      String(submissionUploadId),
      reviewId,
      securityRuleId,
      ids
    );
    await connection.commit();
  }

  /**
   * Read the committed state on a fresh connection.
   *
   * @returns {Promise<{ bitmaps: number[][]; mismatches: unknown[] }>} The upload's bitmaps and its parity mismatches.
   */
  async function readCommittedState(): Promise<{ bitmaps: number[][]; mismatches: unknown[] }> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    const rows = await getSecurityAssignmentBitmapRows(connection, String(submissionUploadId));
    expect(
      rows.every((row) => row.security_rule_id === securityRuleId && row.submission_upload_review_id === reviewId),
      'every bitmap row of the upload belongs to the fixture rule and review'
    ).to.equal(true);
    return {
      bitmaps: rows.map((row) => row.feature_ids),
      mismatches: await getSecurityAssignmentParityMismatches(connection, String(submissionUploadId))
    };
  }

  it('AC3 disjoint sets: the rule bitmap holds both calls ids', async () => {
    const [first, second, third, fourth, fifth, sixth] = featureIds;

    await Promise.all([addRuleAndCommit([first, second, third]), addRuleAndCommit([fourth, fifth, sixth])]);

    const state = await readCommittedState();
    expect(state.mismatches, 'parity mismatches after two disjoint adds').to.eql([]);
    expect(state.bitmaps).to.eql([featureIds]);
  });

  it('AC3 overlapping sets: the rule bitmap holds the union of both calls ids', async () => {
    const [first, second, third, fourth, fifth, sixth] = featureIds;

    await Promise.all([addRuleAndCommit([first, second, third, fourth]), addRuleAndCommit([third, fourth, fifth])]);

    const state = await readCommittedState();
    expect(state.mismatches, 'parity mismatches after two overlapping adds').to.eql([]);
    expect(state.bitmaps).to.eql([[first, second, third, fourth, fifth]]);
    expect(state.bitmaps.flat()).to.not.include(sixth);
  });
});
