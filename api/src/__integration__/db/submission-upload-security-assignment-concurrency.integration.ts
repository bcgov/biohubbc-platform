// Integration test for two administrators adding the same security rule to one upload at the same time.
//
// Each add ORs its features into the rule's bitmap row for the review. Two adds that run together must both
// land: neither may overwrite the other's ids, and neither may fail on the row the other one creates. From two
// reviews, a feature both name must end up in one review's bitmap only: the per-upload assignment lock makes the
// second add wait for the first and then see what it committed (SIMSBIOHUB-1223; the per-feature rows' unique key
// did this before).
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
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { getSecurityAssignmentBitmapRows } from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

describe('Submission upload security assignment concurrent adds (integration)', function () {
  this.timeout(30000);

  let submissionId: number | undefined;
  let submissionUploadId: string | undefined;
  /** Six current features of the upload, in id order. */
  let featureIds: number[];
  let reviewId: string;
  /** A second security review of the same upload. */
  let otherReviewId: string;
  let securityRuleId: number;
  let openConnections: IDBConnection[];

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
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

      const reviewService = new SubmissionUploadReviewService(fixtureConnection);
      const reviewIds: string[] = [];
      for (const name of ['Concurrent adds review', 'Concurrent adds other review']) {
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
      [reviewId, otherReviewId] = reviewIds;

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
      // The writers still write the per-feature rows beside the bitmaps.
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
   * Open a connection of its own for one add. The caller commits it.
   *
   * @returns {Promise<IDBConnection>} The open connection.
   */
  async function openWriterConnection(): Promise<IDBConnection> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    // Fail fast instead of hanging if the two adds block each other for good.
    await connection.sql(SQL`SET LOCAL lock_timeout = '10s';`);

    return connection;
  }

  /**
   * Add the fixture rule to the given features from a review, as the PUT handler does, without committing.
   *
   * @param {IDBConnection} connection The add's own connection.
   * @param {string} submissionUploadReviewId The review that adds the rule.
   * @param {number[]} ids Features of the fixture upload to assign.
   * @param {string} [uploadId] The fixture upload's id as the request spells it. Defaults to the stored spelling.
   * @returns {Promise<void>} Resolves once the add has run.
   */
  async function addRule(
    connection: IDBConnection,
    submissionUploadReviewId: string,
    ids: number[],
    uploadId = String(submissionUploadId)
  ): Promise<void> {
    await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
      Number(submissionId),
      uploadId,
      submissionUploadReviewId,
      securityRuleId,
      ids
    );
  }

  /**
   * Add the fixture rule to the given features on a connection of its own, then commit.
   *
   * @param {number[]} ids Features of the fixture upload to assign.
   * @returns {Promise<void>} Resolves once the add is committed.
   */
  async function addRuleAndCommit(ids: number[]): Promise<void> {
    const connection = await openWriterConnection();
    await addRule(connection, reviewId, ids);
    await connection.commit();
  }

  /**
   * Wait until a session is waiting for an advisory lock, on a connection of its own.
   *
   * @returns {Promise<boolean>} Whether a waiter was seen within five seconds.
   */
  async function waitForAdvisoryLockWaiter(): Promise<boolean> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();

    for (let attempt = 0; attempt < 50; attempt++) {
      const waiting = await connection.sql<{ waiting: boolean }>(SQL`
        SELECT EXISTS (
          SELECT 1
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        ) AS waiting;
      `);
      if (waiting.rows[0].waiting) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return false;
  }

  /**
   * Read the committed bitmap rows of the fixture upload on a fresh connection.
   *
   * @returns {Promise<Record<string, number[]>>} The feature ids each review's row holds for the fixture rule,
   *   keyed by review id.
   */
  async function readCommittedBitmaps(): Promise<Record<string, number[]>> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    const rows = await getSecurityAssignmentBitmapRows(connection, String(submissionUploadId));
    expect(
      rows.every((row) => row.security_rule_id === securityRuleId && row.submission_upload_security_id === null),
      'every bitmap row of the upload belongs to the fixture rule and to a review'
    ).to.equal(true);

    return Object.fromEntries(rows.map((row) => [String(row.submission_upload_review_id), row.feature_ids]));
  }

  it('AC3 disjoint sets: the rule bitmap holds both calls ids', async () => {
    const [first, second, third, fourth, fifth, sixth] = featureIds;

    await Promise.all([addRuleAndCommit([first, second, third]), addRuleAndCommit([fourth, fifth, sixth])]);

    expect(await readCommittedBitmaps()).to.eql({ [reviewId]: featureIds });
  });

  it('AC3 overlapping sets: the rule bitmap holds the union of both calls ids', async () => {
    const [first, second, third, fourth, fifth] = featureIds;

    await Promise.all([addRuleAndCommit([first, second, third, fourth]), addRuleAndCommit([third, fourth, fifth])]);

    expect(await readCommittedBitmaps()).to.eql({ [reviewId]: [first, second, third, fourth, fifth] });
  });

  it('two reviews adding overlapping sets at once: the second waits for the first, and each feature is in one review bitmap', async () => {
    const [first, second, third, fourth, fifth] = featureIds;
    const firstWriter = await openWriterConnection();
    const secondWriter = await openWriterConnection();

    // The first add has run and holds the upload's assignment lock until it commits.
    await addRule(firstWriter, reviewId, [first, second, third, fourth]);
    // The second starts while the first is uncommitted. Without the lock it would read the bitmaps as they were
    // before the first add and assign the third and fourth features under its own review as well.
    const secondAdd = addRule(secondWriter, otherReviewId, [third, fourth, fifth]);
    // Mark it handled now; it is awaited below, after the first writer commits.
    secondAdd.catch(() => undefined);

    expect(await waitForAdvisoryLockWaiter(), 'the second add waits for an advisory lock').to.equal(true);

    await firstWriter.commit();
    await secondAdd;
    await secondWriter.commit();

    expect(await readCommittedBitmaps()).to.eql({
      [reviewId]: [first, second, third, fourth],
      [otherReviewId]: [fifth]
    });
  });

  describe('two spellings of one upload id take the same lock', () => {
    it('the lock taken with an upper-case id is waited for by the lower-case id', async () => {
      const lowerCaseId = String(submissionUploadId).toLowerCase();
      const upperCaseId = lowerCaseId.toUpperCase();
      expect(upperCaseId).to.not.equal(lowerCaseId);
      const firstWriter = await openWriterConnection();
      const secondWriter = await openWriterConnection();

      await new SubmissionFeatureSecurityRepository(firstWriter).lockSecurityAssignmentUpload(upperCaseId);
      const secondLock = new SubmissionFeatureSecurityRepository(secondWriter).lockSecurityAssignmentUpload(
        lowerCaseId
      );
      // Mark it handled now; it is awaited below, after the first writer commits.
      secondLock.catch(() => undefined);

      expect(await waitForAdvisoryLockWaiter(), 'the lower-case spelling waits for the upper-case one').to.equal(true);

      await firstWriter.commit();
      await secondLock;
    });

    it('two reviews adding overlapping sets at once, one with an upper-case upload id: each feature is in one review bitmap', async () => {
      const [first, second, third, fourth, fifth] = featureIds;
      const firstWriter = await openWriterConnection();
      const secondWriter = await openWriterConnection();

      await addRule(firstWriter, reviewId, [first, second, third, fourth]);
      // The same upload, spelled as a request may spell it. Keyed on the spelling, the lock would not make this add
      // wait, and it would assign the third and fourth features under its own review as well.
      const secondAdd = addRule(
        secondWriter,
        otherReviewId,
        [third, fourth, fifth],
        String(submissionUploadId).toUpperCase()
      );
      secondAdd.catch(() => undefined);

      expect(await waitForAdvisoryLockWaiter(), 'the second add waits for an advisory lock').to.equal(true);

      await firstWriter.commit();
      await secondAdd;
      await secondWriter.commit();

      expect(await readCommittedBitmaps()).to.eql({
        [reviewId]: [first, second, third, fourth],
        [otherReviewId]: [fifth]
      });
    });
  });
});
