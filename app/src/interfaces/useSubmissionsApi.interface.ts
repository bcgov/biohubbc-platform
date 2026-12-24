import { ApiPaginationResponseParams } from 'types/pagination';
import { JsonValue } from 'types/json';
import { SECURITY_APPLIED_STATUS } from './useArtifactApi.interface';
import { SubmissionUploadDecision, SubmissionUploadJobStatus } from './useTicketsApi.interface';

export interface AdminSubmissionUpload {
  submission_upload_id: string;
  upload_id: string;
  status: SubmissionUploadJobStatus;
  decision: SubmissionUploadDecision;
  /** Null while the upload is a draft. */
  ticket_id: string | null;
  comment: string | null;
  create_date: string;
  create_user: number;
  submitted_by_identifier: string | null;
}

export interface AdminSubmissionUploadsResponse {
  uploads: AdminSubmissionUpload[];
  pagination: ApiPaginationResponseParams;
}

/** One active upload in the administrative list of every upload, with the submission it belongs to. */
export interface AdminSubmissionUploadListItem {
  submission_upload_id: string;
  submission_id: number;
  submission_name: string;
  upload_id: string;
  status: SubmissionUploadJobStatus;
  decision: SubmissionUploadDecision;
  /** Null while the upload is a draft. */
  ticket_id: string | null;
  comment: string | null;
  create_date: string;
  create_user: number;
  submitted_by_identifier: string | null;
}

export interface AdminSubmissionUploadListResponse {
  uploads: AdminSubmissionUploadListItem[];
  pagination: ApiPaginationResponseParams;
}

/** One active submission as the administrative submissions list shows it. */
export interface AdminSubmissionListItem {
  submission_id: number;
  uuid: string;
  name: string;
  contributor_name: string;
  submitted_timestamp: string;
  publish_timestamp: string | null;
}

export interface AdminSubmissionListResponse {
  submissions: AdminSubmissionListItem[];
  pagination: ApiPaginationResponseParams;
}

export type SubmissionRecord = {
  submission_id: number;
  uuid: string;
  security_review_timestamp: string | null;
  publish_timestamp: string | null;
  submitted_timestamp: string;
  contributor_id: number;
  name: string;
  description: string;
  comment: string;
  create_date: string;
  create_user: number;
  update_date: string | null;
  update_user: number | null;
  revision_count: number;
};

export type SubmissionRecordWithSecurity = {
  submission_id: number;
  uuid: string;
  security_review_timestamp: string | null;
  publish_timestamp: string | null;
  submitted_timestamp: string;
  contributor_id: number;
  name: string;
  description: string;
  create_date: string;
  create_user: number;
  update_date: string | null;
  update_user: number | null;
  revision_count: number;
  security: SECURITY_APPLIED_STATUS;
  contributor_name: string;
  last_approved_upload_date: string | null;
  feature_types: string[];
};

export type SubmissionSummary = Pick<
  SubmissionRecord,
  | 'submission_id'
  | 'uuid'
  | 'publish_timestamp'
  | 'submitted_timestamp'
  | 'contributor_id'
  | 'name'
  | 'description'
  | 'comment'
  | 'create_user'
  | 'update_user'
> & {
  system_user_id: number;
  security: SECURITY_APPLIED_STATUS;
  regions: string[];
};

export interface ISubmissionFeature {
  submission_id: number;
  uuid: string;
  security_review_timestamp: string;
  create_date: string;
  create_user: string;
}

export interface IPostSubmissionFeature {
  feature_type: string;
  properties: Record<string, JsonValue>;
  children: IPostSubmissionFeature[];
}

export interface ISubmissionUploadPart {
  PartNumber: number;
  ETag: string;
}

export type SubmissionFeatureRecordWithTypeAndSecurity = {
  submission_feature_id: number;
  uuid: string;
  submission_id: number;
  feature_type_id: number;
  source_id: string;
  data: Record<string, any>;
  parent_submission_feature_id: number;
  record_effective_date: string;
  record_end_date: string | null;
  create_date: string;
  create_user: number;
  update_date: string | null;
  update_user: number | null;
  revision_count: number;
  feature_type_name: string;
  submission_feature_security_ids: number[];
};

export interface IGetSubmissionGroupedFeatureResponse {
  feature_type_name: string;
  features: SubmissionFeatureRecordWithTypeAndSecurity[];
}

/** One of a submission's features, identified by id and type, as its team's feature lists show it. */
export type ISubmissionFeatureForReview = {
  submission_feature_id: number;
  submission_id: number;
  feature_type_id: number;
  feature_type_name: string;
};

export interface ISubmissionFeatureForReviewResponse {
  features: ISubmissionFeatureForReview[];
  pagination: ApiPaginationResponseParams;
}

/** Filters of a feature list, sent as query parameters. */
export interface SubmissionFeatureListFilters {
  /** Name of the only feature type returned; every type when omitted. */
  feature_type?: string;
}

/** The feature types present in a submission's or an upload's feature list. */
export interface SubmissionFeatureTypesResponse {
  feature_types: { feature_type_name: string }[];
}

export interface IGetSubmissionsForUserResponse {
  submissions: SubmissionSummary[];
  pagination: ApiPaginationResponseParams;
}

export interface SubmissionFilters {
  search?: string;
}

export interface PresignedUrl {
  partNumber: number;
  url: string;
  partSizeBytes: number;
}
export interface PresignedUploadUrlResponse {
  submissionUuid: string;
  submissionUploadId: string;
  uploadId: string;
  s3UploadId: string;
  uploadArchiveId: string;
  key: string;
  partCount: number;
  presignedUrls: PresignedUrl[];
}

export interface ICreateSubmission {
  client_id?: string;
  /** The series the submission is filed in; null for none. */
  seriesId: number | null;
  bytes: number;
  archiveFormat?: 'tar' | 'tar.gz';
  name: string;
  description: string;
  comment: string;
}

/** One of a submission's uploads, as its team sees it. */
export interface ISubmissionUploadResponse {
  submission_upload_id: string;
  status: SubmissionUploadJobStatus;
  decision: SubmissionUploadDecision;
  create_date: string;
}

/** One page of a submission's uploads, as its team sees them. */
export interface ISubmissionUploadsResponse {
  uploads: ISubmissionUploadResponse[];
  pagination: ApiPaginationResponseParams;
}
