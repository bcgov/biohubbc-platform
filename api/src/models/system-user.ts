import { z } from 'zod';

export const SystemUser = z.object({
  system_user_id: z.number(),
  user_identity_source_id: z.number(),
  user_identifier: z.string(),
  user_guid: z.string(),
  record_effective_date: z.string(),
  record_end_date: z.string().nullable(),
  create_date: z.string(),
  create_user: z.number(),
  update_date: z.string().nullable(),
  update_user: z.number().nullable(),
  revision_count: z.number(),
  display_name: z.string().nullable(),
  given_name: z.string().nullable(),
  family_name: z.string().nullable(),
  email: z.string().nullable(),
  agency: z.string().nullable(),
  notes: z.string().nullable()
});

export type SystemUser = z.infer<typeof SystemUser>;

export const SystemUserExtended = SystemUser.extend({
  identity_source: z.string(),
  role_ids: z.array(z.number()),
  role_names: z.array(z.string())
});

export type SystemUserExtended = z.infer<typeof SystemUserExtended>;

export const AvailableUser = z.object({
  system_user_id: z.number(),
  user_identifier: z.string(),
  display_name: z.string().nullable()
});

export type AvailableUser = z.infer<typeof AvailableUser>;

export const SystemRoles = z.object({
  system_role_id: z.number(),
  name: z.string()
});

export type SystemRoles = z.infer<typeof SystemRoles>;

export const UpdateSystemUser = z.object({
  record_end_date: z.string().nullable()
});

export type UpdateSystemUser = z.infer<typeof UpdateSystemUser>;

/**
 * Parameters for adding a new system user.
 */
export interface IAddSystemUserParams {
  userGuid: string;
  userIdentifier: string;
  identitySource: string;
  displayName?: string | null;
  email?: string | null;
  givenName?: string | null;
  familyName?: string | null;
  agency?: string | null;
}

/**
 * Parameters for updating a system user.
 */
export interface IUpdateSystemUserParams {
  record_end_date: string | null;
}

/**
 * Returns `true` if the system user is inactive (soft-deleted), i.e. their `record_end_date` is set to now or in the
 * past.
 *
 * This is the single source of truth for "is this user revoked"; both authorization and the login upsert flow rely on
 * it so they agree on what counts as inactive.
 *
 * @param {Pick<SystemUser, 'record_end_date'>} systemUser
 * @return {*}  {boolean}
 */
export const isSystemUserInactive = (systemUser: Pick<SystemUser, 'record_end_date'>): boolean => {
  return Boolean(systemUser.record_end_date) && new Date(systemUser.record_end_date as string) <= new Date();
};

/** Fields used by contributor assignment selectors, including service accounts. */
export const ContributorSystemUserOption = SystemUser.pick({
  system_user_id: true,
  user_identifier: true,
  display_name: true,
  record_end_date: true
});
export type ContributorSystemUserOption = z.infer<typeof ContributorSystemUserOption>;

/** A member of a contributor with the identity claims that name them as a submitter. */
export const ContributorSubmitter = SystemUser.pick({
  user_guid: true,
  user_identifier: true,
  display_name: true
}).extend({
  identity_source: z.string()
});
export type ContributorSubmitter = z.infer<typeof ContributorSubmitter>;

export interface ContributorSystemUserOptionFilters {
  keyword?: string;
}
