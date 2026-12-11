import { z } from 'zod';

export const PolicyStatus = z.enum(['requested', 'reviewed', 'approved', 'denied']);
export type PolicyStatus = z.infer<typeof PolicyStatus>;

export const Policy = z.object({
  policy_id: z.guid(),
  name: z.string().max(100),
  description: z.string().max(1000).nullable(),
  status: PolicyStatus,
  // Returned by the policy list and by-ID reads, which include ended policies; the other policy queries do not select it.
  record_end_date: z.string().nullable().optional()
});
export type Policy = z.infer<typeof Policy>;

// A policy as the policy list returns it: with the data request it belongs to, or null.
export const PolicyListRecord = Policy.extend({
  data_request_id: z.guid().nullable()
});
export type PolicyListRecord = z.infer<typeof PolicyListRecord>;

export const CreatePolicy = Policy.pick({
  name: true,
  status: true
}).extend({
  description: z.string().max(1000).optional(),
  record_end_date: z.string().optional()
});
export type CreatePolicy = z.infer<typeof CreatePolicy>;

export const UpdatePolicy = CreatePolicy.partial();
export type UpdatePolicy = z.infer<typeof UpdatePolicy>;

// The data request a policy belongs to. A policy belongs to at most one, through the request's download.
export const PolicyDataRequest = z.object({
  data_request_id: z.guid()
});
export type PolicyDataRequest = z.infer<typeof PolicyDataRequest>;
