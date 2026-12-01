import { z } from 'zod';
import type { SECURITY_APPLIED_STATUS } from '../repositories/security-repository';
import { ApiCursorPaginationResults, ApiPaginationResults } from '../zod-schema/pagination';
import type { SearchFeatureProperty } from './feature-property';
import type { ReconciliationType } from './reconciliation';

export interface SubmissionFilters {
  search?: string;
}

/** Filters of the administrative list of every submission. */
export interface AdminSubmissionListFilters {
  keyword?: string;
}

/** One active submission as the administrative submissions list shows it. */
export const AdminSubmissionListItem = z.object({
  submission_id: z.number(),
  uuid: z.string(),
  name: z.string(),
  contributor_name: z.string(),
  submitted_timestamp: z.string(),
  publish_timestamp: z.string().nullable()
});
export type AdminSubmissionListItem = z.infer<typeof AdminSubmissionListItem>;

export interface AdminSubmissionListResponse {
  submissions: AdminSubmissionListItem[];
  pagination: ApiPaginationResults;
}

export interface SubmissionSummary {
  submission_id: number;
  uuid: string;
  system_user_id: number;
  contributor_id: number;
  publish_timestamp: string | null;
  submitted_timestamp: string;
  name: string;
  description: string | null;
  comment: string | null;
  create_user: number;
  update_user: number | null;
  security: SECURITY_APPLIED_STATUS;
  regions: string[];
}

/** Lifecycle of the published features a submission's feature list returns. */
export type SubmissionFeatureLifecycle = 'current' | 'superseded' | 'all';

/** Filters of a submission's feature list. */
export interface SubmissionFeatureListFilters {
  /** `current` (not ended or superseded), `superseded` (ended or superseded), or `all` published features. */
  lifecycle: SubmissionFeatureLifecycle;
  /** Name of the feature type returned. */
  featureTypeName: string;
}

/** Filters of an upload's feature list. */
export interface SubmissionUploadFeatureListFilters {
  /** Name of the feature type returned. */
  featureTypeName: string;
  /** Reconciliation outcome of the features returned; every outcome when omitted. */
  reconciliation?: ReconciliationType;
}

/** A feature type present in a submission's or an upload's feature list, and the number of its features there. */
export const SubmissionFeatureTypeCount = z.object({
  feature_type_name: z.string(),
  count: z.number().int()
});

export type SubmissionFeatureTypeCount = z.infer<typeof SubmissionFeatureTypeCount>;

/** One of a submission's features with its indexed property values, as feature tables show it. */
export const SubmissionFeatureTableRow = z.object({
  submission_id: z.number().int(),
  submission_feature_id: z.number().int(),
  uuid: z.string(),
  feature_type_id: z.number().int(),
  feature_type_name: z.string(),
  properties: z.record(z.string(), z.unknown()),
  is_secured: z.boolean(),
  create_date: z.string()
});

export type SubmissionFeatureTableRow = z.infer<typeof SubmissionFeatureTableRow>;

/** One page of a submission's features of one type, with the type's property columns and adjacent-page cursors. */
export interface SubmissionFeaturePage {
  features: SubmissionFeatureTableRow[];
  properties: SearchFeatureProperty[];
  pagination: ApiCursorPaginationResults;
}

/** Submission owner and the requesting user's active contributor membership. */
export const SubmissionContributorMembership = z.object({
  is_member: z.boolean()
});
export type SubmissionContributorMembership = z.infer<typeof SubmissionContributorMembership>;
