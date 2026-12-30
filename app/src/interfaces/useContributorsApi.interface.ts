import { ApiPaginationResponseParams } from 'types/pagination';

export interface IContributor {
  contributor_id: number;
  client_id: string;
  description: string | null;
  record_end_date: string | null;
}
export interface IContributorUser {
  contributor_system_user_id: number;
  contributor_id: number;
  system_user_id: number;
  client_id: string;
  user_identifier: string;
  display_name: string | null;
  record_end_date: string | null;
}
export interface IContributorInput {
  clientId: string;
  description: string | null;
}
export interface IContributorUserInput {
  contributorId: number;
  systemUserId: number;
}
export interface IContributorFilters {
  keyword?: string;
  active_only?: boolean;
}
export interface IContributorUserFilters {
  keyword?: string;
  active_only?: boolean;
  contributor_id?: number;
}
export interface IContributorsResponse {
  contributors: IContributor[];
  pagination: ApiPaginationResponseParams;
}
export interface IContributorUsersResponse {
  contributor_users: IContributorUser[];
  pagination: ApiPaginationResponseParams;
}

export interface IContributorSystemUserOption {
  system_user_id: number;
  user_identifier: string;
  display_name: string | null;
  record_end_date: string | null;
}

export interface IContributorCodeset {
  contributor_codeset_id: number;
  contributor_id: number;
  key: string;
  label: string;
  description: string | null;
  external_id: string | null;
  record_end_date: string | null;
}
export interface IContributorCodesetCode {
  contributor_codeset_code_id: number;
  contributor_codeset_id: number;
  codeset_label: string;
  key: string;
  label: string;
  description: string | null;
  external_id: string | null;
  record_end_date: string | null;
}
export interface IContributorCodesetsResponse {
  codesets: IContributorCodeset[];
  pagination: ApiPaginationResponseParams;
}
export interface IContributorCodesetCodesResponse {
  codes: IContributorCodesetCode[];
  pagination: ApiPaginationResponseParams;
}

/** A contributor the signed-in user is a member of. */
export interface IMyContributor {
  contributor_id: number;
  client_id: string;
}

/** The contributors the signed-in user is a member of, by client id. */
export interface IMyContributorsResponse {
  contributors: IMyContributor[];
}

/** A member of a contributor, with the identity claims that name them as a submitter. */
export interface IContributorSubmitter {
  user_guid: string;
  user_identifier: string;
  identity_source: string;
  display_name: string | null;
}

/** The other members of a contributor who can be named as submitters, by display name. */
export interface IContributorSubmittersResponse {
  submitters: IContributorSubmitter[];
}
