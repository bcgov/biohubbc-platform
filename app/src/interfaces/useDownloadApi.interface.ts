import { ExpressionTreeExpression } from 'interfaces/expression.interface';
import { DownloadExport } from 'interfaces/useDownloadExportApi.interface';
import { ApiPaginationResponseParams } from 'types/pagination';

/**
 * Lifecycle status of a download. Mirrors the backend `download.download_status`
 * enum and the GET /api/download/:downloadId `status` field.
 */
export type DownloadStatus = 'pending' | 'processing' | 'ready' | 'downloaded' | 'failed';

/**
 * A download record as returned by GET /api/download.
 */
export interface DownloadRecord {
  download_id: string;
  download_version_id: string;
  download_status: DownloadStatus;
  name: string;
  description: string | null;
  create_date: string;
  started_at: string | null;
  completed_at: string | null;
  downloaded_at: string | null;
  /**
   * CSV exports for this download. Pre-joined on the list response by the backend
   * (`json_agg(ORDER BY create_date DESC)`) so the card never needs a second round-trip.
   * Empty array when the download has no exports.
   */
  exports: DownloadExport[];
}

/**
 * A download detail record as returned by GET /api/download/:downloadId.
 *
 * The route renames `download_status` to `status` and joins the owning policy
 * to surface `name` (always present) and `description` (nullable) for the
 * download page header.
 */
export interface DownloadDetail {
  download_id: string;
  download_version_id: string;
  status: DownloadStatus;
  name: string;
  description: string | null;
  started_at: string | null;
  completed_at: string | null;
  downloaded_at: string | null;
}

export type DownloadVersionDecision = 'pending' | 'approved' | 'denied' | 'revoked';

/**
 * Body for PATCH /api/administrative/download/:downloadId/version/:downloadVersionId/decision.
 */
export interface UpdateDownloadVersionDecisionRequest {
  decision: DownloadVersionDecision;
}

/**
 * Response from the decision endpoint: the version and the decision it now holds.
 */
export interface DownloadVersionDecisionResponse {
  download_version_id: string;
  decision: DownloadVersionDecision;
}

export interface DownloadVersion {
  download_version_id: string;
  download_id: string;
  status: DownloadStatus;
  decision: DownloadVersionDecision;
  feature_count: number | null;
  started_at: string | null;
  completed_at: string | null;
  materialized_at: string | null;
  error_message: string | null;
  create_date: string;
}

/**
 * Response from GET /api/download.
 * Includes server-side pagination metadata alongside the data array.
 */
export interface DownloadListResponse {
  downloads: DownloadRecord[];
  pagination: ApiPaginationResponseParams;
}

export interface DownloadVersionListResponse {
  versions: DownloadVersion[];
  pagination: ApiPaginationResponseParams;
}

/**
 * One feature of a download version, as listed by
 * GET /api/download/:downloadId/version/:downloadVersionId/features.
 */
export interface DownloadVersionFeature {
  submission_feature_id: number;
  uuid: string;
  submission_id: number;
  feature_type_name: string;
}

/**
 * One page of a download version's features, in ascending `submission_feature_id`.
 */
export interface DownloadVersionFeatureListResponse {
  features: DownloadVersionFeature[];
  pagination: ApiPaginationResponseParams;
}

/**
 * Body for POST /api/download.
 *
 * `expression` is nullable. `null` means materialize the full visible graph.
 */
export interface CreateDownloadRequest {
  name: string;
  description?: string | null;
  expression: ExpressionTreeExpression | null;
}

/**
 * Response from POST /api/download. The worker job id and a presigned URL the caller can poll
 * once the export is ready.
 */
export interface CreateDownloadResponse {
  download_id: string;
  download_url: string;
}
