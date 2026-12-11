import { z } from 'zod';
import { ExpressionTree } from './expression-tree';
import { PolicyStatus } from './policy';

export const DataRequest = z.object({
  data_request_id: z.guid(),
  reason: z.string(),
  team_id: z.guid(),
  requested_by: z.number(),
  ticket_id: z.guid(),
  download_id: z.guid(),
  // The policy of the request's download (not persisted on data_request).
  policy_id: z.guid(),
  create_date: z.string(),
  // Status is derived from joined policy.status (not persisted on data_request).
  status: PolicyStatus
});
export type DataRequest = z.infer<typeof DataRequest>;

export const DataRequestFilters = z.object({
  date_from: z.string().optional(),
  date_to: z.string().optional(),
  requested_by: z.number().int().optional(),
  team_id: z.guid().optional(),
  status: PolicyStatus.optional()
});
export type DataRequestFilters = z.infer<typeof DataRequestFilters>;

export const DataRequestListItem = z.object({
  data_request_id: z.guid(),
  reason: z.string(),
  status: PolicyStatus,
  create_date: z.string(),
  requested_by: z.number(),
  requested_by_name: z.string().nullable(),
  ticket_id: z.guid(),
  download_id: z.guid(),
  policy_id: z.guid(),
  // The newest version of the request's download (its latest release), or null when none has been staged.
  latest_download_version_id: z.guid().nullable()
});
export type DataRequestListItem = z.infer<typeof DataRequestListItem>;

export interface DataRequestListFilters {
  keyword?: string;
}

export interface DataRequestList {
  data_requests: DataRequestListItem[];
  total: number;
}

/** One page of the data requests made for users' teams, with the total number matching the filters. */
export interface TeamMembershipDataRequestList {
  data_requests: DataRequest[];
  total: number;
}

/** One recipient of a data request: a member of its requesting team, or of a team its policy is assigned to. */
export interface DataRequestRecipient {
  system_user_id: number;
  user_identifier: string;
  display_name: string | null;
  email: string | null;
}

/** One feature type a data request asks for, with the expression that limits it, or null when it asks for all. */
export interface DataRequestFeatureType {
  feature_type_name: string;
  expression: ExpressionTree | null;
}

export const CreateDataRequest = z.object({
  requested_by: z.number().int(),
  reason: z.string(),
  ticket_id: z.guid(),
  team_id: z.guid(),
  download_id: z.guid()
});
export type CreateDataRequest = z.infer<typeof CreateDataRequest>;

export const CreateDataRequestPayload = z.object({
  requested_by: z.number().int(),
  reason: z.string(),
  system_user_ids: z.array(z.number().int()),
  featureTypes: z.array(z.string()).min(1).optional(),
  expression: ExpressionTree.nullable().optional()
});
export type CreateDataRequestPayload = z.infer<typeof CreateDataRequestPayload>;

/**
 * Request-body shape for `POST /api/data-request`. Omits `requested_by` so the route
 * authoritatively injects it from `connection.systemUserId()` rather than trusting the
 * client. `.strict()` rejects unknown keys — including a stray `expression.ui_id` from
 * the frontend — so decoder bugs fail fast at the boundary instead of flowing into a
 * persisted policy / expression tree. `reason` is tightened to `min(1)` so the route
 * rejects an empty string at the boundary instead of letting it through to the
 * ticket-subject helper. `featureTypes` and `expression` are required at the boundary
 * because the only caller is the search result page, which always supplies an active
 * feature type and an applied expression (possibly `null`). Keeping the internal service
 * payload permissive lets the legacy ticket-bound flow continue to omit both.
 */
export const CreateDataRequestRequestBody = CreateDataRequestPayload.omit({ requested_by: true })
  .extend({
    reason: z.string().min(1),
    featureTypes: z.array(z.string()).min(1),
    expression: ExpressionTree.nullable()
  })
  .strict();
export type CreateDataRequestRequestBody = z.infer<typeof CreateDataRequestRequestBody>;

export const UpdateDataRequest = z.object({
  reason: z.string().optional()
});
export type UpdateDataRequest = z.infer<typeof UpdateDataRequest>;
