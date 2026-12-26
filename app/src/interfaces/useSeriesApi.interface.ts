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

/** The name search, page and sort of an administrative series list request. */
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
