import PgBoss from 'pg-boss';
import {
  SUBMISSION_ACTIVE_STATE_LOCK_PREFIX,
  SUBMISSION_ACTIVE_STATE_LOCK_SEED
} from '../../constants/database-lock-keys';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { getLogger } from '../../utils/logger';
import { withConnection } from '../with-connection';

const defaultLog = getLogger('queue/jobs/compute-submission-feature-closure-job');

/**
 * Compute submission feature closure job data interface.
 *
 * `submissionUploadId` identifies the upload that triggered the work. The handler resolves the
 * authoritative submission ID from that upload before recomputing submission-wide closure.
 */
export interface IComputeSubmissionFeatureClosureJobData {
  /** The submission upload ID that triggered the recompute */
  submissionUploadId: string;
}

/**
 * Compute submission feature closure job handler.
 *
 * The closure is the precomputed directed reachability over the union of the submission's parent and
 * property (feature-reference) edges, spanning the submission's live rows across all uploads.
 * Successive uploads create new physical occurrences, so cross-upload edges are part of the reach.
 * It is recomputed wholesale so search can replace recursive edge traversal with indexed probes
 * against a flat `(source, target)` table. Content edges are intentionally excluded (parent + content
 * is O(N^2)). Reachability is stored as directed `(source, target)` rows probed in both directions:
 * the `(source, target)` primary key serves the forward probe (what an evidence feature reaches), and
 * the secondary `(target, source)` index serves search's reverse "who reaches Y" down-probe.
 *
 * Each submission's recompute takes the shared blocking active-state lock. A job waits for an
 * overlapping recompute or upload activation instead of being skipped, so the closure it writes
 * reflects every activation committed before it. On failure the handler logs and rethrows so pg-boss
 * applies its retry policy — the recompute is idempotent (it deletes the submission's prior closure
 * rows before reinserting), so a retry is safe.
 *
 * The same transaction then recomputes the security coverage of every assignment row of the submission.
 * When it commits, the new closure and the coverage computed from it appear together, so a feature that
 * has just become available is already in the coverage of every rule it inherits. The order matters:
 * - Coverage comes after the closure because it is read from it.
 * - The scope refresh is queued last, so it is queued only once the coverage is stored.
 * If any step fails, all of it rolls back. After an approval that leaves the submission without a closure,
 * and a feature without its closure self-loop is treated as secured, so it stays hidden until a retry succeeds.
 *
 * The jobs in a batch run concurrently, each in its own transaction; jobs for the same submission
 * queue on the active-state lock.
 *
 * @param {PgBoss.Job<IComputeSubmissionFeatureClosureJobData>[]} jobs The jobs to process
 * @return {*}  {Promise<void>}
 */
export const computeSubmissionFeatureClosureJobHandler: PgBoss.WorkHandler<
  IComputeSubmissionFeatureClosureJobData
> = async (jobs) => {
  await Promise.all(
    jobs.map(async (job) => {
      const { submissionUploadId } = job.data;

      defaultLog.info({
        label: 'computeSubmissionFeatureClosureJobHandler',
        message: 'Processing compute submission feature closure job',
        jobId: job.id,
        submissionUploadId
      });

      try {
        await withConnection(async (connection) => {
          const submissionUploadService = new SubmissionUploadService(connection);
          const upload = await submissionUploadService.getSubmissionUpload(submissionUploadId);
          const submissionId = upload.submission_id;
          // The recompute is DELETE-all + recursive-CTE INSERT in one transaction. Wait for every
          // feature-state writer so the rebuilt closure includes each committed activation.
          await connection.query("SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2::text, $3))", [
            SUBMISSION_ACTIVE_STATE_LOCK_PREFIX,
            submissionId,
            SUBMISSION_ACTIVE_STATE_LOCK_SEED
          ]);

          const submissionFeatureClosureService = new SubmissionFeatureClosureService(connection);
          const result = await submissionFeatureClosureService.computeClosureForSubmission(submissionId);

          // Security coverage is computed from the closure, so bring it up to date before both are committed.
          // This waits, with no limit, for every open change to the submission's security assignments. The longest is
          // automatic screening. Until this job commits:
          // - After an approval, everything published in the submission stays hidden, because its closure is missing.
          // - Starting an upload for the submission is refused with a 409 after SUBMISSION_UPLOAD_LOCK_TIMEOUT, because it
          //   needs the active-state lock held here. While it waits it holds the upload rows, so a decision on one waits too.
          // - A review's rule change is refused with a 409 after SECURITY_COVERAGE_LOCK_TIMEOUT.
          // The wait is accepted because without it, coverage could miss the rules those changes are adding.
          const submissionFeatureSecurityService = new SubmissionFeatureSecurityService(connection);
          await submissionFeatureSecurityService.recomputeSecurityCoverageForSubmission(submissionId);

          // Scope feature bitmap writers skip features without a closure self-loop, so they may have left
          // this submission out while closure was invalidated. Queue the bitmap refresh only after the
          // resolved graph and the security coverage have been rebuilt successfully.
          const securityScopeService = new SecurityScopeService(connection);
          await securityScopeService.publishScopeFeatureBitmapRefreshJobsForSubmission(submissionId);

          defaultLog.info({
            label: 'computeSubmissionFeatureClosureJobHandler',
            message: 'Compute submission feature closure job completed successfully',
            jobId: job.id,
            submissionId,
            submissionUploadId,
            insertedCount: result.insertedCount
          });
        });
      } catch (error) {
        defaultLog.error({
          label: 'computeSubmissionFeatureClosureJobHandler',
          message: 'Compute submission feature closure job failed',
          jobId: job.id,
          submissionUploadId,
          error
        });

        throw error; // pg-boss will handle retry based on configuration
      }
    })
  );
};

/**
 * Dead Letter Queue handler for failed compute submission feature closure jobs.
 *
 * Closure is a derived index recomputed wholesale per upload; `indexed` remains the
 * terminal-success status and automatic security screening is an independent background
 * workflow, so a permanently failed closure does not change the upload's status. The
 * closure data itself remains recoverable: re-running the pipeline regenerates it. This
 * handler therefore only logs the exhausted-retry event for operator visibility.
 *
 * @param {PgBoss.Job<IComputeSubmissionFeatureClosureJobData>[]} jobs The failed jobs
 * @return {*}  {Promise<void>}
 */
export const computeSubmissionFeatureClosureFailedHandler: PgBoss.WorkHandler<
  IComputeSubmissionFeatureClosureJobData
> = (jobs) => {
  for (const job of jobs) {
    const { submissionUploadId } = job.data;

    // Cast to access output field available on failed jobs
    const jobOutput = (job as PgBoss.JobWithMetadata<IComputeSubmissionFeatureClosureJobData>).output;

    defaultLog.warn({
      label: 'computeSubmissionFeatureClosureFailedHandler',
      message: 'Compute submission feature closure job failed after all retries',
      jobId: job.id,
      submissionUploadId,
      output: jobOutput ?? 'Job failed after all retries'
    });
  }

  return Promise.resolve();
};
