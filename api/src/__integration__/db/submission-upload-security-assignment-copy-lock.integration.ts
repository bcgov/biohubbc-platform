// Integration test for the successor copy running beside a review that adds a rule to one of its baselines.
//
// When a replacement upload is reconciled, the rules of each baseline feature are copied to its successor
// occurrence. The copy reads the assignment bitmaps of the baselines' uploads. A review can add a rule to a
// baseline at the same moment; if that add committed after the copy had read, the successor would not get the
// rule, and once the successor is approved the feature would be published without it. So the copy takes the
// assignment lock of every upload that holds a baseline, together with the successor upload's, before it reads:
// the add either commits first and is copied, or waits until the copy has committed.
// Approval copies again, from the published features it is about to end, and takes the same locks.
//
// The race is only observable across sessions, so this one COMMITS: fixtures are committed on their own
// connection, the copy and the add each run on a connection of their own, and everything committed is deleted
// explicitly in FK order after each test, whether or not it passed.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionValidationService } from '../../services/submission-validation-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { getSecurityAssignmentBitmapRows } from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

describe('Submission upload security successor copy beside a baseline add (integration)', function () {
  this.timeout(30000);

  let submissionId: number | undefined;
  /** The published upload that holds the baseline feature. */
  let baselineUploadId: string;
  /** The pending replacement upload that holds the successor occurrence. */
  let successorUploadId: string;
  let baselineFeatureId: number;
  let successorFeatureId: number;
  /** A security review of the baseline upload. */
  let reviewId: string;
  let securityRuleId: number;
  let openConnections: IDBConnection[];

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SubmissionUploadService.dependencies, 'publishComputeSubmissionFeatureClosureJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    submissionId = undefined;
    openConnections = [];

    const fixtureConnection = getAPIUserDBConnection();

    try {
      await fixtureConnection.open();
      submissionId = await createTestSubmission(fixtureConnection);
      baselineUploadId = await createTestUpload(fixtureConnection, submissionId);
      successorUploadId = await createTestUpload(fixtureConnection, submissionId);

      const rule = await fixtureConnection.sql(
        SQL`SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL ORDER BY security_rule_id LIMIT 1`
      );
      securityRuleId = rule.rows[0].security_rule_id;

      // A published feature, and the pending occurrence that reconciliation classified as its successor.
      const baseline = await fixtureConnection.sql(SQL`
        INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date, source_id)
        VALUES (
          ${submissionId},
          ${baselineUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
          '{}'::jsonb,
          2,
          now(),
          'copy-lock'
        )
        RETURNING submission_feature_id;
      `);
      baselineFeatureId = baseline.rows[0].submission_feature_id;
      const successor = await fixtureConnection.sql(SQL`
        INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date, source_id, reconciliation, baseline_submission_feature_id)
        VALUES (
          ${submissionId},
          ${successorUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
          '{}'::jsonb,
          2,
          NULL,
          'copy-lock',
          'modified',
          ${baselineFeatureId}
        )
        RETURNING submission_feature_id;
      `);
      successorFeatureId = successor.rows[0].submission_feature_id;

      const review = await new SubmissionUploadReviewService(fixtureConnection).insertSubmissionUploadReview(
        submissionId,
        {
          submission_upload_id: baselineUploadId,
          name: 'Baseline add review',
          description: null,
          scope: SubmissionUploadReviewScope.SECURITY,
          status: SubmissionUploadReviewStatus.IN_PROGRESS,
          requested_by: null
        }
      );
      reviewId = review.submission_upload_review_id;

      // The successor upload is ready for the approval job: indexed, validated, and with its approval requested.
      await fixtureConnection.sql(SQL`
        UPDATE submission_upload SET status = 'indexed', decision = 'approving'
        WHERE submission_upload_id = ${successorUploadId}::uuid;
      `);
      const validationService = new SubmissionValidationService(fixtureConnection);
      const validationJobId = randomUUID();
      await validationService.createSubmissionValidation(successorUploadId, submissionId, validationJobId);
      await validationService.updateSubmissionValidationStatus(validationJobId, 'completed', {});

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
      await cleanupConnection.sql(SQL`DELETE FROM submission_validation WHERE submission_id = ${submissionId};`);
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
   * Open a connection of its own for one writer. The caller commits it.
   *
   * @returns {Promise<IDBConnection>} The open connection.
   */
  async function openWriterConnection(): Promise<IDBConnection> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    // Fail fast instead of hanging if the two writers block each other for good.
    await connection.sql(SQL`SET LOCAL lock_timeout = '10s';`);

    return connection;
  }

  /**
   * Add the fixture rule to the baseline feature from the review, as the PUT handler does, without committing.
   *
   * @param {IDBConnection} connection The add's own connection.
   * @returns {Promise<void>} Resolves once the add has run.
   */
  async function addRuleToBaseline(connection: IDBConnection): Promise<void> {
    await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
      Number(submissionId),
      baselineUploadId,
      reviewId,
      securityRuleId,
      [baselineFeatureId]
    );
  }

  /**
   * Copy the baselines' rules to the successor upload, as the reconciliation job does, without committing.
   *
   * @param {IDBConnection} connection The copy's own connection.
   * @returns {Promise<void>} Resolves once the copy has run.
   */
  async function copyToSuccessor(connection: IDBConnection): Promise<void> {
    await new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
      Number(submissionId),
      successorUploadId,
      'baseline'
    );
  }

  /**
   * Approve the successor upload as the approval job does, without committing.
   *
   * The stored baseline is cleared first, so the copy can only pair the features by what is published.
   *
   * @param {IDBConnection} connection The approval's own connection.
   * @returns {Promise<void>} Resolves once the approval has been applied.
   */
  async function approveSuccessor(connection: IDBConnection): Promise<void> {
    await connection.sql(SQL`
      UPDATE submission_feature SET baseline_submission_feature_id = NULL
      WHERE submission_feature_id = ${successorFeatureId};
    `);
    await new SubmissionUploadService(connection).applySubmissionUploadApproval(successorUploadId);
    const applied = await connection.sql(SQL`
      SELECT decision FROM submission_upload WHERE submission_upload_id = ${successorUploadId}::uuid;
    `);
    expect(applied.rows[0].decision, 'the approval was applied').to.equal('approved');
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
   * Read the committed bitmap rows of an upload on a fresh connection.
   *
   * @param {string} submissionUploadId The upload to read.
   * @returns {Promise<[number, string | null, number[]][]>} Each row as rule, review and feature ids.
   */
  async function readCommittedRows(submissionUploadId: string): Promise<[number, string | null, number[]][]> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    const rows = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);

    return rows.map((row) => [row.security_rule_id, row.submission_upload_review_id, row.feature_ids]);
  }

  it('the copy locks the successor upload and each baseline upload once, in uuid order', async () => {
    const connection = await openWriterConnection();

    const uploads = await new SubmissionFeatureSecurityRepository(
      connection
    ).getSubmissionFeatureSecurityCopyLockUploads(successorUploadId.toUpperCase(), 'baseline');

    const expected = await connection.sql<{ submission_upload_id: string }>(SQL`
      SELECT id::text AS submission_upload_id
      FROM unnest(ARRAY[${baselineUploadId}::uuid, ${successorUploadId}::uuid]) AS id
      ORDER BY id;
    `);
    expect(uploads).to.eql(expected.rows);
  });

  it('a copy waits for a review add on a baseline upload that is in flight, and copies the rule it added', async () => {
    const addWriter = await openWriterConnection();
    const copyWriter = await openWriterConnection();

    // The add has run and holds the baseline upload's assignment lock until it commits.
    await addRuleToBaseline(addWriter);
    // The copy starts while the add is uncommitted. Without the baseline upload's lock it would read the baseline's
    // bitmaps as they were before the add, and the successor would not get the rule.
    const copy = copyToSuccessor(copyWriter);
    // Mark it handled now; it is awaited below, after the add commits.
    copy.catch(() => undefined);

    expect(await waitForAdvisoryLockWaiter(), 'the copy waits for an advisory lock').to.equal(true);

    await addWriter.commit();
    await copy;
    await copyWriter.commit();

    expect(await readCommittedRows(baselineUploadId)).to.eql([[securityRuleId, reviewId, [baselineFeatureId]]]);
    expect(await readCommittedRows(successorUploadId), 'the successor carries the rule the add committed').to.eql([
      [securityRuleId, reviewId, [successorFeatureId]]
    ]);
  });

  it('a review add on a baseline upload waits for a successor copy in flight', async () => {
    const copyWriter = await openWriterConnection();
    const addWriter = await openWriterConnection();

    // The copy has run and holds the assignment locks of the successor upload and the baseline upload.
    await copyToSuccessor(copyWriter);
    // The add starts while the copy is uncommitted. It must not commit inside the copy's transaction, between the
    // copy's read of the baseline and its commit.
    const add = addRuleToBaseline(addWriter);
    // Mark it handled now; it is awaited below, after the copy commits.
    add.catch(() => undefined);

    expect(await waitForAdvisoryLockWaiter(), 'the add waits for an advisory lock').to.equal(true);
    expect(await readCommittedRows(baselineUploadId), 'the add has not committed while the copy is open').to.eql([]);

    await copyWriter.commit();
    await add;
    await addWriter.commit();

    // The copy ran first and found no rule to copy; the add then committed on the baseline.
    expect(await readCommittedRows(baselineUploadId)).to.eql([[securityRuleId, reviewId, [baselineFeatureId]]]);
    expect(await readCommittedRows(successorUploadId)).to.eql([]);
  });
  it('an approval waits for a review add on the published upload that is in flight, and copies the rule it added', async () => {
    const addWriter = await openWriterConnection();
    const approvalWriter = await openWriterConnection();

    // The add has run and holds the published upload's assignment lock until it commits.
    await addRuleToBaseline(addWriter);
    // The approval starts while the add is uncommitted. Without the published upload's lock it would end the
    // published feature and publish its replacement without the rule.
    const approval = approveSuccessor(approvalWriter);
    // Mark it handled now; it is awaited below, after the add commits.
    approval.catch(() => undefined);

    expect(await waitForAdvisoryLockWaiter(), 'the approval waits for an advisory lock').to.equal(true);

    await addWriter.commit();
    await approval;
    await approvalWriter.commit();

    expect(await readCommittedRows(successorUploadId), 'the replacement carries the rule the add committed').to.eql([
      [securityRuleId, reviewId, [successorFeatureId]]
    ]);
  });

  it('a review add on the published upload waits for an approval in flight, and is refused for the feature it ended', async () => {
    const approvalWriter = await openWriterConnection();
    const addWriter = await openWriterConnection();

    // The approval has copied, ended the published feature and published its replacement, and holds both uploads'
    // assignment locks until it commits.
    await approveSuccessor(approvalWriter);
    // The add starts while the approval is uncommitted. It must not commit between the approval's copy and its
    // commit: the rule would be saved on the feature the approval ends, and never reach the replacement.
    const add = addRuleToBaseline(addWriter).then(
      () => 'saved',
      (error: unknown) => error
    );

    expect(await waitForAdvisoryLockWaiter(), 'the add waits for an advisory lock').to.equal(true);

    await approvalWriter.commit();
    // The add ran after the approval: the feature it names has ended, and the request is told so.
    expect(await add, 'the add').to.be.instanceOf(ApiConflictError);
    await addWriter.commit();

    expect(await readCommittedRows(baselineUploadId), 'the ended feature').to.eql([]);
    expect(await readCommittedRows(successorUploadId)).to.eql([]);
  });
});
