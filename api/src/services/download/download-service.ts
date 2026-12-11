import { DOWNLOAD_NAME_MAX_LENGTH, SIGNED_URL_EXPIRY_PARQUET_DOWNLOAD } from '../../constants/download';
import { IDBConnection } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { HTTP403, HTTP404, HTTP409 } from '../../errors/http-error';
import {
  CreateDownload,
  CreateDownloadForPolicyPayload,
  CreateSubmissionDownloadRequestPayload,
  DownloadDetailRecord,
  DownloadId,
  DownloadListRecord,
  DownloadParquetPart
} from '../../models/download';
import { DownloadStatusEnum } from '../../models/download-status';
import {
  DownloadVersionDecision,
  DownloadVersionDecisionResult,
  DownloadVersionDecisionTransition,
  DownloadVersionFeature,
  DownloadVersionRecord,
  DownloadVersionStatusRecord,
  TicketDownloadVersion
} from '../../models/download-version';
import { DownloadVersionExportListRow } from '../../models/download-version-export';
import { ExpressionTree } from '../../models/expression-tree';
import { PolicyStatus } from '../../models/policy';
import { publishProcessDownloadJob } from '../../queue/publisher';
import { DownloadRepository } from '../../repositories/download/download-repository';
import { DownloadVersionExportRepository } from '../../repositories/download/download-version-export-repository';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { parseFeatureTypeFromParquetKey } from '../../utils/export-utils';
import { getLogger } from '../../utils/logger';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { TeamService } from '../access-policy/team-service';
import { DBService } from '../db-service';
import { ExpressionTreeService } from '../expression-tree-service';
import { BucketType, ObjectStorageService } from '../object-storage/object-storage-service';
import { SubmissionService } from '../submission-service';
import { UserService } from '../user-service';
import { DownloadPolicyService } from './download-policy-service';

const defaultLog = getLogger('services/download/download-service');

export interface CreateDownloadRequestPayload {
  name: string;
  description: string | null;
  expression: ExpressionTree | null;
  requestedBy: number | null;
}

/**
 * The decisions each release decision may be reached from. A decision is not listed for itself: a
 * repeat of the stored decision is answered before this is read.
 */
const DOWNLOAD_VERSION_DECISION_REACHABLE_FROM: Record<DownloadVersionDecision, DownloadVersionDecision[]> = {
  pending: ['approved', 'denied', 'revoked'],
  approved: ['pending'],
  denied: ['pending'],
  revoked: ['approved']
};

/**
 * What withdrawing a download's versions does to each decision: a version the team could download
 * is revoked, and one still awaiting review is denied. Denied and revoked versions are not named,
 * so they keep their decisions.
 */
const DOWNLOAD_VERSION_WITHDRAWAL_TRANSITIONS: DownloadVersionDecisionTransition[] = [
  { from_decision: 'approved', to_decision: 'revoked' },
  { from_decision: 'pending', to_decision: 'denied' }
];

/**
 * Result of creating a download request.
 */
export interface CreateDownloadRequestResult {
  download_id: string;
}

/**
 * Request-time service for downloads.
 *
 * Owns all operations called by path handlers during HTTP requests:
 * CRUD, request creation, access control, and team linking. Composes
 * TeamService + repositories.
 *
 * Background processing (Parquet generation, S3 upload) lives in
 * DownloadPipelineService.
 *
 * @export
 * @class DownloadService
 * @extends {DBService}
 */
export class DownloadService extends DBService {
  downloadRepository: DownloadRepository;
  downloadVersionExportRepository: DownloadVersionExportRepository;
  downloadVersionRepository: DownloadVersionRepository;
  teamService: TeamService;
  expressionTreeService: ExpressionTreeService;
  downloadPolicyService: DownloadPolicyService;
  userService: UserService;
  submissionService: SubmissionService;

  /**
   * Mutable dependency bag used by tests to avoid stubbing module namespace exports under ESM.
   *
   * Wrapped in a thunk because `queue/publisher` imports `DownloadService` back, so a direct
   * function reference here would be in TDZ when the module cycle resolves through publisher
   * first. Resolving at call time sidesteps the cycle.
   */
  static readonly dependencies = {
    publishProcessDownloadJob: (
      ...args: Parameters<typeof publishProcessDownloadJob>
    ): ReturnType<typeof publishProcessDownloadJob> => publishProcessDownloadJob(...args)
  };

  constructor(connection: IDBConnection) {
    super(connection);
    this.downloadRepository = new DownloadRepository(connection);
    this.downloadVersionExportRepository = new DownloadVersionExportRepository(connection);
    this.downloadVersionRepository = new DownloadVersionRepository(connection);
    this.teamService = new TeamService(connection);
    this.expressionTreeService = new ExpressionTreeService(connection);
    this.downloadPolicyService = new DownloadPolicyService(connection);
    this.userService = new UserService(connection);
    this.submissionService = new SubmissionService(connection);
  }

  /**
   * Create a download record. No version is created and nothing is queued.
   *
   * A self-serve download gets its first version from the caller straight after
   * (`createDownloadRequest` calls `rerunDownload`), which is what queues the build. A data
   * request's draft download has no version until its request is approved, and until then it is
   * absent from the download reads, which inner-join a download's newest version.
   *
   * No artifact row is created here: the worker is the single owner of artifact writes, and writes
   * each one, with its real byte size and checksum, when the file lands.
   *
   * @param {CreateDownload} payload - The download record to create.
   * @return {Promise<DownloadId>} The created record ID.
   * @memberof DownloadService
   */
  async createDownload(payload: CreateDownload): Promise<DownloadId> {
    return this.downloadRepository.createDownload(payload);
  }

  /**
   * Create a download request end-to-end for an authenticated or anonymous user.
   *
   * Persists the optional expression tree, creates the owning download policy, creates the
   * download record, wires up access for the requester, and queues the worker job. The caller
   * (route handler) wraps this in a single transaction so a mid-flow failure leaves no orphan
   * rows.
   *
   * `requestedBy` is the security identity the export is built with: it is persisted to
   * `download.requested_by` (which drives the parquet security filter) and, for authenticated
   * requests, used to seed the single-member team. requested_by and the single-member team are
   * seeded from the same identity at creation: the person the content is filtered for is exactly
   * the person granted access. They diverge only later, via claim.
   *
   * An anonymous caller's only handle is the download UUID itself; the download page lets
   * them watch status, and any later export is a separate user-initiated action.
   *
   * Authorization is enforced at export time, not create time — the worker re-evaluates
   * visibility against `requested_by`, so a user cannot export data they no longer have access
   * to by queuing a download earlier.
   *
   * @param {CreateDownloadRequestPayload} payload - Request payload.
   * @return {Promise<CreateDownloadRequestResult>} The created download identifier.
   * @memberof DownloadService
   */
  async createDownloadRequest(payload: CreateDownloadRequestPayload): Promise<CreateDownloadRequestResult> {
    let expressionId: string | null = null;
    if (payload.expression !== null) {
      const expression = await this.expressionTreeService.writeExpressionTree(payload.expression);
      expressionId = expression.expression_id;
    }

    const { policy_id } = await this.downloadPolicyService.createDownloadPolicy({
      name: payload.name,
      description: payload.description,
      expressionId
    });

    return this.createDownloadForPolicy({ policyId: policy_id, requestedBy: payload.requestedBy });
  }

  /**
   * Create a download of every feature in one submission, for an authenticated or anonymous user.
   *
   * The download is named after the submission and its policy covers the whole submission (`urn:<submissionId>:*:*`)
   * with no expression, so it holds the same features as an unfiltered search limited to the submission. Like any
   * download, the export is filtered by what `requestedBy` can see when it is built.
   *
   * @param {CreateSubmissionDownloadRequestPayload} payload - The submission and the requesting user.
   * @return {Promise<CreateDownloadRequestResult>} The created download identifier.
   * @memberof DownloadService
   */
  async createSubmissionDownloadRequest(
    payload: CreateSubmissionDownloadRequestPayload
  ): Promise<CreateDownloadRequestResult> {
    const submission = await this.submissionService.getSubmissionRecordBySubmissionId(payload.submissionId);
    // Submission names allow 200 characters; download (policy) names allow 100.
    const name = submission.name.slice(0, DOWNLOAD_NAME_MAX_LENGTH);

    const { policy_id } = await this.downloadPolicyService.createSubmissionDownloadPolicy({
      name,
      submissionId: payload.submissionId
    });

    return this.createDownloadForPolicy({ policyId: policy_id, requestedBy: payload.requestedBy });
  }

  /**
   * Create a download of a policy's features, give the requester access, and queue its first version.
   *
   * Shared by every way of requesting a download once its policy exists. The caller (route handler) wraps this in a
   * single transaction so a mid-flow failure leaves no orphan rows.
   *
   * @param {CreateDownloadForPolicyPayload} payload - The download's policy and the requesting user.
   * @return {Promise<CreateDownloadRequestResult>} The created download identifier.
   * @memberof DownloadService
   */
  async createDownloadForPolicy(payload: CreateDownloadForPolicyPayload): Promise<CreateDownloadRequestResult> {
    const { download_id } = await this.createDownload({
      policyId: payload.policyId,
      format: 'parquet',
      requestedBy: payload.requestedBy
    });

    if (payload.requestedBy !== null) {
      await this.linkDownloadToNewTeam(
        download_id,
        payload.requestedBy,
        `Team for download ${download_id}`,
        'Team automatically created for download'
      );
    }
    // Anonymous: no team link — UUID is the credential.

    // A download materializes exactly one version at request time. rerunDownload creates that
    // first version and enqueues the worker job keyed on it — the version is the temporal axis the
    // parquet/export pipeline links artifacts to. The write + enqueue ride the route's transaction
    // so a mid-flow failure rolls back the download and its version together.
    // Self-serve: no ticket, and approved, since it holds only what the requester can already see.
    await this.rerunDownload(download_id, null, 'approved');

    return { download_id };
  }

  /**
   * Create and enqueue a new version of an existing download.
   *
   * Both the manual create path and the scheduler call this; materialization logic is never
   * re-implemented — a rerun is just a new version plus the same enqueue. The write + enqueue ride
   * the caller's transaction, so the worker only sees the job after commit.
   *
   * @param {string} downloadId - The download ID to materialize a new version for.
   * @param {(string | null)} ticketId - The ticket the new version is reviewed on, or null.
   * @param {DownloadVersionDecision} decision - The new version's review decision.
   * @return {Promise<DownloadVersionRecord>} The newly created version.
   * @memberof DownloadService
   */
  async rerunDownload(
    downloadId: string,
    ticketId: string | null,
    decision: DownloadVersionDecision
  ): Promise<DownloadVersionRecord> {
    const version = await this.downloadVersionRepository.createDownloadVersion(downloadId, ticketId, decision);
    await DownloadService.dependencies.publishProcessDownloadJob(this.connection, {
      downloadVersionId: version.download_version_id
    });
    return version;
  }

  /**
   * Get a download record by ID.
   *
   * For anyone but a system admin the download's version is its newest approved one, and a
   * download with no approved version is not found.
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<DownloadDetailRecord | null>}
   * @memberof DownloadService
   */
  async findDownloadById(downloadId: string): Promise<DownloadDetailRecord | null> {
    const approvedOnly = !(await this.userService.isSystemAdministrator());

    return this.downloadRepository.findDownloadById(downloadId, approvedOnly);
  }

  /**
   * Get paginated download records with each download's exports attached.
   *
   * The page of downloads and the export rows for every download on that page
   * are loaded with two sequential queries (the second depends on the id set
   * from the first); exports are grouped by `download_id` in JS and spread
   * onto each download. Empty-page short-circuit skips the export query.
   *
   * Shape mirrors `TicketService.getTicket` — composed at the service layer
   * rather than via SQL aggregation so repositories stay single-SQL CRUD.
   * Pre-joining the exports lets the frontend render from props without a
   * per-row fetch or cache map.
   *
   * For anyone but a system admin, each download is listed at its newest approved version with
   * the exports of its approved versions, and a download with no approved version is not listed.
   *
   * @param {number} systemUserId - The user ID.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination/sort options.
   * @return {Promise<{ downloads: DownloadListRecord[]; count: number }>}
   * @memberof DownloadService
   */
  async getDownloadsByTeamMembership(
    systemUserId: number,
    pagination?: ApiPaginationOptions
  ): Promise<{ downloads: DownloadListRecord[]; count: number }> {
    const approvedOnly = !(await this.userService.isSystemAdministrator());

    const { downloads: baseDownloads, count } = await this.downloadRepository.getDownloadsByTeamMembership(
      systemUserId,
      approvedOnly,
      pagination
    );

    if (baseDownloads.length === 0) {
      return { downloads: [], count };
    }

    const downloadIds = baseDownloads.map((d) => d.download_id);
    const exportRows = await this.downloadVersionExportRepository.listDownloadVersionExportsByDownloadIds(
      downloadIds,
      approvedOnly
    );

    const exportsByDownloadId = groupExportsByDownloadId(exportRows);

    const downloads: DownloadListRecord[] = baseDownloads.map((d) => ({
      ...d,
      exports: exportsByDownloadId.get(d.download_id) ?? []
    }));

    return { downloads, count };
  }

  /**
   * List one page of a download's versions and count all of them: every version for a system
   * admin, the approved ones for anyone else. The caller is looked up once for the page and the
   * count.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination and sorting parameters.
   * @return {Promise<{ versions: DownloadVersionStatusRecord[]; count: number }>} The page and the total.
   */
  async listDownloadVersions(
    downloadId: string,
    pagination?: ApiPaginationOptions
  ): Promise<{ versions: DownloadVersionStatusRecord[]; count: number }> {
    const approvedOnly = !(await this.userService.isSystemAdministrator());

    const [versions, count] = await Promise.all([
      this.downloadVersionRepository.listDownloadVersions(downloadId, approvedOnly, pagination),
      this.downloadVersionRepository.listDownloadVersionsCount(downloadId, approvedOnly)
    ]);

    return { versions, count };
  }

  /**
   * Find a download with its newest version, whatever that version's decision.
   *
   * The scheduler reads it for the download's name and to skip a download that has no version yet.
   * It applies no visibility rule, so it is not a read for a user's request.
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<DownloadDetailRecord | null>} The download with its newest version, or null
   *   when the download does not exist or has no version.
   * @memberof DownloadService
   */
  async findDownloadWithNewestVersion(downloadId: string): Promise<DownloadDetailRecord | null> {
    return this.downloadRepository.findDownloadById(downloadId, false);
  }

  /**
   * Find the status of the data request that owns a download.
   *
   * The scheduler reads it to skip a denied request's download. Null when no active data request
   * owns the download (self-serve, or its request is deleted).
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<PolicyStatus | null>} The owning data request's status, or null when the
   *   download has no active data request.
   * @memberof DownloadService
   */
  async findDataRequestStatusByDownloadId(downloadId: string): Promise<PolicyStatus | null> {
    return this.downloadRepository.findDataRequestStatusByDownloadId(downloadId);
  }

  /**
   * Find the download versions linked to a ticket (its data releases), oldest first, each with
   * its stored per-type feature counts.
   *
   * This read applies no visibility rule: the caller decides who receives releases
   * (`TicketService.getTicket` returns them to system admins only).
   *
   * @param {string} ticketId - Ticket UUID.
   * @return {Promise<TicketDownloadVersion[]>} The ticket's versions; empty when it has none.
   * @memberof DownloadService
   */
  async findDownloadVersionsByTicketId(ticketId: string): Promise<TicketDownloadVersion[]> {
    return this.downloadVersionRepository.findDownloadVersionsByTicketId(ticketId);
  }

  /**
   * Get one version belonging to a download.
   *
   * A version that is not approved (pending, denied or revoked) is returned to a system admin only; for
   * anyone else it is not found. The features, feature types and export reads go through this
   * method and inherit the rule.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<DownloadVersionStatusRecord>} The requested download version status record.
   * @throws {ApiNotFoundError} When the download version does not exist.
   * @throws {HTTP404} When the download version does not belong to the parent download, or is not
   *   approved and the caller is not a system admin.
   */
  async getDownloadVersion(downloadId: string, downloadVersionId: string): Promise<DownloadVersionStatusRecord> {
    const version = await this.downloadVersionRepository.getDownloadVersion(downloadVersionId);

    if (version.download_id !== downloadId) {
      throw new HTTP404('Download version not found');
    }

    if (version.decision !== 'approved' && !(await this.userService.isSystemAdministrator())) {
      throw new HTTP404('Download version not found');
    }

    return version;
  }

  /**
   * Validate a release decision move against an allowed current-decision set.
   *
   * Pure business-rule assertion; no I/O.
   *
   * @param {string} downloadVersionId - The download version ID (for error context).
   * @param {DownloadVersionDecision} currentDecision - The version's stored decision.
   * @param {DownloadVersionDecision} nextDecision - The decision being moved to.
   * @param {DownloadVersionDecision[]} allowedCurrentDecisions - Decisions from which `nextDecision` is reachable.
   * @return {void}
   * @throws {ApiConflictError} if `currentDecision` is not in `allowedCurrentDecisions`.
   * @memberof DownloadService
   */
  private assertDownloadVersionDecisionTransition(
    downloadVersionId: string,
    currentDecision: DownloadVersionDecision,
    nextDecision: DownloadVersionDecision,
    allowedCurrentDecisions: DownloadVersionDecision[]
  ): void {
    if (!allowedCurrentDecisions.includes(currentDecision)) {
      throw new ApiConflictError(
        `This release is ${currentDecision}. It cannot be set to ${nextDecision}. Reload the page to see its current decision.`,
        [
          'DownloadService->updateDownloadVersionDecision',
          { downloadVersionId, currentDecision, nextDecision, allowedCurrentDecisions }
        ]
      );
    }
  }

  /**
   * Record a system admin's review decision on a version of a download.
   *
   * The version row is locked first, so two concurrent decisions are applied one after the other.
   * A repeat of the stored decision returns it without writing the row. A decision governs only
   * who the version is returned to: it starts no build and writes no other column, and it applies
   * to any version, with or without a ticket.
   *
   * Only these moves are accepted: `approved` or `denied` from `pending`; `revoked` from `approved`;
   * and `pending` from `approved`, `denied` or `revoked`. Any other move is refused, so an approved
   * version is never turned straight to denied and a denied or revoked one is approved only after
   * a reset to pending.
   *
   * No decision is accepted for a version of a deleted data request's download, a repeat of the
   * stored one included: deleting the request withdrew its releases for good.
   *
   * A version is approved only while its data request is approved: on a requested, reviewed or
   * denied request the approval is refused, and the request is approved first. A download with no
   * active data request (self-serve) has no such check. The other decisions are accepted whatever
   * the request's status. The status is read without a lock on the request, so a request that
   * leaves `approved` after the read does not undo the approval; a denial does, because it waits
   * for this version's row lock and then revokes it.
   *
   * A version is approved only once its build is `ready` (or `downloaded`), so the decision is made
   * on a stored feature set whose counts the admin can see. Until then its contents are not fixed:
   * a release is built from its policy as it reads when the job runs. The other decisions are
   * accepted at any build status.
   *
   * Does not enforce authorization — the route admits system administrators only.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {string} downloadVersionId - The download version ID.
   * @param {DownloadVersionDecision} decision - The requested decision; `pending` clears a prior one.
   * @return {Promise<DownloadVersionDecisionResult>} The version id and its stored decision.
   * @throws {ApiNotFoundError} When the download version does not exist.
   * @throws {HTTP404} When the download version does not belong to the parent download.
   * @throws {ApiConflictError} When the download belongs to a deleted data request, when the decision is not
   *   reachable from the stored one, or when the decision is `approved` and the download's data request is
   *   not approved or the version's build is not ready.
   * @memberof DownloadService
   */
  async updateDownloadVersionDecision(
    downloadId: string,
    downloadVersionId: string,
    decision: DownloadVersionDecision
  ): Promise<DownloadVersionDecisionResult> {
    const version = await this.downloadVersionRepository.getDownloadVersionWithLock(downloadVersionId);

    if (version.download_id !== downloadId) {
      throw new HTTP404('Download version not found');
    }

    // Read after the version lock: a decision that waited behind a request's delete sees the deleted request.
    if (await this.downloadRepository.isDownloadOfDeletedDataRequest(downloadId)) {
      throw new ApiConflictError('This release belongs to a deleted data request. Its decision cannot be changed.', [
        'DownloadService->updateDownloadVersionDecision',
        { downloadId, downloadVersionId }
      ]);
    }

    if (version.decision === decision) {
      return { download_version_id: version.download_version_id, decision: version.decision };
    }

    this.assertDownloadVersionDecisionTransition(
      downloadVersionId,
      version.decision,
      decision,
      DOWNLOAD_VERSION_DECISION_REACHABLE_FROM[decision]
    );

    // Read after the version lock: an approval of a pending version that waited behind a request's denial
    // finds the version denied and is refused above; this read refuses one whose request is not approved.
    if (decision === 'approved') {
      const dataRequestStatus = await this.downloadRepository.findDataRequestStatusByDownloadId(downloadId);

      if (dataRequestStatus !== null && dataRequestStatus !== 'approved') {
        throw new ApiConflictError(
          `This release's data request is ${dataRequestStatus}. Approve the data request before approving its release.`,
          ['DownloadService->updateDownloadVersionDecision', { downloadId, downloadVersionId, dataRequestStatus }]
        );
      }
    }

    if (decision === 'approved' && version.status !== 'ready' && version.status !== 'downloaded') {
      throw new ApiConflictError('This release is not built yet. Approve it once its build is ready.', [
        'DownloadService->updateDownloadVersionDecision',
        { downloadId, downloadVersionId, status: version.status }
      ]);
    }

    return this.downloadVersionRepository.updateDownloadVersionDecision(downloadVersionId, decision);
  }

  /**
   * Withdraw every active version of a download: an approved version becomes revoked and a pending
   * one denied, so nothing of it is returned to anyone but a system admin. Denied and revoked
   * versions keep their decisions and are not written. The repository locks every active version,
   * those included, so the write waits on any decision in flight on any version and acts on the
   * decision that committed.
   *
   * Does not enforce authorization.
   *
   * @param {string} downloadId - The parent download ID.
   * @return {Promise<void>}
   * @memberof DownloadService
   */
  async withdrawDownloadVersions(downloadId: string): Promise<void> {
    return this.downloadVersionRepository.updateDownloadVersionDecisions(
      downloadId,
      DOWNLOAD_VERSION_WITHDRAWAL_TRANSITIONS
    );
  }

  /**
   * List one page of the features of a download version, cut from the feature set stored when it
   * was built. The count is the version's `feature_count`, so the set is read once per page. The list is fixed at build time and does not move when features are later superseded
   * or secured.
   *
   * Does not enforce authorization — the route's `Download` authorization does. The order is always
   * ascending `submission_feature_id`; `sort` and `order` in `pagination` are ignored.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {string} downloadVersionId - The download version ID.
   * @param {ApiPaginationOptions} pagination - The page and page size.
   * @return {Promise<{ features: DownloadVersionFeature[]; count: number }>} The page and the set's size.
   * @throws {ApiNotFoundError} When the download version does not exist.
   * @throws {HTTP404} When the download version does not belong to the parent download.
   * @throws {HTTP409} When the download version is not ready, or was built before feature sets were stored.
   * @memberof DownloadService
   */
  async listDownloadVersionFeatures(
    downloadId: string,
    downloadVersionId: string,
    pagination: ApiPaginationOptions
  ): Promise<{ features: DownloadVersionFeature[]; count: number }> {
    const version = await this.getDownloadVersion(downloadId, downloadVersionId);

    if (version.status !== DownloadStatusEnum.READY) {
      throw new HTTP409('Download version is not ready — cannot list features');
    }

    if (!(await this.downloadVersionRepository.hasDownloadVersionFeatureSet(downloadVersionId))) {
      throw new HTTP409('Download version was built before its feature list was recorded — cannot list features');
    }

    const features = await this.downloadVersionRepository.listDownloadVersionFeatures(downloadVersionId, pagination);

    // The build sets feature_count from the stored set when it marks the version ready.
    return { features, count: version.feature_count ?? 0 };
  }

  /**
   * Link a download to a team via the download_team join table.
   *
   * @param {string} downloadId - The download ID.
   * @param {string} teamId - The team ID.
   * @return {Promise<void>}
   * @memberof DownloadService
   */
  async createDownloadTeam(downloadId: string, teamId: string): Promise<void> {
    return this.downloadRepository.createDownloadTeam(downloadId, teamId);
  }

  /**
   * Mark a download as downloaded after the client has retrieved the export.
   *
   * Sets `downloaded_at` timestamp and status to `downloaded` (AC #3).
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<void>}
   * @memberof DownloadService
   */
  async markDownloadAsDownloaded(downloadId: string): Promise<void> {
    await this.downloadRepository.markDownloadAsDownloaded(downloadId);
  }

  /**
   * Authorize a user's access to a specific download.
   *
   * Single authorization path through download_team → team → team_member:
   *
   * 1. **Anonymous** (no download_team rows):
   *    Public access — the download UUID itself is the credential. Anyone with the link
   *    can access it. This supports unauthenticated "download now" flows where users
   *    don't have an account yet. The user can later claim the download via PUT.
   *
   * 2. **Team-based** (download_team rows exist):
   *    Any authenticated member of a team linked via download_team can access the download.
   *    Teams are created at download time for authenticated users, or when an anonymous
   *    download is claimed.
   *
   * Throws HTTP403 if the user is not a member of any linked team.
   *
   * A system admin is returned the download without the team check, at its newest version of any
   * decision. For anyone else the team check comes first and does not depend on the download's
   * versions (a non-member gets HTTP403 whatever they are); the download is then read at its
   * newest approved version, and one with no approved version is not found (HTTP404).
   *
   * @param {string} downloadId - The download ID.
   * @param {number | null} systemUserId - The authenticated user's ID, or null if unauthenticated.
   * @param {boolean} [isSystemAdministrator] - Whether the caller is a system admin, when the caller
   *   of this method has already looked it up; looked up here when omitted.
   * @return {Promise<DownloadDetailRecord>} The download record (avoids a second fetch by the caller).
   * @memberof DownloadService
   */
  async getAuthorizedDownload(
    downloadId: string,
    systemUserId: number | null,
    isSystemAdministrator?: boolean
  ): Promise<DownloadDetailRecord> {
    isSystemAdministrator ??= await this.userService.isSystemAdministrator();

    // Anonymous downloads have no team associations — UUID is the credential
    if (!isSystemAdministrator && (await this.downloadRepository.isDownloadClaimedByTeam(downloadId))) {
      // Team-based downloads require an authenticated user
      if (systemUserId === null) {
        throw new HTTP403('Access denied');
      }

      // Check team membership via download_team
      const authorized = await this.downloadRepository.isUserAuthorizedForDownload(downloadId, systemUserId);
      if (!authorized) {
        throw new HTTP403('Access denied');
      }
    }

    const download = await this.downloadRepository.findDownloadById(downloadId, !isSystemAdministrator);

    if (!download) {
      throw new HTTP404('Download not found');
    }

    return download;
  }

  /**
   * Check whether a request can access a download by UUID or linked-team membership.
   *
   * This is the route authorization check, so it does not depend on who is asking or on the
   * decisions of the download's versions: a download whose versions are all pending is still
   * found. The handler's own read then applies the approved-only rule.
   *
   * @param {string} downloadId - The download ID.
   * @param {number | null} systemUserId - The authenticated user's ID, or null.
   * @return {Promise<boolean>}
   */
  async isUserAuthorizedForDownload(downloadId: string, systemUserId: number | null): Promise<boolean> {
    const download = await this.downloadRepository.findDownloadById(downloadId, false);

    if (!download) {
      defaultLog.warn({
        label: 'isUserAuthorizedForDownload',
        message: 'Download authorization denied because the download was not found',
        downloadId
      });

      return false;
    }

    const hasTeams = await this.downloadRepository.isDownloadClaimedByTeam(downloadId);

    if (!hasTeams) {
      return true;
    }

    if (systemUserId === null) {
      defaultLog.warn({
        label: 'isUserAuthorizedForDownload',
        message: 'Download authorization denied because authentication is required',
        downloadId
      });

      return false;
    }

    const authorized = await this.downloadRepository.isUserAuthorizedForDownload(downloadId, systemUserId);

    if (!authorized) {
      defaultLog.warn({
        label: 'isUserAuthorizedForDownload',
        message: 'Download authorization denied because the user is not a member of a linked team',
        downloadId,
        systemUserId
      });
    }

    return authorized;
  }

  /**
   * Link a download to a new team containing the given user.
   *
   * Creates a single-member team and inserts a download_team row so
   * all subsequent access flows through download_team → team → team_member.
   *
   * @param {string} downloadId - The download ID.
   * @param {number} systemUserId - The user to add as team member.
   * @param {string} name - Display name for the team record.
   * @param {string} description - Descriptive text for the team record.
   * @return {Promise<void>}
   * @memberof DownloadService
   */
  async linkDownloadToNewTeam(
    downloadId: string,
    systemUserId: number,
    name: string,
    description: string
  ): Promise<void> {
    const team = await this.teamService.createTeam({
      name,
      description,
      system_user_ids: [systemUserId]
    });
    await this.downloadRepository.createDownloadTeam(downloadId, team.team_id);
  }

  /**
   * Build the presigned-URL list for a Parquet download.
   *
   * Returns one entry per Parquet artifact — typically one per feature type
   * (e.g. Animal, Observation). The `feature_type` is parsed from the S3 key
   * shape `downloads/{downloadId}/versions/{downloadVersionId}/{featureTypeName}/data.parquet`.
   * Artifacts that do not match this shape (e.g. export zips) are filtered out.
   *
   * URLs expire after 30 minutes and should not be cached.
   *
   * Does not enforce authorization — callers must first call `getAuthorizedDownload`
   * to confirm access before calling this method.
   *
   * @param {string} downloadId - The download ID.
   * @param {string} downloadVersionId - The version whose Parquet artifacts to sign.
   * @return {Promise<DownloadParquetPart[]>}
   * @memberof DownloadService
   */
  async listDownloadParquetUrls(downloadId: string, downloadVersionId: string): Promise<DownloadParquetPart[]> {
    const artifacts = await this.downloadVersionRepository.listDownloadVersionArtifacts(downloadVersionId);
    const objectStorageService = new ObjectStorageService();

    const parts: DownloadParquetPart[] = [];

    for (const artifact of artifacts) {
      const featureType = parseFeatureTypeFromParquetKey(artifact.object_key, downloadId, downloadVersionId);
      if (featureType === null) {
        continue;
      }

      const expiresAt = new Date(Date.now() + SIGNED_URL_EXPIRY_PARQUET_DOWNLOAD * 1000).toISOString();
      const url = await objectStorageService.getSignedUrl(
        BucketType.MAIN,
        artifact.object_key,
        SIGNED_URL_EXPIRY_PARQUET_DOWNLOAD
      );

      parts.push({ feature_type: featureType, url, expires_at: expiresAt });
    }

    return parts;
  }

  /**
   * Claim an anonymous download for an authenticated user.
   *
   * Converts a UUID-only credential into team-based access by creating a team
   * and linking it via download_team. Fails if the download already has team
   * associations (already claimed) or doesn't exist.
   *
   * @param {string} downloadId - The download ID.
   * @param {number} systemUserId - The claiming user's ID.
   * @return {Promise<void>}
   * @throws {HTTP404} If the download doesn't exist, or has no approved version and the caller is
   *   not a system admin.
   * @throws {HTTP409} If the download already has team associations.
   * @memberof DownloadService
   */
  async claimDownload(downloadId: string, systemUserId: number): Promise<void> {
    const approvedOnly = !(await this.userService.isSystemAdministrator());

    const download = await this.downloadRepository.findDownloadById(downloadId, approvedOnly);

    if (!download) {
      throw new HTTP404('Download not found');
    }

    const hasTeams = await this.downloadRepository.isDownloadClaimedByTeam(downloadId);
    if (hasTeams) {
      throw new HTTP409('Download already claimed');
    }

    await this.linkDownloadToNewTeam(
      downloadId,
      systemUserId,
      `Team for download ${downloadId}`,
      'Team created when claiming anonymous download'
    );
  }
}

/**
 * Group a flat list of export rows by `download_id`.
 *
 * Preserves per-download-id order — the repository returns rows sorted by
 * `download_id` then `create_date DESC`, so the first occurrence of each id
 * seeds that id's bucket and subsequent rows append in the repo's order.
 */
export const groupExportsByDownloadId = (
  rows: DownloadVersionExportListRow[]
): Map<string, DownloadVersionExportListRow[]> => {
  const grouped = new Map<string, DownloadVersionExportListRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.download_id);
    if (list) {
      list.push(row);
    } else {
      grouped.set(row.download_id, [row]);
    }
  }
  return grouped;
};
