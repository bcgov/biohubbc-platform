import { DOWNLOAD_NAME_MAX_LENGTH, SIGNED_URL_EXPIRY_PARQUET_DOWNLOAD } from '../../constants/download';
import { IDBConnection } from '../../database/db';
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
  DownloadVersionFeature,
  DownloadVersionRecord,
  DownloadVersionStatusRecord
} from '../../models/download-version';
import { DownloadVersionExportListRow } from '../../models/download-version-export';
import { ExpressionTree } from '../../models/expression-tree';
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
import { DownloadPolicyService } from './download-policy-service';

const defaultLog = getLogger('services/download/download-service');

export interface CreateDownloadRequestPayload {
  name: string;
  description: string | null;
  expression: ExpressionTree | null;
  requestedBy: number | null;
}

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
    this.submissionService = new SubmissionService(connection);
  }

  /**
   * Create a new download request.
   *
   * The returned download row is in `pending` status; the worker picks it up
   * via pg-boss (enqueued by the route handler) and writes one Parquet file
   * per feature type to S3, inserting one `artifact` + one `download_artifact`
   * row per file with real byte_size + checksum at the moment the file lands.
   *
   * Stub "pending" artifact rows are intentionally NOT created here — creating
   * them at request time presented a false "this download has a file" signal
   * before any bytes were written, and forced a second UPDATE once the worker
   * filled in byte_size/checksum. The worker is now the single owner of
   * artifact writes.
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
    await this.rerunDownload(download_id);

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
   * @return {Promise<DownloadVersionRecord>} The newly created version.
   * @memberof DownloadService
   */
  async rerunDownload(downloadId: string): Promise<DownloadVersionRecord> {
    const version = await this.downloadVersionRepository.createDownloadVersion(downloadId);
    await DownloadService.dependencies.publishProcessDownloadJob(this.connection, {
      downloadVersionId: version.download_version_id
    });
    return version;
  }

  /**
   * Get a download record by ID.
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<DownloadDetailRecord | null>}
   * @memberof DownloadService
   */
  async findDownloadById(downloadId: string): Promise<DownloadDetailRecord | null> {
    return this.downloadRepository.findDownloadById(downloadId);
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
   * @param {number} systemUserId - The user ID.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination/sort options.
   * @return {Promise<{ downloads: DownloadListRecord[]; count: number }>}
   * @memberof DownloadService
   */
  async getDownloadsByTeamMembership(
    systemUserId: number,
    pagination?: ApiPaginationOptions
  ): Promise<{ downloads: DownloadListRecord[]; count: number }> {
    const { downloads: baseDownloads, count } = await this.downloadRepository.getDownloadsByTeamMembership(
      systemUserId,
      pagination
    );

    if (baseDownloads.length === 0) {
      return { downloads: [], count };
    }

    const downloadIds = baseDownloads.map((d) => d.download_id);
    const exportRows = await this.downloadVersionExportRepository.listDownloadVersionExportsByDownloadIds(downloadIds);

    const exportsByDownloadId = groupExportsByDownloadId(exportRows);

    const downloads: DownloadListRecord[] = baseDownloads.map((d) => ({
      ...d,
      exports: exportsByDownloadId.get(d.download_id) ?? []
    }));

    return { downloads, count };
  }

  /**
   * List versions belonging to a download.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination and sorting parameters.
   * @return {Promise<DownloadVersionStatusRecord[]>} The matching download versions.
   */
  async listDownloadVersions(
    downloadId: string,
    pagination?: ApiPaginationOptions
  ): Promise<DownloadVersionStatusRecord[]> {
    return this.downloadVersionRepository.listDownloadVersions(downloadId, pagination);
  }

  /**
   * Count versions for a download.
   *
   * The count method follows its paired list method's name: `listDownloadVersionsCount`.
   *
   * @param {string} downloadId - The parent download ID.
   * @return {Promise<number>} The number of matching download versions.
   */
  async listDownloadVersionsCount(downloadId: string): Promise<number> {
    return this.downloadVersionRepository.listDownloadVersionsCount(downloadId);
  }

  /**
   * Get one version belonging to a download.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<DownloadVersionStatusRecord>} The requested download version status record.
   * @throws {ApiNotFoundError} When the download version does not exist.
   * @throws {HTTP404} When the download version does not belong to the parent download.
   */
  async getDownloadVersion(downloadId: string, downloadVersionId: string): Promise<DownloadVersionStatusRecord> {
    const version = await this.downloadVersionRepository.getDownloadVersion(downloadVersionId);

    if (version.download_id !== downloadId) {
      throw new HTTP404('Download version not found');
    }

    return version;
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
   * @param {string} downloadId - The download ID.
   * @param {number | null} systemUserId - The authenticated user's ID, or null if unauthenticated.
   * @return {Promise<DownloadDetailRecord>} The download record (avoids a second fetch by the caller).
   * @memberof DownloadService
   */
  async getAuthorizedDownload(downloadId: string, systemUserId: number | null): Promise<DownloadDetailRecord> {
    const download = await this.downloadRepository.findDownloadById(downloadId);

    if (!download) {
      throw new HTTP404('Download not found');
    }

    // Anonymous downloads have no team associations — UUID is the credential
    const hasTeams = await this.downloadRepository.isDownloadClaimedByTeam(downloadId);
    if (!hasTeams) {
      return download;
    }

    // Team-based downloads require an authenticated user
    if (systemUserId === null) {
      throw new HTTP403('Access denied');
    }

    // Check team membership via download_team
    const authorized = await this.downloadRepository.isUserAuthorizedForDownload(downloadId, systemUserId);
    if (!authorized) {
      throw new HTTP403('Access denied');
    }

    return download;
  }

  /**
   * Check whether a request can access a download by UUID or linked-team membership.
   *
   * @param {string} downloadId - The download ID.
   * @param {number | null} systemUserId - The authenticated user's ID, or null.
   * @return {Promise<boolean>}
   */
  async isUserAuthorizedForDownload(downloadId: string, systemUserId: number | null): Promise<boolean> {
    const download = await this.downloadRepository.findDownloadById(downloadId);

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
   * @throws {HTTP404} If the download doesn't exist.
   * @throws {HTTP409} If the download already has team associations.
   * @memberof DownloadService
   */
  async claimDownload(downloadId: string, systemUserId: number): Promise<void> {
    const download = await this.downloadRepository.findDownloadById(downloadId);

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
