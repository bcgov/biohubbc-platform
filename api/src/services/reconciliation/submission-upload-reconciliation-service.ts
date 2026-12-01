import { IDBConnection } from '../../database/db';
import { ApiNotFoundError } from '../../errors/api-error';
import { HTTP500 } from '../../errors/http-error';
import {
  ReconciliationCounts,
  ReconciliationFeatureDataFilters,
  ReconciliationFeatureDataPage,
  ReconciliationFeatureScope
} from '../../models/reconciliation';
import { SubmissionFeatureReconciliationRepository } from '../../repositories/reconciliation/submission-feature-reconciliation-repository';
import { getLogger } from '../../utils/logger';
import { makePaginationResponse } from '../../utils/pagination';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { DBService } from '../db-service';
import { SubmissionService } from '../submission-service';
import { SubmissionUploadService } from '../upload/submission-upload-service';

const defaultLog = getLogger('services/reconciliation/submission-upload-reconciliation-service');

/** Coordinates classification and atomic publication of upload-owned feature rows. */
export class SubmissionUploadReconciliationService extends DBService {
  submissionFeatureReconciliationRepository: SubmissionFeatureReconciliationRepository;
  submissionService: SubmissionService;
  submissionUploadService: SubmissionUploadService;

  /**
   * Create a submission upload reconciliation service.
   *
   * @param {IDBConnection} connection Database connection used by the coordinated repositories and services.
   * @memberof SubmissionUploadReconciliationService
   */
  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionFeatureReconciliationRepository = new SubmissionFeatureReconciliationRepository(connection);
    this.submissionService = new SubmissionService(connection);
    this.submissionUploadService = new SubmissionUploadService(connection);
  }

  /**
   * Validate uploaded feature source identifiers before reconciliation.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<number>} Number of feature occurrences with an invalid source identifier.
   * @memberof SubmissionUploadReconciliationService
   */
  async validateSubmissionFeatureSourceIdentity(submissionUploadId: string): Promise<number> {
    return this.submissionFeatureReconciliationRepository.replaceSourceIdentityErrors(submissionUploadId);
  }

  /**
   * Refresh submission_feature planner statistics after an upload's rows have been bulk inserted.
   *
   * Callers run this in its own short transaction: ANALYZE holds a lock that conflicts with other
   * ANALYZE runs until the transaction ends, so running it inside reconciliation would serialize
   * concurrent reconciliation jobs.
   *
   * @returns {Promise<void>} Resolves after statistics are refreshed.
   * @memberof SubmissionUploadReconciliationService
   */
  async analyzeSubmissionFeatures(): Promise<void> {
    await this.submissionFeatureReconciliationRepository.analyzeSubmissionFeatures();
  }

  /**
   * Classify an upload's pending feature rows against current published state.
   *
   * Acquires the submission feature-state lock before deriving current published predecessors by
   * `(submission_id, source_id)` and persisting reconciliation outcomes. No successor links are
   * written in this phase.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<string | null>} Pending predecessor upload used as the baseline, when present.
   * @memberof SubmissionUploadReconciliationService
   */
  async reconcileSubmissionFeatures(submissionUploadId: string): Promise<string | null> {
    const upload = await this.submissionUploadService.getSubmissionUpload(submissionUploadId);
    const predecessorSubmissionUploadId =
      await this.submissionFeatureReconciliationRepository.findPredecessorSubmissionUploadId(
        submissionUploadId,
        upload.submission_id
      );
    await this.submissionService.lockSubmissionFeatureStateForSubmissionId(upload.submission_id);
    await this.submissionFeatureReconciliationRepository.reconcileSubmissionFeatures(
      submissionUploadId,
      upload.submission_id,
      predecessorSubmissionUploadId
    );
    return predecessorSubmissionUploadId;
  }

  /**
   * Get the stored reconciliation outcome counts for a submission upload.
   *
   * @param {number} submissionId Submission identifier from the request path.
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<ReconciliationCounts>} Stored new, modified, and unmodified counts.
   * @throws {ApiNotFoundError} When the upload does not belong to the submission.
   * @memberof SubmissionUploadReconciliationService
   */
  async getSubmissionFeatureReconciliationCounts(
    submissionId: number,
    submissionUploadId: string
  ): Promise<ReconciliationCounts> {
    await this.assertSubmissionUploadInSubmission(submissionId, submissionUploadId);

    return this.submissionFeatureReconciliationRepository.getSubmissionFeatureReconciliationOverviewCounts(
      submissionUploadId
    );
  }

  /**
   * Get one page of an upload's features with one reconciliation outcome and their raw submitted data.
   *
   * The total counts the same outcome, feature type and complete feature lifecycle as the page.
   *
   * @param {ReconciliationFeatureScope} scope Submission, upload, and outcome boundary.
   * @param {ReconciliationFeatureDataFilters} filters Feature type of the features returned.
   * @param {ApiPaginationOptions} pagination Page size, offset and sort order.
   * @returns {Promise<ReconciliationFeatureDataPage>} Raw feature data and pagination totals.
   * @throws {ApiNotFoundError} When the upload does not belong to the submission.
   * @memberof SubmissionUploadReconciliationService
   */
  async getReconciliationFeatureData(
    scope: ReconciliationFeatureScope,
    filters: ReconciliationFeatureDataFilters,
    pagination: ApiPaginationOptions
  ): Promise<ReconciliationFeatureDataPage> {
    await this.assertSubmissionUploadInSubmission(scope.submissionId, scope.submissionUploadId);

    const features = await this.submissionFeatureReconciliationRepository.getReconciliationFeatureData(
      scope,
      filters,
      pagination
    );
    const total = await this.submissionFeatureReconciliationRepository.getReconciliationFeatureDataCount(
      scope,
      filters
    );

    return { features, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * End pending feature occurrences after their upload has been superseded.
   *
   * @param {string} submissionUploadId Superseded submission upload identifier.
   * @returns {Promise<void>} Resolves after pending occurrences are ended.
   * @memberof SubmissionUploadReconciliationService
   */
  async endPendingSubmissionFeatures(submissionUploadId: string): Promise<void> {
    await this.submissionFeatureReconciliationRepository.endPendingSubmissionFeatures(submissionUploadId);
  }

  /**
   * Publish the reconciliation result stored during initial intake.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<ReconciliationCounts>} Stored reconciliation counts applied during approval.
   * @throws {HTTP500} When classified and activated feature counts diverge.
   * @memberof SubmissionUploadReconciliationService
   */
  async activateSubmissionUploadReconciliation(submissionUploadId: string): Promise<ReconciliationCounts> {
    const upload = await this.submissionUploadService.getSubmissionUpload(submissionUploadId);
    await this.submissionService.lockSubmissionFeatureStateForSubmissionId(upload.submission_id);

    const counts = await this.submissionFeatureReconciliationRepository.getSubmissionFeatureReconciliationCounts(
      submissionUploadId
    );

    await this.submissionFeatureReconciliationRepository.linkReconciledSubmissionFeaturePredecessors(
      submissionUploadId,
      upload.submission_id
    );
    const activated = await this.submissionFeatureReconciliationRepository.activateReconciledSubmissionFeatures(
      submissionUploadId,
      upload.submission_id
    );
    this.assertSubmissionFeatureActivationCount(counts, activated);

    defaultLog.info({
      label: 'activateSubmissionUploadReconciliation',
      message: 'Submission upload features activated',
      submissionUploadId,
      submissionId: upload.submission_id,
      counts
    });
    return counts;
  }

  /**
   * Check that an upload belongs to the submission named in the request path.
   *
   * @param {number} submissionId Submission identifier from the request path.
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<void>} Resolves when the upload belongs to the submission.
   * @throws {ApiNotFoundError} When the upload does not belong to the submission.
   * @memberof SubmissionUploadReconciliationService
   */
  private async assertSubmissionUploadInSubmission(submissionId: number, submissionUploadId: string): Promise<void> {
    const upload = await this.submissionUploadService.getSubmissionUpload(submissionUploadId);

    if (upload.submission_id !== submissionId) {
      throw new ApiNotFoundError('Submission upload not found', [
        'SubmissionUploadReconciliationService->assertSubmissionUploadInSubmission',
        { submissionId, submissionUploadId }
      ]);
    }
  }

  /**
   * Assert that publication applied every reconciled lifecycle transition exactly once.
   *
   * @param {ReconciliationCounts} reconciliationCounts Classified new, modified, and unmodified feature counts.
   * @param {number} activated Applied feature activation count.
   * @returns {void} Returns after confirming the applied lifecycle counts match reconciliation.
   * @throws {HTTP500} When applied lifecycle counts diverge from the reconciliation classification.
   * @memberof SubmissionUploadReconciliationService
   */
  private assertSubmissionFeatureActivationCount(reconciliationCounts: ReconciliationCounts, activated: number): void {
    const expectedActivated =
      reconciliationCounts.new + reconciliationCounts.modified + reconciliationCounts.unmodified;

    if (activated !== expectedActivated) {
      throw new HTTP500('Applied feature lifecycle counts diverged from reconciliation', [
        `expectedActivated=${expectedActivated}, activated=${activated}`
      ]);
    }
  }
}
