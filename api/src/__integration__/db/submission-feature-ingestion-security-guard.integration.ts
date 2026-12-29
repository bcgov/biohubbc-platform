// Integration test for the guard that keeps ingestion from deleting a feature that a security rule names.
//
// A failed ingestion attempt is cleaned up, and a retry starts, by deleting the upload's never-published features.
// Rules are stored as bitmaps of feature ids, and a bitmap cannot carry a foreign key, so nothing in the schema stops
// that delete from removing a feature a rule names. The delete itself has to refuse.
//
// - A rule committed before the delete: the delete is refused, the retries fail, and the upload ends `failed`.
// - A rule add and a delete at the same time: the second waits for the first on the upload's security assignment
//   lock, then is refused.
// - No rule: the features are deleted and the retry ingests the archive again.
//
// Locks are only observable across sessions, and the job handlers commit in transactions of their own, so this one
// COMMITS: fixtures are committed on their own connection, and everything committed is deleted explicitly in FK order
// after each test, whether or not it passed. The order of events is fixed by holding a transaction open and by
// watching `pg_locks`, not by sleeping.
//
// Only the outside world is stubbed: the archive stream, object storage and queue publishing.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import PgBoss from 'pg-boss';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import {
  SECURITY_ASSIGNMENT_UPLOAD_LOCK_PREFIX,
  SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED
} from '../../constants/database-lock-keys';
import { defaultPoolConfig, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { IFlattenedBlock } from '../../models/submission-feature';
import { SubmissionUpload } from '../../models/submission-upload';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import {
  processSubmissionFeaturesFailedHandler,
  processSubmissionFeaturesJobDependencies,
  processSubmissionFeaturesJobHandler
} from '../../queue/jobs/process-submission-features-job';
import { withConnection } from '../../queue/with-connection';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureIngestionService } from '../../services/ingestion/submission-feature-ingestion-service';
import { submissionIngestionDependencies } from '../../services/ingestion/submission-ingestion-service';
import { ObjectStorageService } from '../../services/object-storage/object-storage-service';
import { SubmissionValidationService } from '../../services/submission-validation-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  getSecurityAssignmentBitmapRows,
  insertSecurityAssignments
} from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** A point where work waits until the test opens it. */
interface Gate {
  opened: Promise<void>;
  open: () => void;
}

/** A committed feature of the fixture upload. */
interface CommittedFeature {
  submission_feature_id: number;
  source_id: string;
}

describe('Submission feature ingestion security guard (integration)', function () {
  this.timeout(30000);

  let submissionId: number | undefined;
  let submissionUpload: SubmissionUpload;
  let submissionUploadId: string;
  let reviewId: string;
  let securityRuleId: number;
  let jobId: string;
  /** The two features the archive holds. */
  let archiveFeatures: IFlattenedBlock[];
  let gates: Gate[];
  /** Work the test started, each on connections of its own. */
  let startedWork: Array<Promise<void>>;
  let publishReconcileStub: sinon.SinonStub;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    publishReconcileStub = sinon
      .stub(processSubmissionFeaturesJobDependencies, 'publishReconcileSubmissionFeaturesJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon.stub(ObjectStorageService.prototype, 'getFileStream').callsFake(async () => Readable.from([]));

    submissionId = undefined;
    gates = [];
    startedWork = [];
    jobId = randomUUID();
    archiveFeatures = ['First survey', 'Second survey'].map((name) => ({
      id: randomUUID(),
      type: 'survey',
      properties: { name },
      content: [],
      parent: null
    }));

    submissionId = await withConnection(async (connection) => {
      const newSubmissionId = await createTestSubmission(connection);
      submissionUploadId = await createTestUpload(connection, newSubmissionId);
      submissionUpload = await new SubmissionUploadService(connection).getSubmissionUploadWithLock(submissionUploadId);

      const artifact = await connection.sql(SQL`
        INSERT INTO artifact (bucket, object_key, byte_size, artifact_status, uploaded_at, format)
        VALUES ('integration-test', ${`integration-test/${randomUUID()}/archive.tar`}, 1, 'uploaded', now(), 'tar')
        RETURNING artifact_id;
      `);
      await connection.sql(SQL`
        INSERT INTO upload_archive (upload_id, artifact_id, archive_status)
        VALUES (${submissionUpload.upload_id}::uuid, ${artifact.rows[0].artifact_id}::uuid, 'completed');
      `);
      await new SubmissionValidationService(connection).createSubmissionValidation(
        submissionUploadId,
        newSubmissionId,
        jobId
      );

      const rules = await connection.sql(
        SQL`SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL ORDER BY security_rule_id LIMIT 1`
      );
      securityRuleId = rules.rows[0].security_rule_id;

      const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(newSubmissionId, {
        submission_upload_id: submissionUploadId,
        name: 'Ingestion guard review',
        description: null,
        scope: SubmissionUploadReviewScope.SECURITY,
        status: SubmissionUploadReviewStatus.IN_PROGRESS,
        requested_by: null
      });
      reviewId = review.submission_upload_review_id;

      return newSubmissionId;
    });
  });

  afterEach(async () => {
    try {
      // A failed test can leave work held or waiting. Let all of it end before the cleanup, with the outside world
      // still stubbed, so nothing commits after the rows are deleted.
      gates.forEach((gate) => gate.open());
      await Promise.allSettled(startedWork);
      sinon.restore();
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

    await withConnection(async (connection) => {
      // These rows point to no submission, so read which ones are ours while the rows that use them exist.
      const uploads = await connection.sql(
        SQL`SELECT upload_id, ticket_id, team_id FROM submission_upload WHERE submission_id = ${submissionId};`
      );
      const submissions = await connection.sql(
        SQL`SELECT team_id FROM submission WHERE submission_id = ${submissionId};`
      );
      const uploadIds = uploads.rows.map((row) => row.upload_id);
      const ticketIds = uploads.rows.map((row) => row.ticket_id);
      const teamIds = [...uploads.rows, ...submissions.rows].map((row) => row.team_id);
      const archives = await connection.sql(
        SQL`SELECT artifact_id FROM upload_archive WHERE upload_id = ANY(${uploadIds}::uuid[]);`
      );
      const artifactIds = archives.rows.map((row) => row.artifact_id);

      await connection.sql(SQL`
        DELETE FROM submission_upload_security_assignment
        WHERE submission_upload_id IN (
          SELECT submission_upload_id FROM submission_upload WHERE submission_id = ${submissionId}
        );
      `);
      await connection.sql(SQL`DELETE FROM submission_feature WHERE submission_id = ${submissionId};`);
      await connection.sql(SQL`
        DELETE FROM submission_upload_review
        WHERE submission_upload_id IN (
          SELECT submission_upload_id FROM submission_upload WHERE submission_id = ${submissionId}
        );
      `);
      await connection.sql(SQL`DELETE FROM submission_validation WHERE submission_id = ${submissionId};`);
      await connection.sql(SQL`
        DELETE FROM submission_upload_status
        WHERE submission_upload_id IN (
          SELECT submission_upload_id FROM submission_upload WHERE submission_id = ${submissionId}
        );
      `);
      await connection.sql(SQL`DELETE FROM submission_upload WHERE submission_id = ${submissionId};`);
      await connection.sql(SQL`DELETE FROM submission WHERE submission_id = ${submissionId};`);
      await connection.sql(SQL`DELETE FROM upload_archive WHERE upload_id = ANY(${uploadIds}::uuid[]);`);
      await connection.sql(SQL`DELETE FROM artifact WHERE artifact_id = ANY(${artifactIds}::uuid[]);`);
      await connection.sql(SQL`DELETE FROM upload WHERE upload_id = ANY(${uploadIds}::uuid[]);`);
      await connection.sql(SQL`DELETE FROM ticket_status WHERE ticket_id = ANY(${ticketIds}::uuid[]);`);
      await connection.sql(SQL`DELETE FROM ticket WHERE ticket_id = ANY(${ticketIds}::uuid[]);`);
      await connection.sql(SQL`DELETE FROM team_member WHERE team_id = ANY(${teamIds}::uuid[]);`);
      await connection.sql(SQL`DELETE FROM team WHERE team_id = ANY(${teamIds}::uuid[]);`);
    });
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
   * @param {() => Promise<void>} work The work, which ends its own transactions.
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
   * Wait for work to end and return what it was rejected with.
   *
   * @param {Promise<void>} work The running work.
   * @returns {Promise<unknown>} The rejection, or undefined when the work succeeded.
   */
  async function getRejection(work: Promise<void>): Promise<unknown> {
    try {
      await work;
      return undefined;
    } catch (error) {
      return error;
    }
  }

  /**
   * Save the archive's features as an ingestion attempt does: committed, and not yet effective.
   *
   * @returns {Promise<CommittedFeature[]>} The committed features.
   */
  async function saveArchiveFeatures(): Promise<CommittedFeature[]> {
    await withConnection(async (connection) => {
      const service = new SubmissionFeatureIngestionService(connection);
      await service.ingestFeatureBatch(
        Number(submissionId),
        submissionUploadId,
        archiveFeatures,
        await service.getKnownFeatureTypeMap()
      );
    });
    return readFeatures();
  }

  /**
   * Read the committed features of the fixture upload.
   *
   * @returns {Promise<CommittedFeature[]>} The features, ordered by id.
   */
  function readFeatures(): Promise<CommittedFeature[]> {
    return withConnection(async (connection) => {
      const response = await connection.sql<CommittedFeature>(SQL`
        SELECT submission_feature_id, source_id
        FROM submission_feature
        WHERE submission_upload_id = ${submissionUploadId}::uuid
        ORDER BY submission_feature_id;
      `);
      return response.rows;
    });
  }

  /**
   * Read which features each committed rule bitmap of the fixture upload names.
   *
   * @returns {Promise<Array<{ rule: number; review: string | null; featureIds: number[] }>>} One entry per bitmap.
   */
  function readRules(): Promise<Array<{ rule: number; review: string | null; featureIds: number[] }>> {
    return withConnection(async (connection) => {
      const rows = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
      return rows.map((row) => ({
        rule: row.security_rule_id,
        review: row.submission_upload_review_id,
        featureIds: row.feature_ids
      }));
    });
  }

  /**
   * Read the committed status of the fixture upload and of its validation record.
   *
   * @returns {Promise<{ upload: string; validation: string }>} Both statuses.
   */
  function readStatuses(): Promise<{ upload: string; validation: string }> {
    return withConnection(async (connection) => {
      const response = await connection.sql<{ upload: string; validation: string }>(SQL`
        SELECT su.status AS upload, sv.status AS validation
        FROM submission_upload su
        JOIN submission_validation sv ON sv.submission_upload_id = su.submission_upload_id
        WHERE su.submission_upload_id = ${submissionUploadId}::uuid;
      `);
      return response.rows[0];
    });
  }

  /**
   * Stub the archive stream: every attempt delivers the archive's features, and the first one then breaks.
   *
   * @param {() => Promise<void>} [beforeBreak] Runs in the first attempt once its features are committed.
   * @returns {Error} The error the first attempt fails with.
   */
  function stubArchiveStreamThatBreaksOnce(beforeBreak?: () => Promise<void>): Error {
    const streamError = new Error('The archive stream broke');
    let attempts = 0;
    sinon.stub(submissionIngestionDependencies, 'streamSubmissionArchive').callsFake(async (_stream, options) => {
      attempts += 1;
      await options.ingestFeatureBatch(archiveFeatures);
      if (attempts === 1) {
        await beforeBreak?.();
        throw streamError;
      }
      return { featureCount: archiveFeatures.length, uploadedCount: 0, codesetFileCount: 0 };
    });
    return streamError;
  }

  /**
   * Build the queue job of the fixture upload.
   *
   * @param {number} retryCount How many times the job was retried.
   * @returns {PgBoss.Job<SubmissionUpload>} The job.
   */
  function createJob(retryCount: number): PgBoss.Job<SubmissionUpload> {
    return {
      id: jobId,
      name: 'process-submission-features',
      data: submissionUpload,
      retryCount
    } as unknown as PgBoss.Job<SubmissionUpload>;
  }

  /**
   * Run one attempt of the real processing job, with its cleanup when it fails.
   *
   * @param {number} retryCount How many times the job was retried before this attempt.
   * @returns {Promise<void>} Rejects with what the queue would see.
   */
  function runAttempt(retryCount: number): Promise<void> {
    return start(async () => {
      await processSubmissionFeaturesJobHandler([createJob(retryCount)]);
    });
  }

  /**
   * Start adding the rule to a feature of the fixture upload, in a transaction of its own.
   *
   * @param {number} submissionFeatureId Feature to add it to.
   * @param {Promise<void>} [mayCommit] Keeps the finished add uncommitted until it resolves.
   * @returns {Promise<void>} Resolves once the add is committed.
   */
  function startAdd(submissionFeatureId: number, mayCommit?: Promise<void>): Promise<void> {
    return start(() =>
      withConnection(async (connection) => {
        await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
          Number(submissionId),
          submissionUploadId,
          reviewId,
          securityRuleId,
          [submissionFeatureId]
        );
        await mayCommit;
      })
    );
  }

  /**
   * Start deleting the fixture upload's never-published features, in a transaction of its own.
   *
   * @param {{ deleted: Gate; mayCommit: Gate }} [hold] Opens `deleted` once the delete has run, then keeps it
   *   uncommitted until `mayCommit` opens.
   * @returns {Promise<void>} Resolves once the delete is committed.
   */
  function startDelete(hold?: { deleted: Gate; mayCommit: Gate }): Promise<void> {
    return start(() =>
      withConnection(async (connection) => {
        await new SubmissionFeatureIngestionService(connection).deleteSubmissionFeaturesBySubmissionUploadId(
          submissionUploadId
        );
        hold?.deleted.open();
        await hold?.mayCommit.opened;
      })
    );
  }

  /**
   * Wait until the given number of sessions hold, and the given number wait for, the fixture upload's security
   * assignment lock. `pg_locks` is read live, so one open transaction sees the others progress.
   *
   * @param {{ granted: number; waiting: number }} expected Sessions holding and waiting for the lock.
   * @returns {Promise<void>} Resolves once the lock reaches the expected state.
   * @throws {Error} When it does not within four seconds, which is less than a request waits for the lock.
   */
  async function waitForAssignmentLock(expected: { granted: number; waiting: number }): Promise<void> {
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
            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(
              ${SECURITY_ASSIGNMENT_UPLOAD_LOCK_PREFIX} || ':' || ${submissionUploadId}::text,
              ${SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED}
            );
        `);
        const { granted, waiting } = response.rows[0];

        if (granted === expected.granted && waiting === expected.waiting) {
          return;
        }

        last = { granted, waiting };
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      throw new Error(
        `The upload's security assignment lock did not reach ${JSON.stringify(expected)}: ${JSON.stringify(last)}`
      );
    });
  }

  it('AC7 (a) a failed attempt with a rule on a saved feature keeps the features and the rule, and the upload ends failed', async () => {
    let savedFeatures: CommittedFeature[] = [];
    // The rule is stored in the bitmap table only, so no foreign key can protect the feature.
    const streamError = stubArchiveStreamThatBreaksOnce(async () => {
      savedFeatures = await readFeatures();
      await withConnection((connection) =>
        insertSecurityAssignments(connection, {
          submissionFeatureIds: [savedFeatures[0].submission_feature_id],
          securityRuleIds: [securityRuleId],
          submissionUploadReviewId: reviewId
        })
      );
    });
    const expectedRules = () => [
      { rule: securityRuleId, review: reviewId, featureIds: [savedFeatures[0].submission_feature_id] }
    ];

    // The queue sees the attempt's own error, not the refusal of its cleanup.
    expect(await getRejection(runAttempt(0)), 'error of the first attempt').to.equal(streamError);
    expect(
      savedFeatures.map((feature) => feature.source_id),
      'features saved before the failure'
    ).to.have.members(archiveFeatures.map((feature) => feature.id));
    expect(await readFeatures(), 'features after the cleanup').to.eql(savedFeatures);
    expect(await readRules(), 'rules after the cleanup').to.eql(expectedRules());

    // The job is retried twice. The archive is readable again, so only the rule can stop a retry.
    for (const retryCount of [1, 2]) {
      expect(await getRejection(runAttempt(retryCount)), `error of retry ${retryCount}`).to.be.instanceOf(
        ApiConflictError
      );
      expect(await readFeatures(), `features after retry ${retryCount}`).to.eql(savedFeatures);
      expect(await readRules(), `rules after retry ${retryCount}`).to.eql(expectedRules());
    }

    await start(async () => {
      await processSubmissionFeaturesFailedHandler([createJob(0)]);
    });

    expect(await readStatuses(), 'statuses after the dead letter').to.eql({ upload: 'failed', validation: 'failed' });
    expect(await readFeatures(), 'features after the dead letter').to.eql(savedFeatures);
    expect(await readRules(), 'rules after the dead letter').to.eql(expectedRules());
    expect(publishReconcileStub.called, 'reconciliation queued').to.equal(false);
  });

  it('AC7 (b) a delete that starts while a rule add is open waits for it, then is refused, and the rule is saved', async () => {
    const savedFeatures = await saveArchiveFeatures();
    const featureId = savedFeatures[0].submission_feature_id;
    const addMayCommit = createGate();

    const add = startAdd(featureId, addMayCommit.opened);
    await waitForAssignmentLock({ granted: 1, waiting: 0 });
    const deletion = startDelete();
    await waitForAssignmentLock({ granted: 1, waiting: 1 });
    addMayCommit.open();

    await add;
    expect(await getRejection(deletion), 'outcome of the delete').to.be.instanceOf(ApiConflictError);
    expect(await readFeatures(), 'features').to.eql(savedFeatures);
    expect(await readRules(), 'rules').to.eql([{ rule: securityRuleId, review: reviewId, featureIds: [featureId] }]);
  });

  it('AC7 (c) a rule add that starts while the delete is open waits for it, then is refused, and no bitmap names a deleted feature', async () => {
    const [feature] = await saveArchiveFeatures();
    const deleted = createGate();
    const deleteMayCommit = createGate();

    const deletion = startDelete({ deleted, mayCommit: deleteMayCommit });
    // The race ends the wait if the delete fails, instead of leaving it to the test's timeout.
    await Promise.race([deleted.opened, deletion]);
    const add = startAdd(feature.submission_feature_id);
    await waitForAssignmentLock({ granted: 1, waiting: 1 });
    deleteMayCommit.open();

    await deletion;
    expect(await getRejection(add), 'outcome of the add').to.be.instanceOf(ApiConflictError);
    expect(await readFeatures(), 'features').to.eql([]);
    expect(
      (await readRules()).flatMap((rule) => rule.featureIds),
      'features that a bitmap names'
    ).to.eql([]);
  });

  it('AC7 (d) a failed attempt with no rule has its features deleted, and the retry ingests them again', async () => {
    let savedFeatures: CommittedFeature[] = [];
    const streamError = stubArchiveStreamThatBreaksOnce(async () => {
      savedFeatures = await readFeatures();
    });
    const sourceIds = archiveFeatures.map((feature) => feature.id);

    expect(await getRejection(runAttempt(0)), 'error of the first attempt').to.equal(streamError);
    expect(
      savedFeatures.map((feature) => feature.source_id),
      'features saved before the failure'
    ).to.have.members(sourceIds);
    expect(await readFeatures(), 'features after the cleanup').to.eql([]);

    await runAttempt(1);

    const ingestedAgain = await readFeatures();
    expect(
      ingestedAgain.map((feature) => feature.source_id),
      'features after the retry'
    ).to.have.members(sourceIds);
    const savedIds = savedFeatures.map((feature) => feature.submission_feature_id);
    expect(
      ingestedAgain.filter((feature) => savedIds.includes(feature.submission_feature_id)),
      'rows of the first attempt after the retry'
    ).to.eql([]);
    expect(await readStatuses(), 'statuses after the retry').to.eql({ upload: 'ingested', validation: 'completed' });
    expect(publishReconcileStub.callCount, 'reconciliation jobs queued').to.equal(1);
  });
});
