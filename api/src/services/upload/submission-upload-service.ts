import { ACTIVE_UPLOAD_PROCESSING_STAGES, REINDEX_START_STATUSES } from '../../constants/submission-upload';
import { IDBConnection } from '../../database/db';
import { ApiConflictError, ApiGeneralError, ApiNotFoundError } from '../../errors/api-error';
import { HTTP400, HTTP409 } from '../../errors/http-error';
import { Blueprint } from '../../models/blueprint';
import {
  SubmissionFeaturePage,
  SubmissionFeatureTypeName,
  SubmissionUploadFeatureListFilters
} from '../../models/submission';
import {
  AdminSubmissionUpload,
  AdminSubmissionUploadListFilters,
  AdminSubmissionUploadListResponse,
  AdminSubmissionUploadsResponse,
  CreateSubmissionUpload,
  SubmissionTeamUploadsResponse,
  SubmissionUpload,
  SubmissionUploadFilters,
  SubmissionUploadScope,
  TicketSubmissionUpload,
  UpdateSubmissionUpload
} from '../../models/submission-upload';
import {
  SubmissionUploadDecisionResult,
  SubmissionUploadHistoryStatus,
  UpdateSubmissionUploadDecision
} from '../../models/submission-upload-decision';
import { SubmissionUploadProcessingStatusHistoryItem } from '../../models/submission-upload-processing-status';
import {
  publishApproveSubmissionUploadJob,
  publishComputeSubmissionFeatureClosureJob,
  publishIndexSubmissionFeaturesJob
} from '../../queue/publisher';
import { BlueprintRepository } from '../../repositories/blueprint-repository';
import { SubmissionUploadProcessingStatusRepository } from '../../repositories/upload/submission-upload-processing-status-repository';
import { SubmissionUploadRepository } from '../../repositories/upload/submission-upload-repository';
import { getLogger } from '../../utils/logger';
import { makePaginationResponse } from '../../utils/pagination';
import { getSupersededProcessingStatuses } from '../../utils/submission-upload-status';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { TeamService } from '../access-policy/team-service';
import { BlueprintService } from '../blueprint-service';
import { DBService } from '../db-service';
import { SubmissionUploadReconciliationService } from '../reconciliation/submission-upload-reconciliation-service';
import { SubmissionFeatureClosureService } from '../submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../submission-feature-security-service';
import { SubmissionFeatureService } from '../submission-feature-service';
import { SubmissionService } from '../submission-service';
import { SubmissionValidationService } from '../submission-validation-service';

const defaultLog = getLogger('services/upload/submission-upload-service');

/**
 * Response shape of GET /submission/{submissionUuid}/history.
 */
export interface SubmissionHistoryResponse {
  submissionId: number;
  history: Array<{
    submissionUploadId: string;
    status: SubmissionUploadHistoryStatus;
    createDate: string;
  }>;
}

export class SubmissionUploadService extends DBService {
  submissionUploadRepository: SubmissionUploadRepository;
  submissionUploadProcessingStatusRepository: SubmissionUploadProcessingStatusRepository;
  blueprintRepository: BlueprintRepository;
  blueprintService: BlueprintService;
  submissionFeatureService: SubmissionFeatureService;
  teamService: TeamService;
  submissionService: SubmissionService;
  submissionFeatureClosureService: SubmissionFeatureClosureService;
  submissionFeatureSecurityService: SubmissionFeatureSecurityService;

  /** Mutable dependency bag used by tests to stub queue publication under ESM. */
  static readonly dependencies = {
    publishApproveSubmissionUploadJob,
    publishComputeSubmissionFeatureClosureJob,
    publishIndexSubmissionFeaturesJob
  };

  /**
   * Creates an instance of SubmissionUploadService.
   *
   * @param {IDBConnection} connection Database connection object
   * @memberof SubmissionUploadService
   */
  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionUploadRepository = new SubmissionUploadRepository(connection);
    this.submissionUploadProcessingStatusRepository = new SubmissionUploadProcessingStatusRepository(connection);
    this.blueprintRepository = new BlueprintRepository(connection);
    this.blueprintService = new BlueprintService(connection);
    this.submissionFeatureService = new SubmissionFeatureService(connection);
    this.teamService = new TeamService(connection);
    this.submissionService = new SubmissionService(connection);
    this.submissionFeatureClosureService = new SubmissionFeatureClosureService(connection);
    this.submissionFeatureSecurityService = new SubmissionFeatureSecurityService(connection);
  }

  /**
   * Retrieve a bounded page of active uploads for the administrative submission view.
   *
   * @param {number} submissionId Submission whose uploads are listed.
   * @param {ApiPaginationOptions} pagination Validated pagination and sorting options.
   * @returns {Promise<AdminSubmissionUploadsResponse>} Uploads and pagination totals, including empty pages.
   */
  async listAdminSubmissionUploads(
    submissionId: number,
    pagination: ApiPaginationOptions
  ): Promise<AdminSubmissionUploadsResponse> {
    const uploads = await this.submissionUploadRepository.listAdminSubmissionUploads(submissionId, pagination);
    const total = await this.submissionUploadRepository.countAdminSubmissionUploads(submissionId);

    return { uploads, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Retrieve a bounded page of a submission's active uploads for members of the submission's team.
   *
   * Each upload carries only its identifier, status, decision and creation date; the reviewer comment, ticket and
   * uploader details of the administrative list are left out.
   *
   * @param {string} submissionUuid Submission whose uploads are listed.
   * @param {ApiPaginationOptions} pagination Validated pagination and sorting options.
   * @returns {Promise<SubmissionTeamUploadsResponse>} Uploads and pagination totals, including empty pages.
   * @throws {ApiNotFoundError} If no submission has the UUID.
   * @memberof SubmissionUploadService
   */
  async listSubmissionUploadsBySubmissionUuid(
    submissionUuid: string,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionTeamUploadsResponse> {
    const { submission_id: submissionId } = await this.submissionService.getSubmissionIdByUUID(submissionUuid);
    const page = await this.listAdminSubmissionUploads(submissionId, pagination);

    const uploads = page.uploads.map((upload) => ({
      submission_upload_id: upload.submission_upload_id,
      status: upload.status,
      decision: upload.decision,
      create_date: upload.create_date
    }));

    return { uploads, pagination: page.pagination };
  }

  /**
   * Retrieve a bounded page of the active uploads of every active submission for the administrative submissions page.
   *
   * @param {AdminSubmissionUploadListFilters} filters Optional keyword matched against the submission name.
   * @param {ApiPaginationOptions} pagination Validated pagination and sorting options.
   * @returns {Promise<AdminSubmissionUploadListResponse>} Uploads and pagination totals, including empty pages.
   * @memberof SubmissionUploadService
   */
  async getAdminSubmissionUploadList(
    filters: AdminSubmissionUploadListFilters,
    pagination: ApiPaginationOptions
  ): Promise<AdminSubmissionUploadListResponse> {
    const uploads = await this.submissionUploadRepository.getAdminSubmissionUploadList(filters, pagination);
    const total = await this.submissionUploadRepository.getAdminSubmissionUploadCount(filters);

    return { uploads, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Get one active upload of a submission for the administrative upload page.
   *
   * @param {SubmissionUploadScope} scope Submission and upload ownership boundary.
   * @returns {Promise<AdminSubmissionUpload>} The upload record, including its status and decision.
   * @throws {ApiNotFoundError} When the upload is not an active upload of the submission.
   * @memberof SubmissionUploadService
   */
  async getAdminSubmissionUpload(scope: SubmissionUploadScope): Promise<AdminSubmissionUpload> {
    return this.submissionUploadRepository.getAdminSubmissionUpload(scope);
  }

  /**
   * Resolve the Blueprint a new submission starts with: it becomes the submission's default and pins its first upload.
   *
   * Resolution order:
   * 1. If a `blueprint_id` was supplied, validate it is currently available and use it. An unavailable id is a
   *    client error (HTTP 400).
   * 2. Otherwise use the active system default Blueprint.
   *
   * @param {number | null} [requestedBlueprintId] - Optional caller-supplied Blueprint id.
   * @returns {Promise<number>} - The resolved `blueprint_id` to store as the submission's default.
   * @throws {HTTP400} If a requested Blueprint id is not available.
   * @throws {ApiGeneralError} If no Blueprint can be resolved (none requested and no system default).
   * @memberof SubmissionUploadService
   */
  async resolveBlueprintIdForNewSubmission(requestedBlueprintId?: number | null): Promise<number> {
    if (requestedBlueprintId != null) {
      return this.getAvailableBlueprintId(requestedBlueprintId);
    }

    const defaultBlueprintId = await this.blueprintRepository.findDefaultBlueprintId();

    if (defaultBlueprintId === null) {
      throw new ApiGeneralError('No default Blueprint is configured', [
        'SubmissionUploadService->resolveBlueprintIdForNewSubmission',
        'no Blueprint was requested and no active default Blueprint exists'
      ]);
    }

    return defaultBlueprintId;
  }

  /**
   * Resolve the Blueprint a new upload should be pinned to. Once stored on the upload it never changes.
   *
   * Resolution order:
   * 1. If a `blueprint_id` was supplied, use it when it is the submission's own default Blueprint (grandfathered
   *    in, even if since retired) or is currently available. Any other id is a client error (HTTP 400).
   * 2. Otherwise use the submission's default Blueprint, whether or not it has since been retired, so
   *    re-submissions stay stable when the system default Blueprint changes.
   * 3. Otherwise (the submission has no default) fall back to the active system default Blueprint.
   *
   * @param {number} submissionId - The submission the upload belongs to.
   * @param {number | null} [requestedBlueprintId] - Optional caller-supplied Blueprint id.
   * @returns {Promise<number>} - The resolved `blueprint_id` to store on the upload.
   * @throws {HTTP400} If a requested Blueprint id is neither the submission's default nor available.
   * @throws {ApiGeneralError} If no Blueprint can be resolved (no submission default and no system default).
   * @memberof SubmissionUploadService
   */
  async resolveBlueprintIdForUpload(submissionId: number, requestedBlueprintId?: number | null): Promise<number> {
    if (requestedBlueprintId != null) {
      const submission = await this.submissionService.getSubmissionRecordBySubmissionId(submissionId);

      if (submission.default_blueprint_id === requestedBlueprintId) {
        return requestedBlueprintId;
      }

      return this.getAvailableBlueprintId(requestedBlueprintId);
    }

    const defaultBlueprintId = await this.submissionService.findSubmissionDefaultBlueprintId(submissionId);

    if (defaultBlueprintId === null) {
      throw new ApiGeneralError('No default Blueprint is configured', [
        'SubmissionUploadService->resolveBlueprintIdForUpload',
        `submission_id ${submissionId} has no default Blueprint and no active default Blueprint exists`
      ]);
    }

    return defaultBlueprintId;
  }

  /**
   * Validate that a caller-supplied Blueprint is currently available for new uploads.
   *
   * @private
   * @param {number} requestedBlueprintId - Caller-supplied Blueprint id.
   * @returns {Promise<number>} - The available `blueprint_id`.
   * @throws {HTTP400} If the Blueprint does not exist or is not available.
   * @memberof SubmissionUploadService
   */
  private async getAvailableBlueprintId(requestedBlueprintId: number): Promise<number> {
    const blueprintId = await this.blueprintRepository.findActiveBlueprintById(requestedBlueprintId);

    if (blueprintId === null) {
      throw new HTTP400('Requested Blueprint is not available', [
        'SubmissionUploadService->getAvailableBlueprintId',
        `blueprint_id ${requestedBlueprintId} does not exist or is no longer available for new uploads`
      ]);
    }

    return blueprintId;
  }

  /**
   * Get the blueprint an active upload is pinned to, including a blueprint that has since been retired.
   *
   * @param {SubmissionUploadScope} scope - Submission and upload ownership boundary.
   * @returns {Promise<Blueprint>} - The upload's blueprint.
   * @throws {ApiNotFoundError} When the upload does not belong to the submission.
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadBlueprint(scope: SubmissionUploadScope): Promise<Blueprint> {
    const upload = await this.submissionUploadRepository.getSubmissionUploadBySubmissionId(
      scope.submissionId,
      scope.submissionUploadId
    );

    return this.blueprintService.getBlueprint(upload.blueprint_id);
  }

  /**
   * Retrieves a single submission_upload record by its ID.
   *
   * @param {string} submissionUploadId The ID of the submission upload artifact
   * @returns {Promise<SubmissionUpload>} The submission upload artifact record
   * @memberof SubmissionUploadService
   */
  async getSubmissionUpload(submissionUploadId: string): Promise<SubmissionUpload> {
    return this.submissionUploadRepository.getSubmissionUpload(submissionUploadId);
  }

  /**
   * Retrieves and row-locks a single submission_upload record by its ID.
   *
   * Use this in transactional worker gates to prevent concurrent jobs from
   * starting for the same submission_upload_id.
   *
   * @param {string} submissionUploadId The ID of the submission upload artifact
   * @returns {Promise<SubmissionUpload>} The locked submission upload record
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadWithLock(submissionUploadId: string): Promise<SubmissionUpload> {
    return this.submissionUploadRepository.getSubmissionUploadWithLock(submissionUploadId);
  }

  /**
   * Try to take the per-upload ingestion lock for the current transaction.
   *
   * Process-stage workers hold this for the full ingestion so a retried job cannot run
   * alongside an earlier attempt that is still persisting the same upload.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<boolean>} True when the lock was acquired.
   * @memberof SubmissionUploadService
   */
  async tryLockSubmissionUploadIngestion(submissionUploadId: string): Promise<boolean> {
    return this.submissionUploadRepository.tryLockSubmissionUploadIngestion(submissionUploadId);
  }

  /**
   * Retrieves a submission_upload record only if it belongs to the submission identified by the given UUID.
   * Use this to validate path parameters (submissionId + submissionUploadId) before acting on an upload.
   *
   * @param {string} submissionUuid Submission UUID from path (submission.uuid)
   * @param {string} submissionUploadId Submission upload ID from path
   * @returns {Promise<SubmissionUpload>} The submission upload record
   * @throws {ApiNotFoundError} If the submission or upload does not exist, or the upload does not belong to the submission (mapped to 404 by error handler)
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadBySubmissionUuid(
    submissionUuid: string,
    submissionUploadId: string
  ): Promise<SubmissionUpload> {
    return this.submissionUploadRepository.getSubmissionUploadBySubmissionUuid(submissionUuid, submissionUploadId);
  }

  /**
   * Get an active upload only when it belongs to the numeric submission ID.
   *
   * @param {number} submissionId ID of the submission that owns the upload.
   * @param {string} submissionUploadId UUID of the submission upload.
   * @returns {Promise<SubmissionUpload>} The requested submission upload.
   * @throws {ApiNotFoundError} When the upload does not belong to the submission.
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadBySubmissionId(submissionId: number, submissionUploadId: string): Promise<SubmissionUpload> {
    return this.submissionUploadRepository.getSubmissionUploadBySubmissionId(submissionId, submissionUploadId);
  }

  /**
   * Get one page of an upload's features at any lifecycle stage (unreviewed, current or superseded), with the total.
   *
   * Security does not filter the list: the route authorizes the caller for the whole submission.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are returned.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type of the features returned.
   * @param {ApiPaginationOptions} pagination Page, page size and sort.
   * @returns {Promise<SubmissionFeaturePage>} The page of the upload's features and its pagination totals.
   * @throws {ApiNotFoundError} If the submission has no active upload with the ID.
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadFeaturePage(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionFeaturePage> {
    await this.getSubmissionUploadBySubmissionId(submissionId, submissionUploadId);

    const features = await this.submissionFeatureService.getSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      filters,
      pagination
    );
    const total = await this.submissionFeatureService.getSubmissionUploadFeaturesCount(
      submissionId,
      submissionUploadId,
      filters
    );

    return { features, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Get the feature types of an upload's features at any lifecycle stage (unreviewed, current or superseded).
   *
   * Security does not filter the list: the route authorizes the caller for the whole submission.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose feature types are returned.
   * @returns {Promise<SubmissionFeatureTypeName[]>} The feature types, ordered by name.
   * @throws {ApiNotFoundError} If the submission has no active upload with the ID.
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadFeatureTypes(
    submissionId: number,
    submissionUploadId: string
  ): Promise<SubmissionFeatureTypeName[]> {
    await this.getSubmissionUploadBySubmissionId(submissionId, submissionUploadId);

    return this.submissionFeatureService.getSubmissionUploadFeatureTypes(submissionId, submissionUploadId);
  }

  /**
   * Retrieves all submission_upload records for the given submission, with filters and pagination.
   *
   * @param {number} submissionId
   * @param {SubmissionUploadFilters} filters
   * @param {ApiPaginationOptions} pagination
   * @returns {Promise<SubmissionUpload[]>} Array of all submission upload artifacts
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadsBySubmissionId(
    submissionId: number,
    filters?: SubmissionUploadFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SubmissionUpload[]> {
    return this.submissionUploadRepository.getSubmissionUploadsBySubmissionId(submissionId, filters, pagination);
  }

  /**
   * Find ticket-scoped submission upload timeline records.
   *
   * @param {string} ticketId Ticket UUID.
   * @returns {Promise<TicketSubmissionUpload[]>} Submission uploads linked to the ticket.
   * @memberof SubmissionUploadService
   */
  async findSubmissionUploadsByTicketId(ticketId: string): Promise<TicketSubmissionUpload[]> {
    return this.submissionUploadRepository.findSubmissionUploadsByTicketId(ticketId);
  }

  /**
   * Retrieves a submission_upload record by upload_id (reverse lookup).
   *
   * @param {string} uploadId The upload_id to look up
   * @returns {Promise<SubmissionUpload | null>} The submission upload record
   * @memberof SubmissionUploadService
   */
  async getSubmissionUploadByUploadId(uploadId: string): Promise<SubmissionUpload> {
    return this.submissionUploadRepository.getSubmissionUploadByUploadId(uploadId);
  }

  /**
   * Create a dedicated access team, insert a new submission_upload record and record its initial
   * processing status so the status history starts at the upload's first status.
   *
   * @param {CreateSubmissionUpload} submissionUpload The artifact data to insert
   * @param {number} requestorSystemUserId Authenticated user who initiated the upload
   * @param {number[]} [submitterSystemUserIds] Additional members of the upload's team
   * @returns {Promise<{ submission_upload_id: string }>} Newly created submission upload ID.
   * @throws {ApiConflictError} When a lock is not granted within `SUBMISSION_UPLOAD_LOCK_TIMEOUT`.
   * @memberof SubmissionUploadService
   */
  async insertSubmissionUpload(
    submissionUpload: CreateSubmissionUpload,
    requestorSystemUserId: number,
    submitterSystemUserIds: number[] = []
  ): Promise<{ submission_upload_id: string }> {
    // Members can manage this upload while they also belong to the submission's team, which grants read access.
    const team = await this.teamService.createTeam({
      name: `Submission Upload Team ${submissionUpload.upload_id}`,
      description: `Auto-generated access team for submission upload ${submissionUpload.upload_id}.`,
      system_user_ids: [...new Set([requestorSystemUserId, ...submitterSystemUserIds])]
    });

    // Match approval's row-lock-before-submission-lock order. The insert then atomically links the
    // latest upload as its predecessor; the advisory lock also serializes concurrent first uploads.
    // The closure job holds the submission lock while it waits for screening. Without a limit, this request would hold
    // every upload row for as long, and decisions on those uploads would wait behind it.
    await this.submissionUploadRepository.setSubmissionUploadLockTimeout();
    await this.submissionUploadRepository.lockSubmissionUploadsForSubmissionId(submissionUpload.submission_id);
    await this.submissionService.lockSubmissionFeatureStateForSubmissionId(submissionUpload.submission_id);

    const inserted = await this.submissionUploadRepository.insertSubmissionUpload({
      ...submissionUpload,
      team_id: team.team_id
    });

    await this.submissionUploadProcessingStatusRepository.insertSubmissionUploadProcessingStatus(
      inserted.submission_upload_id,
      submissionUpload.status
    );

    return inserted;
  }

  /**
   * Updates an existing submission_upload record by ID.
   *
   * @param {string} submissionUploadId The ID of the artifact to update
   * @param {UpdateSubmissionUpload} submissionUpload Fields to update
   * @returns {Promise<{ submission_upload_id: string }>} Updated artifact ID
   * @memberof SubmissionUploadService
   */
  async updateSubmissionUpload(
    submissionUploadId: string,
    submissionUpload: UpdateSubmissionUpload
  ): Promise<{ submission_upload_id: string }> {
    await this.assertSubmissionUploadCanBeChanged(submissionUploadId);
    return this.submissionUploadRepository.updateSubmissionUpload(submissionUploadId, submissionUpload);
  }

  /**
   * Validate a status transition against an allowed current-status set.
   *
   * @private
   * @param {string} submissionUploadId Submission upload identifier.
   * @param {SubmissionUpload['status']} currentStatus Current persisted status.
   * @param {SubmissionUpload['status'][]} allowedCurrentStatuses Allowed source statuses.
   * @returns {void}
   * @memberof SubmissionUploadService
   */
  private assertStatusCanChange(
    submissionUploadId: string,
    currentStatus: SubmissionUpload['status'],
    allowedCurrentStatuses: SubmissionUpload['status'][]
  ): void {
    if (!allowedCurrentStatuses.includes(currentStatus)) {
      throw new ApiConflictError('Invalid submission upload status transition', [
        'SubmissionUploadService->transitionSubmissionUploadStatus',
        { submissionUploadId, currentStatus, allowedCurrentStatuses }
      ]);
    }
  }

  /**
   * Transition submission upload status after asserting the current status is allowed.
   *
   * This is the only path that writes `submission_upload.status`. On one connection it locks the
   * active upload row, validates the transition, end-dates the history rows the new status
   * supersedes, updates the current status and inserts the new history row. The caller owns the
   * transaction, so a failure at any step rolls back every write together. A transition to the
   * status the upload already holds is a no-op that writes nothing.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @param {SubmissionUpload['status']} nextStatus Status to persist after validation.
   * @param {SubmissionUpload['status'][]} allowedCurrentStatuses Current statuses permitted to make the transition.
   * @returns {Promise<void>} Resolves after the validated status transition and its history row are persisted.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadStatus(
    submissionUploadId: string,
    nextStatus: SubmissionUpload['status'],
    allowedCurrentStatuses: SubmissionUpload['status'][]
  ): Promise<void> {
    const current = await this.getSubmissionUploadWithLock(submissionUploadId);

    if (current.status === nextStatus) {
      return;
    }

    this.assertStatusCanChange(submissionUploadId, current.status, allowedCurrentStatuses);

    const supersededCount =
      await this.submissionUploadProcessingStatusRepository.endActiveSubmissionUploadProcessingStatuses(
        submissionUploadId,
        getSupersededProcessingStatuses(nextStatus)
      );

    if (supersededCount > 0) {
      defaultLog.info({
        label: 'transitionSubmissionUploadStatus',
        message: 'Superseded processing status history rows',
        submissionUploadId,
        currentStatus: current.status,
        nextStatus,
        supersededCount
      });
    }

    await this.submissionUploadRepository.updateSubmissionUploadStatus(submissionUploadId, nextStatus);
    await this.submissionUploadProcessingStatusRepository.insertSubmissionUploadProcessingStatus(
      submissionUploadId,
      nextStatus
    );
  }

  /**
   * Submit a draft upload: attach its ticket and make it ready for ingestion.
   * - draft -> uploaded
   * - all other statuses -> conflict
   *
   * The ticket is attached before the status changes, because only a draft upload may lack a ticket.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @param {string} ticketId Ticket opened for the submitted upload.
   * @returns {Promise<void>} Resolves after the ticket is attached and the upload is `uploaded`.
   * @throws {ApiConflictError} If the upload is not a draft.
   * @memberof SubmissionUploadService
   */
  async submitDraftSubmissionUpload(submissionUploadId: string, ticketId: string): Promise<void> {
    const current = await this.getSubmissionUploadWithLock(submissionUploadId);
    this.assertStatusCanChange(submissionUploadId, current.status, ['draft']);

    await this.submissionUploadRepository.updateSubmissionUpload(submissionUploadId, { ticket_id: ticketId });
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'uploaded', ['draft']);
  }

  /**
   * Transition to ingesting when the process stage starts.
   * - uploaded -> ingesting
   * - ingesting -> ingesting (no-op, idempotent retry)
   * - all other statuses -> conflict
   *
   * @param {string} submissionUploadId Submission upload scope.
   * @returns {Promise<void>} Resolves after transition to `ingesting`, including an idempotent no-op.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadToIngesting(submissionUploadId: string): Promise<void> {
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'ingesting', ['uploaded']);
  }

  /**
   * Transition to ingested when process stage completes successfully.
   * - ingesting -> ingested
   * - ingested -> ingested (no-op)
   * - all other statuses -> conflict
   *
   * @param {string} submissionUploadId Submission upload scope.
   * @returns {Promise<void>} Resolves after transition to `ingested`, including an idempotent no-op.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadToIngested(submissionUploadId: string): Promise<void> {
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'ingested', ['ingesting']);
  }

  /**
   * Transition to invalid for deterministic validation failure.
   * - any active processing stage -> invalid
   * - invalid -> invalid (no-op)
   * - all other statuses -> conflict
   *
   * @param {string} submissionUploadId Submission upload scope.
   * @returns {Promise<void>} Resolves after transition to `invalid`, including an idempotent no-op.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadToInvalid(submissionUploadId: string): Promise<void> {
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'invalid', ACTIVE_UPLOAD_PROCESSING_STAGES);
  }

  /**
   * Transition to failed when a processing job exhausts its retries or its artifact fails scanning.
   * - any non-terminal processing stage -> failed
   * - failed -> failed (no-op)
   * - indexed / invalid -> conflict
   *
   * @param {string} submissionUploadId Submission upload scope.
   * @returns {Promise<void>} Resolves after transition to `failed`, including an idempotent no-op.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadToFailed(submissionUploadId: string): Promise<void> {
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'failed', ACTIVE_UPLOAD_PROCESSING_STAGES);
  }

  /**
   * Transition to indexing when the indexing stage starts.
   * - reconciled -> indexing
   * - indexing -> indexing (no-op)
   * - all other statuses -> conflict
   *
   * @param {string} submissionUploadId Submission upload scope.
   * @returns {Promise<void>} Resolves after transition to `indexing`, including an idempotent no-op.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadToIndexing(submissionUploadId: string): Promise<void> {
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'indexing', ['reconciled']);
  }

  /**
   * Transition to indexed when the indexing stage completes successfully.
   * - indexing -> indexed
   * - indexed -> indexed (no-op)
   * - all other statuses -> conflict
   *
   * @param {string} submissionUploadId Submission upload scope.
   * @returns {Promise<void>} Resolves after transition to `indexed`, including an idempotent no-op.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadToIndexed(submissionUploadId: string): Promise<void> {
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'indexed', ['indexing']);
  }

  /**
   * Complete reconciliation for a submission upload.
   *
   * Reconciliation runs inside one transaction, so the upload moves straight from `ingested` to
   * `reconciled` with no intermediate status.
   * - ingested -> reconciled
   * - reconciled -> reconciled (no-op)
   * - all other statuses -> conflict
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<void>} Resolves after transition to `reconciled`, including an idempotent no-op.
   * @memberof SubmissionUploadService
   */
  async transitionSubmissionUploadToReconciled(submissionUploadId: string): Promise<void> {
    await this.transitionSubmissionUploadStatus(submissionUploadId, 'reconciled', ['ingested']);
  }

  /**
   * Find the active processing status history of an upload that belongs to the given submission.
   *
   * One query resolves both the ownership check and the rows: no rows means the upload is not an
   * active upload of that submission, and a single row with null status columns means the upload
   * has no processing history yet. Rows are returned earliest first, in the order the statuses were
   * entered. Superseded rows (end-dated by reprocessing) are excluded.
   *
   * @param {number} submissionId Submission ID from the request path.
   * @param {string} submissionUploadId Submission upload UUID from the request path.
   * @returns {Promise<SubmissionUploadProcessingStatusHistoryItem[]>} Active processing status rows, earliest first.
   * @throws {ApiNotFoundError} If the upload does not exist or does not belong to the submission.
   * @memberof SubmissionUploadService
   */
  async findSubmissionUploadProcessingStatusHistory(
    submissionId: number,
    submissionUploadId: string
  ): Promise<SubmissionUploadProcessingStatusHistoryItem[]> {
    const rows = await this.submissionUploadProcessingStatusRepository.findSubmissionUploadProcessingStatusHistory(
      submissionId,
      submissionUploadId
    );

    if (!rows.length) {
      throw new ApiNotFoundError('Submission upload not found', [
        'SubmissionUploadService->findSubmissionUploadProcessingStatusHistory',
        { submissionId, submissionUploadId }
      ]);
    }

    return rows.flatMap((row) =>
      row.submission_upload_status_id === null
        ? []
        : [
            {
              submission_upload_status_id: row.submission_upload_status_id,
              submission_upload_id: row.submission_upload_id,
              status: row.status,
              create_date: row.create_date
            }
          ]
    );
  }

  /**
   * Record a human review decision on a submission upload.
   *
   * The upload row is locked first so a decision cannot race processing transitions or a concurrent
   * decision. Approval is recorded as `approving` and applied by the approval job, which activates the
   * upload's features; while it is `approving`, re-approving is idempotent and every other decision is
   * refused. `pending` and `denied` are refused once any of the upload's features has been activated.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @param {UpdateSubmissionUploadDecision} data Requested decision.
   * @returns {Promise<SubmissionUploadDecisionResult>} Persisted decision; `approving` while an approval is queued.
   * @throws {HTTP409} When a non-approval decision is requested while an approval is being applied.
   * @throws {ApiConflictError} When a lock is not granted within `SUBMISSION_UPLOAD_LOCK_TIMEOUT`.
   * @memberof SubmissionUploadService
   */
  async updateSubmissionUploadDecision(
    submissionUploadId: string,
    data: UpdateSubmissionUploadDecision
  ): Promise<SubmissionUploadDecisionResult> {
    await this.submissionUploadRepository.setSubmissionUploadLockTimeout();
    const upload = await this.getSubmissionUploadWithLock(submissionUploadId);

    if (data.decision === 'approved') {
      return this.requestSubmissionUploadApproval(upload);
    }

    if (upload.decision === 'approving') {
      throw new HTTP409('Submission upload approval is being applied and cannot be changed until it completes');
    }

    await this.assertSubmissionUploadHasNoActivatedFeatures(upload.submission_upload_id);

    return this.recordDecision(upload.submission_upload_id, data.decision);
  }

  /**
   * Apply a queued approval: copy to the upload's features the security rules of the published features they
   * replace, activate the upload's reconciled features, invalidate the submission's closure, record `approved` and
   * queue the closure rebuild.
   *
   * Called by the approval job in its own transaction. The upload row is locked, and an upload that is no
   * longer `approving` is skipped, so a duplicate or retried job never applies an approval twice. The
   * approval preconditions are asserted again because the request that recorded `approving` committed
   * before this transaction began.
   *
   * Waits, and makes wait: the copy takes the assignment locks of this upload and of every upload that holds a
   * published feature it replaces, with no wait limit, and holds them with the upload row and the submission's
   * feature-state lock until the transaction ends. So this waits for a screening or a rule change in flight on
   * those uploads, and a rule change on them that arrives meanwhile gets a conflict after
   * `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<void>} Resolves after the approval is applied, after a superseded upload is returned to
   *   `pending`, or immediately when there is none to apply.
   * @throws {HTTP400} When the upload no longer meets the approval preconditions.
   * @throws {ApiConflictError} When the rules of the published features cannot be copied
   *   ({@link SubmissionFeatureSecurityService.copySubmissionFeatureSecurityToSuccessors}). Nothing is activated.
   * @memberof SubmissionUploadService
   */
  async applySubmissionUploadApproval(submissionUploadId: string): Promise<void> {
    const upload = await this.getSubmissionUploadWithLock(submissionUploadId);

    if (upload.decision !== 'approving') {
      defaultLog.info({
        label: 'applySubmissionUploadApproval',
        message: 'Skipping approval because the upload is not approving',
        submissionUploadId,
        decision: upload.decision
      });

      return;
    }

    // A newer upload can supersede this one after approval was requested. Retrying can never succeed, so
    // return it to pending straight away; the newer upload was reconciled against its pending features.
    if (upload.successor_submission_upload_id) {
      defaultLog.warn({
        label: 'applySubmissionUploadApproval',
        message: 'Returning approval to pending because a newer upload superseded the upload',
        submissionUploadId,
        successorSubmissionUploadId: upload.successor_submission_upload_id
      });

      await this.submissionUploadRepository.updateSubmissionUploadDecision(submissionUploadId, 'pending');

      return;
    }

    await this.assertSubmissionUploadCanBeApproved(upload);

    // A rule can have been added to a published feature since reconciliation copied its rules to this upload, so
    // copy again from the features this approval ends, before it ends them. The feature-state lock is taken first:
    // it keeps those features the same until they are ended below, and every transaction that takes it and the
    // security locks takes it first.
    await this.submissionService.lockSubmissionFeatureStateForSubmissionId(upload.submission_id);
    await this.submissionFeatureSecurityService.copySubmissionFeatureSecurityToSuccessors(
      upload.submission_id,
      upload.submission_upload_id,
      'published'
    );

    // Not a constructor member: SubmissionUploadReconciliationService constructs a SubmissionUploadService, so
    // creating it in this constructor would recurse.
    const submissionUploadReconciliationService = new SubmissionUploadReconciliationService(this.connection);
    await submissionUploadReconciliationService.activateSubmissionUploadReconciliation(upload.submission_upload_id);

    // Feature activation changes the graph consumed by authorization. Remove the prior derived snapshot
    // in the same transaction so readers can never combine newly-active features with stale closure
    // self-loops. Until the asynchronous rebuild commits, canonical authorization fails closed.
    await this.submissionFeatureClosureService.invalidateClosureForSubmission(upload.submission_id);

    await this.submissionUploadRepository.updateSubmissionUploadDecision(upload.submission_upload_id, 'approved');

    await SubmissionUploadService.dependencies.publishComputeSubmissionFeatureClosureJob(this.connection, {
      submissionUploadId: upload.submission_upload_id
    });
  }

  /**
   * Return an upload whose approval could not be applied to `pending`.
   *
   * Called after the approval job exhausted its retries. Each failed attempt rolled back, so the upload's
   * features were never activated. Uploads that are not `approving` are left unchanged.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<void>} Resolves after a still-approving upload has been returned to `pending`.
   * @memberof SubmissionUploadService
   */
  async revertSubmissionUploadApproval(submissionUploadId: string): Promise<void> {
    const upload = await this.getSubmissionUploadWithLock(submissionUploadId);

    if (upload.decision !== 'approving') {
      return;
    }

    await this.submissionUploadRepository.updateSubmissionUploadDecision(submissionUploadId, 'pending');
  }

  /**
   * Re-index an unapproved upload, optionally against a different blueprint.
   *
   * Returns the upload to `reconciled` and queues the index job in the caller's transaction, so the request either
   * commits both or neither. The index job then rebuilds the upload's validation errors, property rows and
   * relationships in one transaction, recomputes closure and re-runs automatic security screening. Reconciled features
   * are reused unchanged.
   *
   * The current status is checked before taking the row lock, so a request for an upload that a processing job is
   * still working on is rejected straight away instead of waiting for the job's transaction to commit.
   *
   * @param {SubmissionUploadScope} scope Submission and upload ownership boundary.
   * @param {number} blueprintId Blueprint to index with: the upload's current blueprint (even if since retired), the
   *   submission's default blueprint, or an available blueprint.
   * @returns {Promise<void>} Resolves after the upload is returned to `reconciled` and its index job is queued.
   * @throws {ApiNotFoundError} When the upload does not belong to the submission.
   * @throws {HTTP409} When the upload is approved, decided, superseded, or not in a re-indexable status.
   * @throws {HTTP400} When the requested blueprint cannot be used.
   * @throws {ApiConflictError} When a lock is not granted within `SUBMISSION_UPLOAD_LOCK_TIMEOUT`.
   * @memberof SubmissionUploadService
   */
  async reindexSubmissionUpload(scope: SubmissionUploadScope, blueprintId: number): Promise<void> {
    const { submissionId, submissionUploadId } = scope;

    const upload = await this.submissionUploadRepository.getSubmissionUploadBySubmissionId(
      submissionId,
      submissionUploadId
    );
    this.assertSubmissionUploadStatusCanBeReindexed(upload);

    await this.submissionUploadRepository.setSubmissionUploadLockTimeout();
    const lockedUpload = await this.assertSubmissionUploadCanBeChanged(submissionUploadId);
    await this.assertSubmissionUploadCanBeReindexed(scope, lockedUpload);

    if (blueprintId !== lockedUpload.blueprint_id) {
      const resolvedBlueprintId = await this.resolveBlueprintIdForUpload(submissionId, blueprintId);
      await this.submissionUploadRepository.updateSubmissionUploadBlueprint(submissionUploadId, resolvedBlueprintId);
    }

    await this.transitionSubmissionUploadStatus(submissionUploadId, 'reconciled', REINDEX_START_STATUSES);
    await SubmissionUploadService.dependencies.publishIndexSubmissionFeaturesJob(this.connection, {
      submissionUploadId
    });
  }

  /**
   * Assert that an upload's status allows re-indexing.
   *
   * @param {SubmissionUpload} upload Submission upload.
   * @returns {void}
   * @throws {HTTP409} When the upload is still processing or never reached a re-indexable status.
   * @memberof SubmissionUploadService
   */
  private assertSubmissionUploadStatusCanBeReindexed(upload: SubmissionUpload): void {
    if (!REINDEX_START_STATUSES.includes(upload.status)) {
      throw new HTTP409(`Submission upload cannot be re-indexed while its status is ${upload.status}`);
    }
  }

  /**
   * Assert that a locked upload can be re-indexed.
   *
   * Only unapproved, undecided and current uploads can be re-indexed: published feature state is immutable, and a
   * superseded upload's pending features have already been ended. A failed upload can be re-indexed only when it
   * failed after reconciliation, because indexing reuses the reconciled features.
   *
   * @param {SubmissionUploadScope} scope Submission and upload ownership boundary.
   * @param {SubmissionUpload} lockedUpload Locked submission upload.
   * @returns {Promise<void>} Resolves when the upload can be re-indexed.
   * @throws {HTTP409} When the upload is decided, superseded, or not in a re-indexable status.
   * @memberof SubmissionUploadService
   */
  private async assertSubmissionUploadCanBeReindexed(
    scope: SubmissionUploadScope,
    lockedUpload: SubmissionUpload
  ): Promise<void> {
    this.assertSubmissionUploadStatusCanBeReindexed(lockedUpload);

    if (lockedUpload.decision !== 'pending') {
      throw new HTTP409(`Submission upload cannot be re-indexed after it was ${lockedUpload.decision}`);
    }

    if (lockedUpload.successor_submission_upload_id) {
      throw new HTTP409('Submission upload has been superseded by a newer upload');
    }

    if (lockedUpload.status !== 'failed') {
      return;
    }

    const history = await this.submissionUploadProcessingStatusRepository.findSubmissionUploadProcessingStatusHistory(
      scope.submissionId,
      scope.submissionUploadId
    );
    const wasReconciled = history.some((row) => row.status === 'reconciled');

    if (!wasReconciled) {
      throw new HTTP409('Submission upload failed before reconciliation and cannot be re-indexed');
    }
  }

  /**
   * Validate an approval, record it as `approving` and queue the job that applies it, or return the existing
   * approval idempotently.
   *
   * The job is queued in the request transaction, so an upload is never left `approving` without a durable job
   * to apply the approval.
   *
   * @param {SubmissionUpload} upload Locked submission upload.
   * @returns {Promise<SubmissionUploadDecisionResult>} `approving`, or `approved` when the approval was already applied.
   * @memberof SubmissionUploadService
   */
  private async requestSubmissionUploadApproval(upload: SubmissionUpload): Promise<SubmissionUploadDecisionResult> {
    if (upload.decision === 'approved' || upload.decision === 'approving') {
      return { submission_upload_id: upload.submission_upload_id, decision: upload.decision };
    }

    await this.assertSubmissionUploadCanBeApproved(upload);

    const approving = await this.submissionUploadRepository.updateSubmissionUploadDecision(
      upload.submission_upload_id,
      'approving'
    );

    await SubmissionUploadService.dependencies.publishApproveSubmissionUploadJob(this.connection, {
      submissionUploadId: upload.submission_upload_id
    });

    return { submission_upload_id: approving.submission_upload_id, decision: approving.decision };
  }

  /**
   * Persist a decision that has no lifecycle side effects.
   *
   * @param {string} submissionUploadId Locked submission upload identifier.
   * @param {Exclude<UpdateSubmissionUploadDecision['decision'], 'approved'>} decision Requested decision.
   * @returns {Promise<SubmissionUploadDecisionResult>} Persisted decision.
   * @memberof SubmissionUploadService
   */
  private async recordDecision(
    submissionUploadId: string,
    decision: Exclude<UpdateSubmissionUploadDecision['decision'], 'approved'>
  ): Promise<SubmissionUploadDecisionResult> {
    const updated = await this.submissionUploadRepository.updateSubmissionUploadDecision(submissionUploadId, decision);

    return { submission_upload_id: updated.submission_upload_id, decision: updated.decision };
  }

  /**
   * Publish history of a submission: every upload with its review state, newest first.
   *
   * The wire values predate the `decision` column and are kept stable for external consumers: a
   * soft-deleted upload is `deleted`, a pending or still-approving decision is `submitted`.
   * Requires submission-team authorization or system-administrator access, enforced by middleware.
   *
   * @param {string} submissionUuid Submission UUID whose uploads are requested.
   * @returns {Promise<SubmissionHistoryResponse>} Submission identifier and one entry per upload.
   * @throws {ApiNotFoundError} If the submission does not exist.
   * @memberof SubmissionUploadService
   */
  async findSubmissionDecisionHistoryByUuid(submissionUuid: string): Promise<SubmissionHistoryResponse> {
    const rows = await this.submissionUploadRepository.findSubmissionUploadDecisionHistoryBySubmissionUuid(
      submissionUuid
    );

    let submissionId: number;
    if (rows.length > 0) {
      submissionId = rows[0].submission_id;
    } else {
      const submission = await this.submissionService.getSubmissionIdByUUID(submissionUuid);
      submissionId = submission.submission_id;
    }

    const history = rows.map((row) => ({
      submissionUploadId: row.submission_upload_id,
      status: toSubmissionUploadHistoryStatus(row.decision, row.record_end_date),
      createDate: row.create_date
    }));

    return { submissionId, history };
  }

  /**
   * Assert that an upload has never activated feature state.
   *
   * Once any upload-owned feature has an effective date, later non-approval decisions or upload
   * edits must be represented by a new upload. Superseding those features does not restore mutability.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<void>} Resolves when the upload has no previously activated feature rows.
   * @throws {HTTP409} When the upload owns any feature that has ever been activated.
   * @memberof SubmissionUploadService
   */
  private async assertSubmissionUploadHasNoActivatedFeatures(submissionUploadId: string): Promise<void> {
    const activatedCount = await this.submissionFeatureService.getActivatedSubmissionFeatureCountBySubmissionUploadId(
      submissionUploadId
    );

    if (activatedCount > 0) {
      throw new HTTP409(
        'Submission uploads with activated features are immutable. Corrections to published feature state require a new upload.'
      );
    }
  }

  /**
   * Assert that no active upload affected by bulk deletion has ever activated feature state.
   *
   * @param {number} submissionId Submission identifier.
   * @returns {Promise<void>} Resolves when no active upload in the submission has activated features.
   * @throws {HTTP409} When any upload owns a feature that has ever been activated.
   * @memberof SubmissionUploadService
   */
  private async assertSubmissionHasNoActivatedFeatures(submissionId: number): Promise<void> {
    const activatedCount = await this.submissionFeatureService.getActivatedSubmissionFeatureCountBySubmissionId(
      submissionId
    );

    if (activatedCount > 0) {
      throw new HTTP409(
        'Submission uploads with activated features are immutable. Corrections to published feature state require a new upload.'
      );
    }
  }

  /**
   * Assert that upload processing and automated validation have completed before feature activation.
   *
   * @param {SubmissionUpload} upload Locked submission upload.
   * @returns {Promise<void>} Resolves when processing and automated validation permit approval.
   * @memberof SubmissionUploadService
   */
  private async assertSubmissionUploadCanBeApproved(upload: SubmissionUpload): Promise<void> {
    if (upload.status !== 'indexed') {
      throw new HTTP400('Submission upload must be indexed before approval');
    }

    if (upload.successor_submission_upload_id) {
      throw new HTTP400('Submission upload has been superseded by a newer upload');
    }

    const submissionValidationService = new SubmissionValidationService(this.connection);
    const validation = await submissionValidationService.getSubmissionValidationBySubmissionUploadId(
      upload.submission_upload_id
    );

    if (validation?.status !== 'completed') {
      throw new HTTP400('Submission upload validation must be completed before approval');
    }
  }

  /**
   * Soft-deletes a single active submission_upload record by ID.
   *
   * @param {string} submissionUploadId The ID of the record to soft-delete
   * @returns {Promise<void>} Resolves after the active submission upload has been soft-deleted.
   * @memberof SubmissionUploadService
   */
  async softDeleteSubmissionUpload(submissionUploadId: string): Promise<void> {
    await this.assertSubmissionUploadCanBeChanged(submissionUploadId);
    return this.submissionUploadRepository.softDeleteSubmissionUpload(submissionUploadId);
  }

  /**
   * Soft-deletes all active submission_upload records for a given submission.
   *
   * @param {number} submissionId The submission whose uploads should be soft-deleted
   * @returns {Promise<number>} The number of records soft-deleted
   * @memberof SubmissionUploadService
   */
  async softDeleteSubmissionUploadsBySubmissionId(submissionId: number): Promise<number> {
    await this.submissionUploadRepository.lockSubmissionUploadsForSubmissionId(submissionId);
    await this.assertSubmissionHasNoActivatedFeatures(submissionId);
    return this.submissionUploadRepository.softDeleteSubmissionUploadsBySubmissionId(submissionId);
  }

  /**
   * Assert that a submission upload can still be changed or removed.
   *
   * The upload row is locked before checking activated features, matching approval lock ordering and
   * preventing a concurrent approval from racing the immutability check.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<SubmissionUpload>} The locked upload row, for callers that guard on its current state.
   * @throws {HTTP409} When the upload has already been approved.
   * @memberof SubmissionUploadService
   */
  private async assertSubmissionUploadCanBeChanged(submissionUploadId: string): Promise<SubmissionUpload> {
    const lockedUpload = await this.getSubmissionUploadWithLock(submissionUploadId);
    await this.assertSubmissionUploadHasNoActivatedFeatures(submissionUploadId);

    return lockedUpload;
  }

  /**
   * Delete an unreviewed submission upload and retire its dedicated access team.
   *
   * Requires owning-contributor membership or system-administrator access; middleware checks the upload and
   * submission teams.
   * Verifies that the upload belongs to the submission, locks the upload, requires the locked row's
   * decision to still be `pending` (so a concurrent approval cannot slip past the check), soft-deletes
   * the upload and soft-deletes its team. Deletion is expressed by the upload's
   * `record_end_date`; the decision is left as it was. The caller is responsible for running this
   * method in a transaction.
   *
   * @param {string} submissionUuid Submission UUID from the request path.
   * @param {string} submissionUploadId Submission upload UUID from the request path.
   * @returns {Promise<void>} Resolves after the upload and its dedicated team are retired.
   * @throws {HTTP409} If the upload has already been reviewed.
   * @throws {ApiConflictError} When a lock is not granted within `SUBMISSION_UPLOAD_LOCK_TIMEOUT`.
   * @memberof SubmissionUploadService
   */
  async deleteSubmissionUpload(submissionUuid: string, submissionUploadId: string): Promise<void> {
    await this.getSubmissionUploadBySubmissionUuid(submissionUuid, submissionUploadId);
    await this.submissionService.assertSubmissionContributorWriteAccess(submissionUuid);
    await this.submissionUploadRepository.setSubmissionUploadLockTimeout();
    const lockedUpload = await this.assertSubmissionUploadCanBeChanged(submissionUploadId);

    if (lockedUpload.decision !== 'pending') {
      throw new HTTP409(
        `Cannot delete a submission upload with decision "${lockedUpload.decision}". Only uploads with a pending decision may be deleted.`
      );
    }

    await this.submissionUploadRepository.deleteSubmissionUpload(submissionUploadId);
    await this.teamService.deleteTeam(lockedUpload.team_id);
  }
}

/**
 * Map an upload's decision and deletion state to the publish history wire value.
 *
 * @param {SubmissionUpload['decision']} decision Human review decision.
 * @param {string | null} recordEndDate Soft-delete timestamp of the upload, if any.
 * @returns {SubmissionUploadHistoryStatus} Wire status kept stable for external consumers.
 */
const toSubmissionUploadHistoryStatus = (
  decision: SubmissionUpload['decision'],
  recordEndDate: string | null
): SubmissionUploadHistoryStatus => {
  if (recordEndDate) {
    return 'deleted';
  }

  // An approval whose features are not yet published is still awaiting its outcome for external consumers.
  if (decision === 'pending' || decision === 'approving') {
    return 'submitted';
  }

  return decision;
};
