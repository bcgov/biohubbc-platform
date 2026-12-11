import { z } from 'zod';
import { DownloadStatusZod } from './download-status';

/**
 * A download_version is the temporal axis of a download. Re-running the same invariant policy at a
 * later point creates a new version that re-snapshots the download to pick up newly uploaded
 * features. The policy itself is never recorded per version — only the materialized artifacts are.
 *
 * Minimal shape: these two columns are what the repository's INSERT RETURNING selects.
 */
export const DownloadVersionRecord = z.object({
  download_version_id: z.guid(),
  download_id: z.guid()
});
export type DownloadVersionRecord = z.infer<typeof DownloadVersionRecord>;

/**
 * The review decision on a download version. A decision never starts, stops or reruns the build:
 * it only governs who the version is returned to. `revoked` is a version that was approved earlier
 * and then withdrawn: by its data request being denied or deleted, or by a system administrator.
 */
export const DownloadVersionDecision = z.enum(['pending', 'approved', 'denied', 'revoked']);
export type DownloadVersionDecision = z.infer<typeof DownloadVersionDecision>;

/**
 * One decision move applied to many versions at once: every version whose decision is
 * `from_decision` is set to `to_decision`.
 */
export interface DownloadVersionDecisionTransition {
  from_decision: DownloadVersionDecision;
  to_decision: DownloadVersionDecision;
}

/**
 * The version's own materialization-lifecycle status row, read directly by version id — the version
 * (not the download) owns the lifecycle, so status/timing/error live here. It also carries the
 * version's review `decision`. The ticket it is reviewed on is not part of it: this record is what
 * the public version endpoints return.
 */
export const DownloadVersionStatusRecord = z.object({
  download_version_id: z.guid(),
  download_id: z.guid(),
  status: DownloadStatusZod,
  decision: DownloadVersionDecision,
  feature_count: z.number().nullable(),
  started_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  materialized_at: z.string().nullable(),
  error_message: z.string().nullable(),
  create_date: z.string()
});
export type DownloadVersionStatusRecord = z.infer<typeof DownloadVersionStatusRecord>;

/**
 * A version's review state: its decision and the ticket it is reviewed on (`ticket_id`, null for a
 * self-serve version). Read by the scheduler to decide the next scheduled version's ticket and
 * decision.
 */
export const DownloadVersionReviewRecord = z.object({
  download_version_id: z.guid(),
  decision: DownloadVersionDecision,
  ticket_id: z.guid().nullable()
});
export type DownloadVersionReviewRecord = z.infer<typeof DownloadVersionReviewRecord>;

/**
 * Read shape for the `SELECT EXISTS (...)` check of whether a version is a data request's release.
 */
export const DataRequestReleaseCheck = z.object({ is_data_request_release: z.boolean() });
export type DataRequestReleaseCheck = z.infer<typeof DataRequestReleaseCheck>;

/**
 * A download version's decision, as the decision write returns it and as API clients receive it.
 */
export const DownloadVersionDecisionResult = z.object({
  download_version_id: z.guid(),
  decision: DownloadVersionDecision
});
export type DownloadVersionDecisionResult = z.infer<typeof DownloadVersionDecisionResult>;

/**
 * One feature of a download version, as the version's feature list returns it. The list reads the
 * version's stored feature set in SQL; the set itself (`download_version.feature_ids`) is never
 * selected into a row.
 */
export const DownloadVersionFeature = z.object({
  submission_feature_id: z.number().int(),
  uuid: z.guid(),
  submission_id: z.number().int(),
  feature_type_name: z.string()
});
export type DownloadVersionFeature = z.infer<typeof DownloadVersionFeature>;

/**
 * The features of one feature type in a download version's stored feature set: the feature type's
 * name, the serialized bitmap of its `submission_feature_id` values (`roaringbitmap` cast to
 * `bytea`) and how many features that is. The download build reads one row per feature type, then
 * writes each Parquet file from its own row and stores the count on the file's artifact link.
 */
export const DownloadVersionFeatureTypeSet = z.object({
  name: z.string(),
  feature_ids: z.instanceof(Buffer),
  feature_count: z.number().int()
});
export type DownloadVersionFeatureTypeSet = z.infer<typeof DownloadVersionFeatureTypeSet>;

/**
 * The number of features of one feature type in a download version, as stored on that type's
 * artifact link when the version was built. Every link of a version on a ticket has one: the build
 * always writes it, and only versions created after the column existed can carry a ticket.
 */
export const DownloadVersionFeatureTypeCount = z.object({
  feature_type_name: z.string(),
  feature_count: z.number().int()
});
export type DownloadVersionFeatureTypeCount = z.infer<typeof DownloadVersionFeatureTypeCount>;

/**
 * A download version linked to a ticket (a data release), as the ticket's timeline reads it: the
 * version's build status and review decision, the name of its download's policy, and the stored
 * feature count of each feature type file the build has written (none until it has).
 */
export const TicketDownloadVersion = z.object({
  download_version_id: z.guid(),
  download_id: z.guid(),
  name: z.string(),
  status: DownloadStatusZod,
  decision: DownloadVersionDecision,
  create_date: z.string(),
  feature_type_counts: z.array(DownloadVersionFeatureTypeCount)
});
export type TicketDownloadVersion = z.infer<typeof TicketDownloadVersion>;
