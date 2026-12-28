// Integration test for the locks that keep stored coverage right when security assignments change at the same time
// as each other, as the closure job, or as reconciliation.
//
// - Two writers of one upload: a recompute also covers the rule's rows from other reviews, which its writer did
//   not change. Without a lock of their own, both writers would want to update both rows while each held one of
//   them. The upload's assignment lock makes the second wait for the first, so both commit and every row ends up
//   with fresh coverage. Writers of different uploads of one submission do not wait for each other.
// - A writer and the closure job: each computes coverage from what the other writes, so whichever gets the
//   submission's coverage lock second must see the other's work. A request does not wait for it for long.
// - A writer, the closure job and reconciliation together must not deadlock.
// - A request on an upload and a job that holds the feature state or the upload's row: the request is refused
//   after a few seconds, and lets go of the rows it holds.
//
// Locks are only observable across sessions, so this one COMMITS: fixtures are committed on their own
// connection, each writer and job runs and commits on its own connection, and everything committed is deleted
// explicitly in FK order after each test, whether or not it passed. The order of events is fixed by holding a
// transaction open and by watching `pg_locks`, not by sleeping.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import PgBoss from 'pg-boss';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import {
  SECURITY_ASSIGNMENT_UPLOAD_LOCK_PREFIX,
  SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED,
  SECURITY_COVERAGE_LOCK_PREFIX,
  SECURITY_COVERAGE_LOCK_SEED,
  SUBMISSION_ACTIVE_STATE_LOCK_PREFIX,
  SUBMISSION_ACTIVE_STATE_LOCK_SEED
} from '../../constants/database-lock-keys';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { ensureHTTPError } from '../../errors/http-error';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { UploadStatusEnum } from '../../models/upload';
import {
  computeSubmissionFeatureClosureJobHandler,
  IComputeSubmissionFeatureClosureJobData
} from '../../queue/jobs/compute-submission-feature-closure-job';
import { withConnection } from '../../queue/with-connection';
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionUploadReconciliationService } from '../../services/reconciliation/submission-upload-reconciliation-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionService } from '../../services/submission-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { UploadService } from '../../services/upload/upload-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { getSecurityAssignmentBitmapRows, getSecurityCoverageRows } from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** A point where work waits until the test opens it. */
interface Gate {
  opened: Promise<void>;
  open: () => void;
}

/** Committed coverage of one assignment row, beside a fresh computation of it. */
interface CommittedCoverage {
  rule: number;
  stored: number[] | null;
  fresh: number[];
}

describe('Submission upload security coverage locks (integration)', function () {
  // Includes a request that waits the full coverage lock timeout (5 s) before it is refused.
  this.timeout(30000);

  let submissionId: number | undefined;
  let submissionUploadId: string;
  let reviewId: string;
  /** Two rules, each assigned to its own two features of the upload. */
  let assignments: Array<{ securityRuleId: number; featureIds: number[] }>;
  /** A rule assigned to nothing. Adding it inserts a new assignment row, so adds meet no existing row's lock. */
  let unassignedRuleId: number;
  let openConnections: IDBConnection[];
  let gates: Gate[];
  /** Writers and jobs the test started, each on a connection of its own. */
  let startedWork: Array<Promise<void>>;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    submissionId = undefined;
    openConnections = [];
    gates = [];
    startedWork = [];

    const fixtureConnection = getAPIUserDBConnection();

    try {
      await fixtureConnection.open();
      const newSubmissionId = await createTestSubmission(fixtureConnection);
      submissionUploadId = await createTestUpload(fixtureConnection, newSubmissionId);

      const rules = await fixtureConnection.sql(
        SQL`SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL ORDER BY security_rule_id LIMIT 3`
      );
      const features = await fixtureConnection.sql(SQL`
        INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
        SELECT
          ${newSubmissionId},
          ${submissionUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
          '{}'::jsonb,
          2,
          now()
        FROM generate_series(1, 4)
        RETURNING submission_feature_id;
      `);
      const featureIds = features.rows.map((row) => row.submission_feature_id as number).sort((a, b) => a - b);
      assignments = [
        { securityRuleId: rules.rows[0].security_rule_id, featureIds: featureIds.slice(0, 2) },
        { securityRuleId: rules.rows[1].security_rule_id, featureIds: featureIds.slice(2) }
      ];
      unassignedRuleId = rules.rows[2].security_rule_id;

      const review = await new SubmissionUploadReviewService(fixtureConnection).insertSubmissionUploadReview(
        newSubmissionId,
        {
          submission_upload_id: submissionUploadId,
          name: 'Concurrent coverage review',
          description: null,
          scope: SubmissionUploadReviewScope.SECURITY,
          status: SubmissionUploadReviewStatus.IN_PROGRESS,
          requested_by: null
        }
      );
      reviewId = review.submission_upload_review_id;

      // Compute coverage from a built closure, then delete the closure as approval does: the stored coverage of
      // both rows is now out of date.
      const closureService = new SubmissionFeatureClosureService(fixtureConnection);
      await closureService.computeClosureForSubmission(newSubmissionId);
      const reviewSecurityService = new SubmissionUploadReviewSecurityService(fixtureConnection);
      for (const { securityRuleId, featureIds: assignedIds } of assignments) {
        await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
          newSubmissionId,
          submissionUploadId,
          reviewId,
          securityRuleId,
          assignedIds
        );
      }
      await closureService.invalidateClosureForSubmission(newSubmissionId);

      await fixtureConnection.commit();
      submissionId = newSubmissionId;
    } finally {
      fixtureConnection.release();
    }
  });

  afterEach(async () => {
    try {
      // A failed test can leave work held or waiting. Let all of it end before the cleanup, with the queue still
      // stubbed, so nothing commits after the rows are deleted.
      gates.forEach((gate) => gate.open());
      await Promise.allSettled(startedWork);
      sinon.restore();
      for (const connection of openConnections) {
        await connection.rollback();
        connection.release();
      }
    } finally {
      await deleteCommittedRows();
    }
  });

  /**
   * Delete everything this test committed, in FK order, including the uploads, tickets and teams the fixture
   * helpers create. Only the one ticket team that all integration fixtures share stays.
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
      // These rows point to no submission, so read which ones are ours while the rows that use them exist.
      const uploads = await cleanupConnection.sql(
        SQL`SELECT upload_id, ticket_id, team_id FROM submission_upload WHERE submission_id = ${submissionId};`
      );
      const submissions = await cleanupConnection.sql(
        SQL`SELECT team_id FROM submission WHERE submission_id = ${submissionId};`
      );
      const uploadIds = uploads.rows.map((row) => row.upload_id);
      const ticketIds = uploads.rows.map((row) => row.ticket_id);
      const teamIds = [...uploads.rows, ...submissions.rows].map((row) => row.team_id);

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
      await cleanupConnection.sql(SQL`
        DELETE FROM submission_feature_closure
        WHERE source_submission_feature_id IN (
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
      await cleanupConnection.sql(SQL`DELETE FROM upload WHERE upload_id = ANY(${uploadIds}::uuid[]);`);
      await cleanupConnection.sql(SQL`DELETE FROM ticket_status WHERE ticket_id = ANY(${ticketIds}::uuid[]);`);
      await cleanupConnection.sql(SQL`DELETE FROM ticket WHERE ticket_id = ANY(${ticketIds}::uuid[]);`);
      await cleanupConnection.sql(SQL`DELETE FROM team_member WHERE team_id = ANY(${teamIds}::uuid[]);`);
      await cleanupConnection.sql(SQL`DELETE FROM team WHERE team_id = ANY(${teamIds}::uuid[]);`);
      await cleanupConnection.commit();
    } finally {
      cleanupConnection.release();
    }
  }

  /**
   * Make a committed assignment one of another rule, recorded by a second review, with its stored coverage kept.
   *
   * @param {{ securityRuleId: number; featureIds: number[] }} assignment Fixture assignment to move.
   * @param {number} securityRuleId Rule it becomes an assignment of.
   * @returns {Promise<void>} Resolves once the move is committed.
   */
  async function moveAssignmentToAnotherReview(
    assignment: { securityRuleId: number; featureIds: number[] },
    securityRuleId: number
  ): Promise<void> {
    await withConnection(async (connection) => {
      const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(
        Number(submissionId),
        {
          submission_upload_id: submissionUploadId,
          name: 'Second concurrent coverage review',
          description: null,
          scope: SubmissionUploadReviewScope.SECURITY,
          status: SubmissionUploadReviewStatus.IN_PROGRESS,
          requested_by: null
        }
      );
      await connection.sql(SQL`
        UPDATE submission_upload_security_assignment
        SET security_rule_id = ${securityRuleId}, submission_upload_review_id = ${review.submission_upload_review_id}::uuid
        WHERE submission_upload_id = ${submissionUploadId}::uuid AND security_rule_id = ${assignment.securityRuleId};
      `);
    });
  }

  /**
   * Reset the security of the given features on a connection of its own, then commit.
   *
   * @param {number[]} ids Features of the fixture upload to reset.
   * @returns {Promise<void>} Resolves once the reset is committed.
   */
  async function resetAndCommit(ids: number[]): Promise<void> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    try {
      await new SubmissionUploadReviewSecurityService(connection).deleteSubmissionUploadReviewSecurityAssignments(
        Number(submissionId),
        submissionUploadId,
        reviewId,
        ids
      );
      await connection.commit();
    } catch (error) {
      // Let go of the row locks at once, so the other writer is not refused as well.
      await connection.rollback();
      throw error;
    }
  }

  /**
   * Read the committed assigned rule rows with their stored and fresh coverage, on a fresh connection.
   *
   * @returns {Promise<CommittedCoverage[]>} One entry per row.
   */
  async function readCommittedCoverage(): Promise<CommittedCoverage[]> {
    const connection = getAPIUserDBConnection();
    openConnections.push(connection);
    await connection.open();
    const rows = await getSecurityCoverageRows(connection, Number(submissionId));
    return rows
      .map((row) => ({
        rule: row.security_rule_id,
        stored: row.coverage_feature_ids,
        fresh: row.expected_feature_ids
      }))
      .sort((a, b) => a.rule - b.rule);
  }

  /**
   * Create a gate. Any gate the test leaves closed is opened after it.
   *
   * @returns {Gate} The closed gate.
   */
  function createGate(): Gate {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const gate = { opened, open };
    gates.push(gate);
    return gate;
  }

  /**
   * Start work that the test does not wait for yet. It is always waited for before the cleanup.
   *
   * @param {() => Promise<void>} work The work, which ends its own transaction.
   * @returns {Promise<void>} The running work.
   */
  function start(work: () => Promise<void>): Promise<void> {
    const running = work();
    startedWork.push(running);
    // The test asserts the outcome later, if at all. Until then a rejection is not an unhandled one.
    running.catch(() => undefined);
    return running;
  }

  /**
   * Start adding a rule to features of the fixture upload, in a transaction of its own.
   *
   * @param {number} securityRuleId Rule to add.
   * @param {number[]} ids Features to add it to.
   * @param {Promise<void>} [mayCommit] Keeps the finished add uncommitted until it resolves.
   * @returns {Promise<void>} Resolves once the add is committed.
   */
  function startAdd(securityRuleId: number, ids: number[], mayCommit?: Promise<void>): Promise<void> {
    return start(() =>
      withConnection(async (connection) => {
        await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
          Number(submissionId),
          submissionUploadId,
          reviewId,
          securityRuleId,
          ids
        );
        await mayCommit;
      })
    );
  }

  /**
   * Start the real closure job for the fixture upload.
   *
   * @returns {Promise<void>} Resolves once the job is committed.
   */
  function startClosureJob(): Promise<void> {
    return start(async () => {
      await computeSubmissionFeatureClosureJobHandler([
        {
          id: randomUUID(),
          name: 'compute-submission-feature-closure',
          data: { submissionUploadId }
        } as PgBoss.Job<IComputeSubmissionFeatureClosureJobData>
      ]);
    });
  }

  /**
   * Wait until the given number of sessions hold, and the given number wait for, one of the submission's advisory
   * locks, or one keyed by something else when `key` is given. `pg_locks` is read live, so one open transaction
   * sees the others progress.
   *
   * @param {{ prefix: string; seed: number; key?: string }} lock The lock's key prefix and hash seed, and what
   *   it is keyed by when that is not the submission.
   * @param {{ granted: number; waiting: number }} expected Sessions holding and waiting for the lock.
   * @returns {Promise<void>} Resolves once the lock reaches the expected state.
   * @throws {Error} When it does not within four seconds, which is less than a request waits for the lock.
   */
  async function waitForLock(
    lock: { prefix: string; seed: number; key?: string },
    expected: { granted: number; waiting: number }
  ): Promise<void> {
    const key = lock.key ?? String(submissionId);

    await withConnection(async (monitor) => {
      const deadline = Date.now() + 4000;
      let last: unknown;

      while (Date.now() < deadline) {
        const response = await monitor.sql(SQL`
          SELECT
            count(*) FILTER (WHERE granted)::integer AS granted,
            count(*) FILTER (WHERE NOT granted)::integer AS waiting
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND objsubid = 1
            AND ((classid::bigint << 32) | objid::bigint)
              = hashtextextended(${lock.prefix} || ':' || ${key}::text, ${lock.seed});
        `);
        const { granted, waiting } = response.rows[0];

        if (granted === expected.granted && waiting === expected.waiting) {
          return;
        }

        last = { granted, waiting };
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      throw new Error(`Lock ${lock.prefix} did not reach ${JSON.stringify(expected)}: ${JSON.stringify(last)}`);
    });
  }

  const coverageLock = { prefix: SECURITY_COVERAGE_LOCK_PREFIX, seed: SECURITY_COVERAGE_LOCK_SEED };
  const activeStateLock = { prefix: SUBMISSION_ACTIVE_STATE_LOCK_PREFIX, seed: SUBMISSION_ACTIVE_STATE_LOCK_SEED };

  /**
   * The coverage of every row once the closure is rebuilt and the unassigned rule has been added to features. The
   * fixture's features have no descendants, so each row covers what it is assigned to.
   *
   * @param {number[]} addedFeatureIds Features the rule was added to.
   * @returns {CommittedCoverage[]} One entry per row, ordered by rule.
   */
  function coverageAfterAddAndRebuild(addedFeatureIds: number[]): CommittedCoverage[] {
    return [...assignments, { securityRuleId: unassignedRuleId, featureIds: addedFeatureIds }].map(
      ({ securityRuleId, featureIds }) => ({ rule: securityRuleId, stored: featureIds, fresh: featureIds })
    );
  }

  it('two resets of features under one rule from different reviews both commit, and every row has fresh coverage', async () => {
    const [first, second] = assignments;
    const rule = first.securityRuleId;
    await moveAssignmentToAnotherReview(second, rule);
    expect(await readCommittedCoverage(), 'stored coverage is out of date before the resets').to.have.deep.members([
      { rule, stored: first.featureIds, fresh: [] },
      { rule, stored: second.featureIds, fresh: [] }
    ]);

    // Each reset changes its own review's row, then recomputes both rows of the rule. It leaves its row one
    // feature, so both rows remain. The upload's assignment lock lets one in at a time, so neither waits for a
    // row the other changed.
    const results = await Promise.allSettled([
      resetAndCommit([first.featureIds[0]]),
      resetAndCommit([second.featureIds[0]])
    ]);

    expect(
      results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'committed')).sort(),
      'outcome of each reset'
    ).to.eql(['committed', 'committed']);
    expect(await readCommittedCoverage(), 'coverage after both resets').to.eql([
      { rule, stored: [], fresh: [] },
      { rule, stored: [], fresh: [] }
    ]);
  });

  it('an add committed while the closure job waits for the lock is in the coverage the job writes', async () => {
    const featureId = assignments[0].featureIds[0];
    const addMayCommit = createGate();

    // The add runs against the deleted closure, so on its own it stores an empty coverage.
    const add = startAdd(unassignedRuleId, [featureId], addMayCommit.opened);
    await waitForLock(coverageLock, { granted: 1, waiting: 0 });
    const job = startClosureJob();
    await waitForLock(coverageLock, { granted: 1, waiting: 1 });
    addMayCommit.open();
    await Promise.all([add, job]);

    expect(await readCommittedCoverage()).to.eql(coverageAfterAddAndRebuild([featureId]));
  });

  it('an add that waited while the closure job held the lock computes coverage from the new closure', async () => {
    const featureId = assignments[0].featureIds[0];
    const jobMayCommit = createGate();
    const recompute = SubmissionFeatureSecurityService.prototype.recomputeSecurityCoverageForSubmission;
    sinon
      .stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission')
      .callsFake(async function (this: SubmissionFeatureSecurityService, id: number) {
        await recompute.call(this, id);
        await jobMayCommit.opened;
      });

    // The job has recomputed every row it can see. Only the add can compute the coverage of the row it inserts.
    const job = startClosureJob();
    await waitForLock(coverageLock, { granted: 1, waiting: 0 });
    const add = startAdd(unassignedRuleId, [featureId]);
    await waitForLock(coverageLock, { granted: 1, waiting: 1 });
    jobMayCommit.open();
    await Promise.all([job, add]);

    expect(await readCommittedCoverage()).to.eql(coverageAfterAddAndRebuild([featureId]));
  });

  it('a second closure job after a successful one leaves the same closure and rewrites no assignment row', async () => {
    const readState = () =>
      withConnection(async (connection) => {
        const closure = await connection.sql(SQL`
          SELECT c.source_submission_feature_id, c.target_submission_feature_id, c.is_ancestor
          FROM submission_feature_closure c
          JOIN submission_feature sf ON sf.submission_feature_id = c.source_submission_feature_id
          WHERE sf.submission_id = ${submissionId}
          ORDER BY c.source_submission_feature_id, c.target_submission_feature_id;
        `);
        // Includes `revision_count`, which the audit trigger raises on every write.
        return { closure: closure.rows, assignments: await getSecurityCoverageRows(connection, Number(submissionId)) };
      });

    await startClosureJob();
    const afterFirst = await readState();
    expect(afterFirst.closure, 'the self-loops of the four features').to.have.length(4);
    expect(await readCommittedCoverage()).to.eql(
      assignments.map(({ securityRuleId, featureIds }) => ({
        rule: securityRuleId,
        stored: featureIds,
        fresh: featureIds
      }))
    );

    await startClosureJob();

    expect(await readState()).to.eql(afterFirst);
  });

  it('an add is refused with a 409 after the lock timeout while the lock is held exclusively, and saves nothing', async () => {
    const before = await readCommittedCoverage();
    const holderMayCommit = createGate();
    start(() =>
      withConnection(async (connection) => {
        await new SubmissionFeatureSecurityService(connection).recomputeSecurityCoverageForSubmission(
          Number(submissionId)
        );
        await holderMayCommit.opened;
      })
    );
    await waitForLock(coverageLock, { granted: 1, waiting: 0 });

    const startedAt = Date.now();
    let thrown: unknown;
    try {
      await startAdd(unassignedRuleId, assignments[0].featureIds);
    } catch (error) {
      thrown = error;
    }
    const waitedMs = Date.now() - startedAt;

    expect(thrown).to.be.instanceOf(ApiConflictError);
    expect(ensureHTTPError(thrown).status, 'what the API answers with').to.equal(409);
    // It waited for the lock, and stopped at the timeout: the holder has still not committed.
    expect(waitedMs).to.be.within(4000, 10000);
    expect(await readCommittedCoverage(), 'assignment rows').to.eql(before);
  });

  it('while an add is still open, an add on another upload of the submission commits and one on the same upload waits for it', async () => {
    const [first, second] = assignments;
    const firstMayCommit = createGate();
    // A second upload of the submission, with one feature and a security review of its own.
    const other = await withConnection(async (connection) => {
      const uploadId = await createTestUpload(connection, Number(submissionId));
      const feature = await connection.sql(SQL`
        INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, data, data_byte_size, record_effective_date)
        VALUES (
          ${submissionId},
          ${uploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL),
          '{}'::jsonb,
          2,
          now()
        )
        RETURNING submission_feature_id;
      `);
      const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(
        Number(submissionId),
        {
          submission_upload_id: uploadId,
          name: 'Concurrent coverage review of another upload',
          description: null,
          scope: SubmissionUploadReviewScope.SECURITY,
          status: SubmissionUploadReviewStatus.IN_PROGRESS,
          requested_by: null
        }
      );
      return {
        uploadId,
        featureId: feature.rows[0].submission_feature_id as number,
        reviewId: review.submission_upload_review_id
      };
    });
    const assignmentLock = {
      prefix: SECURITY_ASSIGNMENT_UPLOAD_LOCK_PREFIX,
      seed: SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED,
      key: submissionUploadId
    };

    const openAdd = startAdd(unassignedRuleId, [first.featureIds[0]], firstMayCommit.opened);
    await waitForLock(coverageLock, { granted: 1, waiting: 0 });
    await waitForLock(assignmentLock, { granted: 1, waiting: 0 });

    // Another upload: the adds share the coverage lock and could only meet on it or on the other's upload lock.
    await start(() =>
      withConnection(async (connection) => {
        await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
          Number(submissionId),
          other.uploadId,
          other.reviewId,
          unassignedRuleId,
          [other.featureId]
        );
      })
    );
    // The first add still holds both locks, so the add on the other upload did not wait for it.
    await waitForLock(coverageLock, { granted: 1, waiting: 0 });

    // The same upload, another rule: the adds share no assignment row, and the second still waits its turn.
    const sameUploadAdd = startAdd(second.securityRuleId, [first.featureIds[1]]);
    await waitForLock(assignmentLock, { granted: 1, waiting: 1 });
    firstMayCommit.open();
    await Promise.all([openAdd, sameUploadAdd]);

    const rows = await withConnection((connection) => getSecurityAssignmentBitmapRows(connection, submissionUploadId));
    expect(Object.fromEntries(rows.map((row) => [row.security_rule_id, row.feature_ids]))).to.eql({
      [first.securityRuleId]: first.featureIds,
      [second.securityRuleId]: [first.featureIds[1], ...second.featureIds],
      [unassignedRuleId]: [first.featureIds[0]]
    });
    const otherRows = await withConnection((connection) => getSecurityAssignmentBitmapRows(connection, other.uploadId));
    expect(otherRows.map((row) => [row.security_rule_id, row.feature_ids])).to.eql([
      [unassignedRuleId, [other.featureId]]
    ]);
  });

  it('an add does not deadlock with reconciliation of the next upload and a closure job queued between them', async () => {
    const featureId = assignments[0].featureIds[0];
    const nextUploadId = await withConnection(async (connection) => {
      const uploadId = await createTestUpload(connection, Number(submissionId));
      await connection.sql(SQL`
        UPDATE submission_upload
        SET successor_submission_upload_id = ${uploadId}::uuid
        WHERE submission_upload_id = ${submissionUploadId}::uuid;
      `);
      return uploadId;
    });

    const addMayWrite = createGate();
    const insertSecurity = SubmissionFeatureSecurityRepository.prototype.insertSubmissionFeatureSecurity;
    sinon
      .stub(SubmissionFeatureSecurityRepository.prototype, 'insertSubmissionFeatureSecurity')
      .callsFake(async function (this: SubmissionFeatureSecurityRepository, ...args) {
        await addMayWrite.opened;
        return insertSecurity.apply(this, args);
      });

    // The add holds the coverage lock and has not written yet.
    const add = startAdd(unassignedRuleId, [featureId]);
    await waitForLock(coverageLock, { granted: 1, waiting: 0 });
    // The closure job holds the feature-state lock and waits for the add.
    const job = startClosureJob();
    await waitForLock(coverageLock, { granted: 1, waiting: 1 });
    // Reconciliation, as its job runs it, holds the add's upload row and waits for the closure job.
    const reconciliation = start(() =>
      withConnection(async (connection) => {
        await new SubmissionUploadReconciliationService(connection).reconcileSubmissionFeatures(nextUploadId);
        await new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
          Number(submissionId),
          nextUploadId,
          'baseline'
        );
      })
    );
    await waitForLock(activeStateLock, { granted: 1, waiting: 1 });

    // The add's new assignment row has a foreign key to the upload row that reconciliation holds.
    addMayWrite.open();
    const results = await Promise.allSettled([add, job, reconciliation]);

    expect(
      results.map((result) => (result.status === 'rejected' ? String(result.reason) : 'committed')),
      'outcome of the add, the closure job and reconciliation'
    ).to.eql(['committed', 'committed', 'committed']);
    expect(await readCommittedCoverage()).to.eql(coverageAfterAddAndRebuild([featureId]));
  });

  it('an add that waited while its upload was published and the closure rebuilt covers the published features', async () => {
    const featureId = assignments[0].featureIds[0];
    await withConnection(async (connection) => {
      await connection.sql(
        SQL`UPDATE submission_feature SET record_effective_date = NULL WHERE submission_id = ${submissionId};`
      );
    });
    const publishMayCommit = createGate();
    start(() =>
      withConnection(async (connection) => {
        await connection.sql(
          SQL`UPDATE submission_feature SET record_effective_date = now() WHERE submission_id = ${submissionId};`
        );
        await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(Number(submissionId));
        await new SubmissionFeatureSecurityService(connection).recomputeSecurityCoverageForSubmission(
          Number(submissionId)
        );
        await publishMayCommit.opened;
      })
    );
    await waitForLock(coverageLock, { granted: 1, waiting: 0 });

    // When the add starts, nothing of its upload is published. Once it has the lock, everything is.
    const add = startAdd(unassignedRuleId, [featureId]);
    await waitForLock(coverageLock, { granted: 1, waiting: 1 });
    publishMayCommit.open();
    await add;

    expect(await readCommittedCoverage()).to.eql(coverageAfterAddAndRebuild([featureId]));
  });

  /**
   * Run a request expected to be refused because it waited too long for a lock.
   *
   * @param {Promise<void>} request The running request.
   * @returns {Promise<void>} Resolves once the refusal, its status and the time it took are asserted.
   */
  async function expectRefusedAfterLockTimeout(request: Promise<void>): Promise<void> {
    const startedAt = Date.now();
    let thrown: unknown;
    try {
      await request;
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(ApiConflictError);
    expect(ensureHTTPError(thrown).status, 'what the API answers with').to.equal(409);
    // Requests waiting for the same row wait in two steps, and the limit applies to each, so one can take 10 s.
    expect(Date.now() - startedAt).to.be.within(4000, 14000);
  }

  it('an upload start is refused while the closure job holds the feature state, saves nothing and stops blocking a decision', async () => {
    const pendingUploadId = await withConnection((connection) => createTestUpload(connection, Number(submissionId)));
    const jobMayCommit = createGate();
    start(() =>
      withConnection(async (connection) => {
        await new SubmissionService(connection).lockSubmissionFeatureStateForSubmissionId(Number(submissionId));
        await jobMayCommit.opened;
      })
    );
    await waitForLock(activeStateLock, { granted: 1, waiting: 0 });

    await expectRefusedAfterLockTimeout(
      start(() =>
        withConnection(async (connection) => {
          const blueprint = await connection.sql(
            SQL`SELECT blueprint_id FROM submission_upload WHERE submission_upload_id = ${pendingUploadId}::uuid;`
          );
          const upload = await new UploadService(connection).insertUpload({
            upload_status: UploadStatusEnum.PENDING,
            record_end_date: new Date().toISOString(),
            s3_upload_id: null
          });
          await new SubmissionUploadService(connection).insertSubmissionUpload(
            {
              submission_id: Number(submissionId),
              upload_id: upload.upload_id,
              ticket_id: null,
              status: 'draft',
              blueprint_id: blueprint.rows[0].blueprint_id
            },
            connection.systemUserId()
          );
        })
      )
    );

    // The job still holds the feature state. The refused start let go of the upload rows, so a decision goes through.
    await withConnection(async (connection) => {
      await new SubmissionUploadService(connection).updateSubmissionUploadDecision(pendingUploadId, {
        decision: 'denied'
      });
    });
    const uploads = await withConnection((connection) =>
      connection.sql(SQL`
        SELECT submission_upload_id, decision FROM submission_upload
        WHERE submission_id = ${submissionId} AND submission_upload_id <> ${submissionUploadId}::uuid;
      `)
    );
    expect(uploads.rows).to.eql([{ submission_upload_id: pendingUploadId, decision: 'denied' }]);
  });

  it('a decision, a re-index and a delete are refused while a job holds the upload row, and change nothing', async () => {
    sinon.stub(SubmissionService.prototype, 'assertSubmissionContributorWriteAccess').resolves();
    const pendingUploadId = await withConnection((connection) => createTestUpload(connection, Number(submissionId)));
    const readUpload = () =>
      withConnection(async (connection) => {
        const response = await connection.sql(SQL`
          SELECT su.status, su.decision, su.record_end_date, su.blueprint_id, su.revision_count, s.uuid
          FROM submission_upload su
          JOIN submission s ON s.submission_id = su.submission_id
          WHERE su.submission_upload_id = ${pendingUploadId}::uuid;
        `);
        return response.rows[0];
      });
    await withConnection((connection) =>
      connection.sql(
        SQL`UPDATE submission_upload SET status = 'indexed' WHERE submission_upload_id = ${pendingUploadId}::uuid;`
      )
    );
    const before = await readUpload();

    const rowIsHeld = createGate();
    const jobMayCommit = createGate();
    start(() =>
      withConnection(async (connection) => {
        await new SubmissionUploadService(connection).getSubmissionUploadWithLock(pendingUploadId);
        rowIsHeld.open();
        await jobMayCommit.opened;
      })
    );
    await rowIsHeld.opened;

    const request = (run: (service: SubmissionUploadService) => Promise<unknown>) =>
      expectRefusedAfterLockTimeout(
        start(() =>
          withConnection(async (connection) => {
            await run(new SubmissionUploadService(connection));
          })
        )
      );
    await Promise.all([
      request((service) => service.updateSubmissionUploadDecision(pendingUploadId, { decision: 'approved' })),
      request((service) => service.updateSubmissionUploadDecision(pendingUploadId, { decision: 'denied' })),
      request((service) =>
        service.reindexSubmissionUpload(
          { submissionId: Number(submissionId), submissionUploadId: pendingUploadId },
          before.blueprint_id
        )
      ),
      request((service) => service.deleteSubmissionUpload(before.uuid, pendingUploadId))
    ]);

    expect(await readUpload()).to.eql(before);
  });
});
