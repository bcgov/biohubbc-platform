import { IDBConnection } from '../database/db';
import { publishComputeSubmissionFeatureClosureJob } from '../queue/publisher';
import { SubmissionFeatureClosureRepository } from '../repositories/submission-feature-closure-repository';
import { DBService } from './db-service';
import { SubmissionFeatureSecurityService } from './submission-feature-security-service';
import { SubmissionUploadService } from './upload/submission-upload-service';

/**
 * Service for the derived submission feature closure table.
 *
 * @export
 * @class SubmissionFeatureClosureService
 * @extends {DBService}
 */
export class SubmissionFeatureClosureService extends DBService {
  submissionFeatureClosureRepository: SubmissionFeatureClosureRepository;
  submissionFeatureSecurityService: SubmissionFeatureSecurityService;

  /** Mutable dependency bag used by tests to stub queue publication under ESM. */
  static readonly dependencies = {
    publishComputeSubmissionFeatureClosureJob
  };

  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionFeatureClosureRepository = new SubmissionFeatureClosureRepository(connection);
    this.submissionFeatureSecurityService = new SubmissionFeatureSecurityService(connection);
  }

  /**
   * Recompute the directed reachability closure for a single submission.
   *
   * The closure is reachability over the union of parent and property (feature-reference) edges,
   * recomputed wholesale for the submission so it always reflects the current feature graph—published,
   * not ended, and without successors—across
   * all of the submission's uploads rather than an accumulation of prior states. Successive uploads
   * create new feature rows, so cross-upload edges (a current feature parented by or referencing a
   * current feature from an earlier upload) are part of the graph. Content edges are intentionally
   * excluded (closing over parent + content is O(N^2)). Reachability is stored as directed
   * `(source, target)` rows probed in both directions: the composite `(source, target)` primary key
   * serves forward probes by source (auth's ancestor walk; what an evidence feature reaches), and a
   * secondary `(target, source)` index serves search's reverse "who reaches Y" down-probe by target (a
   * feature's descendants + referencing entities, for filter-the-container/return-the-contained
   * searches). Each row carries `is_ancestor`: all rows form the search/evidence reach, while the
   * `is_ancestor = true` subset (pure parent-ancestry) is the authorization reach.
   *
   * Recomputed wholesale: the submission's prior closure rows are deleted, then the closure is
   * recomputed from the current feature graph. The caller runs both statements in one transaction (the
   * job handler's `withConnection`), so the recompute is atomic
   * and idempotent under retry — a deleted-but-not-yet-reinserted state is never visible to another
   * reader, and rerunning converges on the same rows rather than accumulating duplicates.
   *
   * This method then recomputes the submission's security coverage on the same connection, so in the caller's
   * transaction ({@link SubmissionFeatureSecurityService.recomputeSecurityCoverageForSubmission}). The two are one
   * step because the access check reads stored coverage: a rebuilt closure whose coverage is not recomputed
   * gives a secured feature's new descendants their self-loop while leaving them out of coverage, and
   * they would be shown. No caller can rebuild the closure without the recompute.
   *
   * The caller takes the submission's active-state lock before calling when feature-state writers can run beside
   * it, as the closure job does. This method takes the coverage lock, exclusive, after the closure is inserted;
   * the caller must not hold assignment rows of the submission that another transaction is waiting on.
   *
   * The returned `insertedCount` is log context only — no caller consumes it as a value, and a count
   * of zero is a valid result for a submission whose features are all inactive.
   *
   * @param {number} submissionId The submission scope.
   * @return {Promise<{ insertedCount: number }>} The number of closure rows written.
   * @memberof SubmissionFeatureClosureService
   */
  async computeClosureForSubmission(submissionId: number): Promise<{ insertedCount: number }> {
    await this.submissionFeatureClosureRepository.invalidateClosureForSubmission(submissionId);

    const insertedCount = await this.submissionFeatureClosureRepository.computeClosureForSubmission(submissionId);

    // Security coverage is computed from the closure, so bring it up to date before both are committed.
    // This waits, with no limit, for every open change to the submission's security assignments. The longest is
    // automatic screening. In the closure job, until the job commits:
    // - After an approval, everything published in the submission stays hidden, because its closure is missing.
    // - Starting an upload for the submission is refused with a 409 after SUBMISSION_UPLOAD_LOCK_TIMEOUT, because it
    //   needs the active-state lock the job holds. While it waits it holds the upload rows, so a decision on one waits too.
    // - A review's rule change is refused with a 409 after SECURITY_COVERAGE_LOCK_TIMEOUT.
    // The wait is accepted because without it, coverage could miss the rules those changes are adding.
    await this.submissionFeatureSecurityService.recomputeSecurityCoverageForSubmission(submissionId);

    return { insertedCount };
  }

  /**
   * Invalidate the derived graph for a submission.
   *
   * This is the first half of an atomic closure recomputation. It is not part of feature publication:
   * publication deliberately leaves the old snapshot readable until the asynchronous rebuild replaces it.
   *
   * @param {number} submissionId Submission identifier whose derived closure rows are removed.
   * @returns {Promise<void>} Resolves after the submission's closure rows have been deleted.
   * @memberof SubmissionFeatureClosureService
   */
  async invalidateClosureForSubmission(submissionId: number): Promise<void> {
    await this.submissionFeatureClosureRepository.invalidateClosureForSubmission(submissionId);
  }

  /**
   * Queue a closure rebuild for a submission when any of its current features lacks closure rows.
   *
   * A complete closure is left alone. A missing one means an approval invalidated the closure and its
   * rebuild did not complete, for example because the rebuild job exhausted its retries.
   *
   * @param {number} submissionId The submission scope.
   * @param {string} submissionUploadId Upload whose processing found the gap; the rebuild job's payload.
   * @return {Promise<void>} Resolves after the rebuild is queued in the caller's transaction, or when none is needed.
   * @memberof SubmissionFeatureClosureService
   */
  async ensureSubmissionFeatureClosure(submissionId: number, submissionUploadId: string): Promise<void> {
    const hasMissingClosure = await this.submissionFeatureClosureRepository.hasMissingClosureForSubmission(
      submissionId
    );

    if (!hasMissingClosure) {
      return;
    }

    await SubmissionFeatureClosureService.dependencies.publishComputeSubmissionFeatureClosureJob(this.connection, {
      submissionUploadId
    });
  }

  /**
   * Recompute the closure for the submission that owns the given upload.
   *
   * Convenience wrapper over {@link computeClosureForSubmission}: closure is a
   * submission-scoped structure, so recomputing "for an upload" means recomputing the
   * owning submission's closure.
   *
   * @param {string} submissionUploadId The submission upload whose submission's closure is recomputed.
   * @return {Promise<{ insertedCount: number }>} The number of closure rows written.
   * @memberof SubmissionFeatureClosureService
   */
  async computeClosureForUpload(submissionUploadId: string): Promise<{ insertedCount: number }> {
    const submissionUpload = await new SubmissionUploadService(this.connection).getSubmissionUpload(submissionUploadId);

    return this.computeClosureForSubmission(submissionUpload.submission_id);
  }
}
