import { z } from 'zod';

/**
 * A row of the `series` table: a named group of submissions owned by one contributor.
 */
export const SeriesRecord = z.object({
  series_id: z.number(),
  /** The series this series is nested under; null for a root series. */
  parent_series_id: z.number().nullable(),
  contributor_id: z.number(),
  /** The team whose members can see the series in the Portal. */
  team_id: z.guid(),
  name: z.string(),
  description: z.string().nullable(),
  record_end_date: z.string().nullable(),
  create_date: z.string(),
  create_user: z.number(),
  update_date: z.string().nullable(),
  update_user: z.number().nullable(),
  revision_count: z.number()
});
export type SeriesRecord = z.infer<typeof SeriesRecord>;

/**
 * One entry of a series path.
 */
export const SeriesPathItem = SeriesRecord.pick({ series_id: true, name: true });
export type SeriesPathItem = z.infer<typeof SeriesPathItem>;

/**
 * A series with its path from the root series down to itself.
 */
export const SeriesWithPath = SeriesRecord.pick({
  series_id: true,
  parent_series_id: true,
  contributor_id: true,
  name: true,
  description: true
}).extend({
  /** The client id of the contributor that owns the series. */
  contributor_name: z.string(),
  /** The number of series in the path: 1 for a root series. */
  depth: z.number(),
  /** Whether a subseries can be created under the series. */
  can_have_subseries: z.boolean(),
  /** Every series from the root down to this one, the root first. */
  path: z.array(SeriesPathItem)
});
export type SeriesWithPath = z.infer<typeof SeriesWithPath>;

/**
 * The submitted fields of a new series.
 */
export const CreateSeries = SeriesRecord.pick({
  contributor_id: true,
  parent_series_id: true,
  name: true,
  description: true
});
export type CreateSeries = z.infer<typeof CreateSeries>;

/**
 * The columns written when a series is inserted: the submitted fields and the team created for the series.
 */
export const CreateSeriesWithTeam = SeriesRecord.pick({
  contributor_id: true,
  parent_series_id: true,
  name: true,
  description: true,
  team_id: true
});
export type CreateSeriesWithTeam = z.infer<typeof CreateSeriesWithTeam>;

/**
 * The filters of an administrative series list: the roots of every contributor, or the children of one series.
 */
export interface SeriesListFilters {
  /** The series whose direct subseries are listed; null lists root series. */
  parentSeriesId: number | null;
  /** Text the series name must contain, ignoring case. */
  keyword?: string;
}

/**
 * A series with its contributor's name and the numbers of its direct subseries and submissions.
 */
export const SeriesWithCounts = SeriesRecord.pick({
  series_id: true,
  name: true,
  description: true,
  contributor_id: true
}).extend({ contributor_name: z.string(), subseries_count: z.number(), submission_count: z.number() });
export type SeriesWithCounts = z.infer<typeof SeriesWithCounts>;

/**
 * A submission with the number of its active uploads.
 */
export const SubmissionWithUploadCount = z.object({
  submission_id: z.number(),
  name: z.string(),
  submitted_timestamp: z.string(),
  upload_count: z.number()
});
export type SubmissionWithUploadCount = z.infer<typeof SubmissionWithUploadCount>;

/**
 * A submission with the series it is filed in and that series' path; both are null when it is in no series.
 */
export const SubmissionWithSeriesPath = z.object({
  submission_id: z.number(),
  name: z.string(),
  series_id: z.number().nullable(),
  series_path: z.array(SeriesPathItem).nullable()
});
export type SubmissionWithSeriesPath = z.infer<typeof SubmissionWithSeriesPath>;

/**
 * The submission columns a series assignment reads before writing.
 */
export const SubmissionSeriesAssignment = z.object({
  submission_id: z.number(),
  contributor_id: z.number(),
  series_id: z.number().nullable()
});
export type SubmissionSeriesAssignment = z.infer<typeof SubmissionSeriesAssignment>;

/**
 * A series found by a contributor's series search, with its path from the root down to itself.
 */
export const MatchedSeries = SeriesRecord.pick({ series_id: true, name: true }).extend({
  path: z.array(SeriesPathItem)
});
export type MatchedSeries = z.infer<typeof MatchedSeries>;

/**
 * The filters of the Portal series list.
 */
export interface AccessibleSeriesFilters {
  /** Text the series path must contain, ignoring case. */
  keyword?: string;
}

/**
 * A series in the Portal list: one whose team the caller is on.
 */
export const AccessibleSeries = SeriesRecord.pick({ series_id: true, name: true, create_date: true }).extend({
  /** The client id of the contributor that owns the series. */
  contributor_name: z.string(),
  /** Every series from the root down to this one, the root first. */
  path: z.array(SeriesPathItem)
});
export type AccessibleSeries = z.infer<typeof AccessibleSeries>;

/**
 * One entry of a series path, flagged with whether the caller is on that series' team.
 */
export const AccessibleSeriesPathItem = SeriesRecord.pick({ series_id: true, name: true }).extend({
  is_accessible: z.boolean()
});
export type AccessibleSeriesPathItem = z.infer<typeof AccessibleSeriesPathItem>;

/**
 * A series as its Portal page shows it, with a path that says which entries the caller can open.
 */
export const SeriesWithAccessiblePath = SeriesRecord.pick({
  series_id: true,
  contributor_id: true,
  name: true,
  description: true
}).extend({
  /** The client id of the contributor that owns the series. */
  contributor_name: z.string(),
  /** The number of series in the path: 1 for a root series. */
  depth: z.number(),
  /** Whether a subseries can be created under the series. */
  can_have_subseries: z.boolean(),
  /** Every series from the root down to this one, the root first. */
  path: z.array(AccessibleSeriesPathItem)
});
export type SeriesWithAccessiblePath = z.infer<typeof SeriesWithAccessiblePath>;

/**
 * A direct child of a series.
 */
export const Subseries = SeriesRecord.pick({ series_id: true, name: true, description: true });
export type Subseries = z.infer<typeof Subseries>;

/**
 * A series with the subseries and the submissions the caller can open.
 */
export const AccessibleSeriesWithContents = z.object({
  series: SeriesWithAccessiblePath,
  subseries: z.array(Subseries),
  submissions: z.array(SubmissionWithUploadCount)
});
export type AccessibleSeriesWithContents = z.infer<typeof AccessibleSeriesWithContents>;

/**
 * A public series as anyone sees it, with its path from the root series down to itself.
 */
export const PublicSeries = SeriesRecord.pick({ series_id: true, name: true, description: true }).extend({
  /** Every series from the root down to this one, the root first. */
  path: z.array(SeriesPathItem)
});
export type PublicSeries = z.infer<typeof PublicSeries>;

/**
 * A public series with its public direct subseries.
 */
export const PublicSeriesWithSubseries = z.object({
  series: PublicSeries,
  subseries: z.array(Subseries)
});
export type PublicSeriesWithSubseries = z.infer<typeof PublicSeriesWithSubseries>;

/**
 * The public series path of the submission a feature belongs to.
 */
export const SubmissionFeatureSeriesPath = z.object({
  /**
   * Every series from the root down to the one the submission is filed in, the root first. Null when the submission is
   * in no series or that series is not public.
   */
  series_path: z.array(SeriesPathItem).nullable()
});
export type SubmissionFeatureSeriesPath = z.infer<typeof SubmissionFeatureSeriesPath>;
