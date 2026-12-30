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
