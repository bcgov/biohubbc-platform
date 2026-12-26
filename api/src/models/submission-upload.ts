import { z } from 'zod';
import { ApiPaginationResults } from '../zod-schema/pagination';
import { ReconciliationType } from './reconciliation';
import { SubmissionUploadReview } from './submission-upload-review';
import { TicketSubmissionValidation } from './submission-validation';
import { UploadArtifactRoleEnum } from './upload-artifact';

export const SubmissionUploadJobStatus = z.enum([
  // Created but not yet submitted; processing never starts from it
  'draft',
  'uploaded',
  'ingesting',
  'ingested',
  'reconciled',
  'promoted',
  'indexing',
  'indexed',
  // Terminal failure states
  'invalid',
  'failed'
]);
export type SubmissionUploadJobStatus = z.infer<typeof SubmissionUploadJobStatus>;

/**
 * Human review decision on a submission upload, independent of its processing status.
 *
 * `approving` records an accepted approval whose feature activation is queued; the approval job moves it to
 * `approved` once the upload's features are published.
 */
export const SubmissionUploadDecision = z.enum(['pending', 'approving', 'approved', 'denied']);
export type SubmissionUploadDecision = z.infer<typeof SubmissionUploadDecision>;

/**
 * Review decision an administrator can request. `approving` is only ever set by the approval workflow.
 */
export const RequestedSubmissionUploadDecision = SubmissionUploadDecision.exclude(['approving']);
export type RequestedSubmissionUploadDecision = z.infer<typeof RequestedSubmissionUploadDecision>;

/**
 * SubmissionUpload table schema
 */
export const SubmissionUpload = z.object({
  submission_upload_id: z.guid(),
  submission_id: z.number(),
  upload_id: z.guid(),
  team_id: z.guid(),
  status: SubmissionUploadJobStatus,
  decision: SubmissionUploadDecision,
  /** Ticket opened when the upload is submitted; null only while the upload is a draft. */
  ticket_id: z.guid().nullable(),
  blueprint_id: z.number(),
  successor_submission_upload_id: z.guid().nullable().optional(),
  comment: z.string().nullable().optional(),
  create_date: z.string().optional(),
  record_end_date: z.coerce.date().nullable().optional()
});
export type SubmissionUpload = z.infer<typeof SubmissionUpload>;

/** Active upload fields shown in the administrative submission list. */
export const AdminSubmissionUpload = SubmissionUpload.pick({
  submission_upload_id: true,
  upload_id: true,
  status: true,
  decision: true,
  ticket_id: true
}).extend({
  comment: z.string().nullable(),
  create_date: z.string(),
  create_user: z.number(),
  submitted_by_identifier: z.string().nullable()
});
export type AdminSubmissionUpload = z.infer<typeof AdminSubmissionUpload>;

export interface AdminSubmissionUploadsResponse {
  uploads: AdminSubmissionUpload[];
  pagination: ApiPaginationResults;
}

/** One of a submission's uploads as its team sees it: no reviewer comment, ticket or uploader details. */
export interface SubmissionTeamUpload {
  submission_upload_id: string;
  status: SubmissionUploadJobStatus;
  decision: SubmissionUploadDecision;
  create_date: string;
}

export interface SubmissionTeamUploadsResponse {
  uploads: SubmissionTeamUpload[];
  pagination: ApiPaginationResults;
}

/** Filters of the administrative list of every submission's uploads. */
export interface AdminSubmissionUploadListFilters {
  keyword?: string;
}

/** Active upload fields shown in the administrative list of every upload, with the submission each belongs to. */
export const AdminSubmissionUploadListItem = AdminSubmissionUpload.extend({
  submission_id: z.number(),
  submission_name: z.string()
});
export type AdminSubmissionUploadListItem = z.infer<typeof AdminSubmissionUploadListItem>;

export interface AdminSubmissionUploadListResponse {
  uploads: AdminSubmissionUploadListItem[];
  pagination: ApiPaginationResults;
}

/**
 * Payload for creating a new SubmissionUpload
 */
export const CreateSubmissionUpload = z.object({
  submission_id: z.number(),
  upload_id: z.guid(),
  ticket_id: z.guid().nullable(),
  status: SubmissionUploadJobStatus,
  blueprint_id: z.number(),
  comment: z.string().nullable().optional()
});
export type CreateSubmissionUpload = z.infer<typeof CreateSubmissionUpload>;

/**
 * SubmissionUpload payload after its owning team has been created.
 */
export const CreateSubmissionUploadWithTeam = CreateSubmissionUpload.extend({
  team_id: z.guid()
});
export type CreateSubmissionUploadWithTeam = z.infer<typeof CreateSubmissionUploadWithTeam>;

/**
 * Payload for updating an existing SubmissionUpload.
 *
 * `status` and `decision` are not updatable here: processing status changes go through
 * `SubmissionUploadService.transitionSubmissionUploadStatus`, which also records the history row,
 * and decisions go through `SubmissionUploadService.updateSubmissionUploadDecision`.
 */
export const UpdateSubmissionUpload = z.object({
  submission_id: z.number().optional(),
  upload_id: z.guid().optional(),
  ticket_id: z.guid().optional()
});
export type UpdateSubmissionUpload = z.infer<typeof UpdateSubmissionUpload>;

export interface SubmissionUploadFilters {
  role?: UploadArtifactRoleEnum;
}

export const TicketSubmissionUploadReviews = z.object({
  validation: z.array(SubmissionUploadReview),
  security: z.array(SubmissionUploadReview)
});
export type TicketSubmissionUploadReviews = z.infer<typeof TicketSubmissionUploadReviews>;

export const TicketSubmissionUpload = z.object({
  submission_upload_id: z.guid(),
  submission_id: z.number().int().positive(),
  upload_id: z.guid(),
  create_date: z.string(),
  submission_name: z.string().nullable(),
  submission_description: z.string().nullable(),
  submission_comment: z.string().nullable(),
  submitted_by_identifier: z.string().nullable(),
  upload_status: SubmissionUploadJobStatus,
  decision: SubmissionUploadDecision,
  validation: TicketSubmissionValidation.nullable(),
  reviews: TicketSubmissionUploadReviews
});
export type TicketSubmissionUpload = z.infer<typeof TicketSubmissionUpload>;

/** Identity supplied for an additional team member of a new submission or upload. */
export interface SubmissionUploadSubmitter {
  guid: string;
  identifier: string;
  identitySource: string;
}

export type SubmissionArchiveFormat = 'tar' | 'tar.gz';

/** Request fields for creating a submission and its first archive upload. */
export interface CreateSubmissionArchiveUploadInput {
  contributorId: number;
  bytes: number;
  archiveFormat?: SubmissionArchiveFormat;
  name: string;
  description: string;
  comment: string;
  submitters?: SubmissionUploadSubmitter[];
  blueprintId?: number | null;
  /** Series to file the new submission in; omitted or null for none. */
  seriesId?: number | null;
}

/** Request fields for appending an archive to an existing submission. */
export interface CreateExistingSubmissionArchiveUploadInput {
  bytes: number;
  archiveFormat?: SubmissionArchiveFormat;
  submissionUuid: string;
  submitters?: SubmissionUploadSubmitter[];
  blueprintId?: number | null;
}

/** Resolved submission context for starting an archive upload. */
export interface StartSubmissionArchiveUploadInput {
  bytes: number;
  submissionId: number;
  submissionUuid: string;
  submitterSystemUserIds: number[];
  comment: string | null;
  requestedBlueprintId?: number | null;
  archiveFormat?: SubmissionArchiveFormat;
}

/** Submission and upload ownership boundary for administrative browsing. */
export interface SubmissionUploadScope {
  submissionId: number;
  submissionUploadId: string;
}

/** Sortable columns of the administrative submission upload feature type list. */
export const SUBMISSION_UPLOAD_FEATURE_TYPE_SORT_COLUMNS = ['feature_type_name', 'count'];

/** A feature type stored in an upload and the number of its features, including historical rows. */
export const SubmissionUploadFeatureType = z.object({
  feature_type_name: z.string(),
  count: z.number().int().nonnegative()
});

export type SubmissionUploadFeatureType = z.infer<typeof SubmissionUploadFeatureType>;

/** Filters of the administrative submission upload feature type list. */
export interface SubmissionUploadFeatureTypeFilters {
  /** Stored reconciliation outcome whose features are counted. */
  reconciliation: ReconciliationType;
}

export interface SubmissionUploadFeatureTypesResponse {
  feature_types: SubmissionUploadFeatureType[];
  pagination: ApiPaginationResults;
}
