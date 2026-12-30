import { ApiPaginationRequestOptions, ApiPaginationResponseParams } from 'types/pagination';

/** One entry of a series path: a series on the way from the root series down to the series itself. */
export interface ISeriesPathItem {
  series_id: number;
  name: string;
}

/** A series as the administrative lists show it, with the number of its direct subseries and submissions. */
export interface ISeriesListItem {
  series_id: number;
  name: string;
  description: string | null;
  contributor_id: number;
  /** The client id of the contributor that owns the series. */
  contributor_name: string;
  subseries_count: number;
  submission_count: number;
}

/** The text search, page and sort of a series list request. */
export interface ISeriesListParams extends ApiPaginationRequestOptions {
  keyword?: string;
}

export interface ISeriesListResponse {
  series: ISeriesListItem[];
  pagination: ApiPaginationResponseParams;
}

/** The body of an administrative create series request. */
export interface ICreateAdminSeries {
  contributorId: number;
  name: string;
  description: string | null;
  /** The series the new series is nested under; null for a root series. */
  parentSeriesId: number | null;
}

/** A series with its owner, its depth (1 for a root series) and its path from the root series down to itself. */
export interface ISeriesDetail {
  series_id: number;
  parent_series_id: number | null;
  contributor_id: number;
  /** The client id of the contributor that owns the series. */
  contributor_name: string;
  name: string;
  description: string | null;
  depth: number;
  /** Whether a subseries can be created under the series. */
  can_have_subseries: boolean;
  path: ISeriesPathItem[];
}

export interface ISeriesDetailResponse {
  series: ISeriesDetail;
}

/** A submission filed directly in a series, as the series page lists it. */
export interface ISeriesSubmission {
  submission_id: number;
  name: string;
  submitted_timestamp: string;
  /** The number of active uploads of the submission, drafts included. */
  upload_count: number;
}

/** One page of the submissions filed directly in a series. */
export interface ISeriesSubmissionListResponse {
  submissions: ISeriesSubmission[];
  pagination: ApiPaginationResponseParams;
}

/** The first submissions that match a search for submissions to file in a series. */
export interface IAssignableSubmissionsResponse {
  submissions: ISubmissionWithSeriesPath[];
}

/** The body of a search of one contributor's series. */
export interface ISeriesSearch {
  /** The client id of the contributor whose series are searched; left out to search the caller's own client. */
  clientId?: string;
  keyword: string;
}

/** A series a picker offers, with its path from the root series down to itself. */
export interface ISeriesOption {
  series_id: number;
  name: string;
  path: ISeriesPathItem[];
}

/** The first series that match a search, sorted by path. */
export interface ISeriesSearchResponse {
  series: ISeriesOption[];
}

/** A submission with the series it is filed in. */
export interface ISubmissionWithSeriesPath {
  submission_id: number;
  name: string;
  series_id: number | null;
  /** The path of the submission's series, from the root series down; null when it is in no series. */
  series_path: ISeriesPathItem[] | null;
}

/** A series in the Portal list: one whose team the signed-in user is on. */
export interface IPortalSeriesListItem {
  series_id: number;
  name: string;
  /** The client id of the contributor that owns the series. */
  contributor_name: string;
  create_date: string;
  path: ISeriesPathItem[];
}

/** One page of the series whose team the signed-in user is on. */
export interface IPortalSeriesListResponse {
  series: IPortalSeriesListItem[];
  pagination: ApiPaginationResponseParams;
}

/** One entry of a series path, flagged with whether the signed-in user is on that series' team. */
export interface IPortalSeriesPathItem extends ISeriesPathItem {
  is_accessible: boolean;
}

/** A series as its Portal page shows it, with its depth (1 for a root series) and its path from the root series down. */
export interface IPortalSeries {
  series_id: number;
  contributor_id: number;
  /** The client id of the contributor that owns the series. */
  contributor_name: string;
  name: string;
  description: string | null;
  depth: number;
  /** Whether a subseries can be created under the series. */
  can_have_subseries: boolean;
  path: IPortalSeriesPathItem[];
}

/** A direct child of a series. */
export interface ISubseries {
  series_id: number;
  name: string;
  description: string | null;
}

/** A series with the subseries and the submissions the signed-in user can open. */
export interface IPortalSeriesResponse {
  series: IPortalSeries;
  subseries: ISubseries[];
  submissions: ISeriesSubmission[];
}

/** A person added to a new series' team, named by their identity claims. */
export interface ISeriesSubmitter {
  guid: string;
  identifier: string;
  identitySource: string;
}

/** The body of a create series request made by a member of the contributor. */
export interface ICreateSeries {
  clientId: string;
  name: string;
  description: string | null;
  /** The series the new series is nested under; null for a root series. */
  parentSeriesId: number | null;
  /** The people added to the new series' team beside its creator. */
  submitters: ISeriesSubmitter[];
}

/** A public series as anyone sees it, with its path from the root series down to itself. */
export interface IPublicSeries {
  series_id: number;
  name: string;
  description: string | null;
  path: ISeriesPathItem[];
}

/** A public series with its public direct subseries. */
export interface IPublicSeriesResponse {
  series: IPublicSeries;
  subseries: ISubseries[];
}
