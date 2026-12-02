import { ApiPaginationRequestOptions, ApiPaginationResponseParams } from 'types/pagination';
import { DataRequestResponse } from './useDataRequestApi.interface';
import { DownloadStatus, DownloadVersionDecision } from './useDownloadApi.interface';
import { ITagSummary } from './useTagsApi.interface';

export type TicketStatus = 'open' | 'closed';
export type TicketPriority = 'low' | 'medium' | 'high' | 'critical';
export type TicketSystemUserStatus = 'requested' | 'started' | 'blocked' | 'resolved';
export type SubmissionUploadJobStatus =
  | 'uploaded'
  | 'ingesting'
  | 'ingested'
  | 'reconciled'
  | 'promoted'
  | 'indexing'
  | 'indexed'
  | 'invalid'
  | 'failed';
export type SubmissionValidationStatus = 'pending' | 'started' | 'completed' | 'invalid' | 'failed';
/** `approving` is an approval whose features are still being published by a background job. */
export type SubmissionUploadDecision = 'pending' | 'approving' | 'approved' | 'denied';
/** Decision an administrator can request; `approving` is only ever set by the server. */
export type RequestedSubmissionUploadDecision = 'pending' | 'approved' | 'denied';
export type SubmissionUploadReviewScope = 'validation' | 'security';
export type SubmissionUploadReviewTaskStatus =
  | 'pending'
  | 'requested'
  | 'in_progress'
  | 'completed'
  | 'blocked'
  | 'skipped'
  | 'cancelled';

export interface ITicket {
  ticket_id: string;
  ticket_slug: string;
  subject: string;
  description: string | null;
  team_id: string;
  create_date: string;
  priority: TicketPriority;
  status: TicketStatus;
}

/** An administrative ticket list or board row: the ticket and its current tags. */
export interface ITicketWithTags extends ITicket {
  tags: ITagSummary[];
}

export interface ITicketStatusLog {
  ticket_status_id: string;
  ticket_id: string;
  user_identifier: string;
  create_date: string;
  status: TicketStatus;
}

export interface ITicketCommentLog {
  ticket_comment_id: string;
  ticket_id: string;
  user_identifier: string;
  create_date: string;
  comment: string;
  artifacts: ITicketArtifact[];
}

export interface ITicketArtifact {
  ticket_artifact_id: string;
  ticket_id: string;
  artifact_id: string;
  record_end_date: string | null;
  create_date: string;
  object_key: string;
}

export type TicketRelationshipType =
  | 'blocks'
  | 'blocked_by'
  | 'duplicates'
  | 'duplicate_of'
  | 'relates_to'
  | 'resolves'
  | 'resolved_by';

export interface ITicketReference {
  ticket_reference_id: string;
  source_ticket_id: string;
  source_ticket_slug: string;
  source_ticket_subject: string;
  target_ticket_id: string;
  target_ticket_slug: string;
  target_ticket_subject: string;
  relationship: TicketRelationshipType;
  user_identifier: string;
  create_date: string;
}

export interface ITicketSystemUser {
  ticket_system_user_id: string;
  ticket_id: string;
  system_user_id: number;
  status: TicketSystemUserStatus;
  system_user: {
    system_user_id: number;
    display_name: string | null;
    user_identifier: string;
    email: string | null;
  };
}

export interface TicketSubmissionUploadReviewResponse {
  submission_upload_review_id: string;
  submission_upload_id: string;
  name: string;
  description: string | null;
  scope: SubmissionUploadReviewScope;
  status: SubmissionUploadReviewTaskStatus;
  requested_by: number | null;
}

export type TicketSubmissionUploadReviews = Record<SubmissionUploadReviewScope, TicketSubmissionUploadReviewResponse[]>;

export interface TicketSubmissionUploadResponse {
  submission_upload_id: string;
  submission_id: number;
  upload_id: string;
  create_date: string;
  submission_name: string | null;
  submission_description: string | null;
  submission_comment: string | null;
  submitted_by_identifier: string | null;
  upload_status: SubmissionUploadJobStatus;
  decision: SubmissionUploadDecision;
  validation: {
    submission_validation_id: number;
    job_id: string;
    status: SubmissionValidationStatus;
    metadata: Record<string, unknown> | null;
    started_at: string | null;
    ended_at: string | null;
    create_date: string;
  } | null;
  reviews: TicketSubmissionUploadReviews;
}

/**
 * A download version linked to a ticket (a data release). Returned to system administrators and members of the
 * ticket's team; only a system administrator can decide one.
 */
export interface TicketDownloadVersion {
  download_version_id: string;
  download_id: string;
  /** The name of the download's policy. */
  name: string;
  /** The version's build status. */
  status: DownloadStatus;
  decision: DownloadVersionDecision;
  create_date: string;
  /** The feature count of each feature type file the build has written; empty until it writes one. */
  feature_type_counts: { feature_type_name: string; feature_count: number }[];
}

export interface ITicketExtended extends ITicket {
  statuses: ITicketStatusLog[];
  comments: ITicketCommentLog[];
  references: ITicketReference[];
  data_requests: DataRequestResponse[];
  submission_uploads: TicketSubmissionUploadResponse[];
  download_versions: TicketDownloadVersion[];
  ticket_system_users: ITicketSystemUser[];
}

export interface ICreateTicketRequest {
  subject: string;
  description: string | null;
  priority: TicketPriority;
  systemUserIds?: number[];
}

export interface IUpdateTicketRequest {
  subject?: string;
  description?: string | null;
  priority?: TicketPriority;
  status?: TicketStatus;
}

export interface ICreateTicketCommentRequest {
  comment: string;
}

export interface IUpdateTicketCommentRequest {
  comment: string;
}

export interface ICreateTicketUploadRequest {
  file_name: string;
  byte_size: number;
  content_type?: string;
}

export interface ICreateTicketUploadResponse {
  upload_id: string;
  presigned_upload_url: string;
}

export interface ICompleteTicketUploadRequest {
  status: 'uploaded';
}

export interface ITicketArtifactDownloadResponse {
  signed_url: string;
}

export interface IUpdateSubmissionUploadDecisionRequest {
  decision: RequestedSubmissionUploadDecision;
}

export interface ISubmissionUploadDecisionResponse {
  submission_upload_id: string;
  decision: SubmissionUploadDecision;
}

export interface ISubmissionUploadProcessingStatusHistoryItem {
  submission_upload_status_id: number;
  submission_upload_id: string;
  status: SubmissionUploadJobStatus;
  create_date: string;
}

export interface ICreateSubmissionUploadReviewRequest {
  name: string;
  description: string | null;
  scope: SubmissionUploadReviewScope;
  status: SubmissionUploadReviewTaskStatus;
}

export interface ICreateTicketReference {
  target_ticket_id: string;
  relationship: TicketRelationshipType;
}

export interface ICreateTicketReferenceRequest {
  references: ICreateTicketReference[];
}

export interface ICreateTicketSystemUser {
  system_user_id: number;
  status: TicketSystemUserStatus;
}

export interface IUpdateTicketSystemUserStatusRequest {
  status: TicketSystemUserStatus;
}

export interface IGetTicketsResponse {
  tickets: ITicket[];
  pagination: ApiPaginationResponseParams;
}

export interface IGetAdminTicketsResponse {
  tickets: ITicketWithTags[];
  pagination: ApiPaginationResponseParams;
}

export interface IGetTicketArtifactsResponse {
  artifacts: ITicketArtifact[];
  pagination: ApiPaginationResponseParams;
}

export interface IGetTicketArtifactsQueryParams extends Partial<ApiPaginationRequestOptions> {
  search?: string;
}

export interface ITicketsQueryParams extends Partial<ApiPaginationRequestOptions> {
  status?: TicketStatus;
  search?: string;
  /** Administrative list only: tickets with any of these tags. */
  tag_ids?: string[];
}
