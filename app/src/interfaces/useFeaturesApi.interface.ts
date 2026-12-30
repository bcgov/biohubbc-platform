import { SubmissionPropertyValue } from 'interfaces/property-value.interface';
import { ISeriesPathItem } from 'interfaces/useSeriesApi.interface';
import { ApiPaginationResponseParams } from 'types/pagination';

export interface ISubmissionFeature {
  submission_feature_id: number;
  uuid: string;
  urn: string;
  create_date: string;
  submission_id: number;
  feature_type_id: number;
  feature_type_name: string;
  contributor_name: string;
  source_id: string | null;
  successor_submission_feature_id: number | null;
  terminal_submission_feature_id: number | null;
  data?: Record<string, any>;
  secured: boolean;
  security_reasons: string[];
}

export interface ISubmissionFeatureResponse {
  feature: ISubmissionFeature;
  /**
   * The series the feature's submission is filed in and its ancestors, from the root series down; null when the
   * submission is in no series or the series is not public. Only the public feature endpoint sends it.
   */
  series_path?: ISeriesPathItem[] | null;
}

export interface IFeaturePropertyRow {
  id: string;
  property: string;
  value: SubmissionPropertyValue;
}

export interface SubmissionFeaturePropertyFilters {
  search?: string;
}

export interface ISubmissionFeaturePropertiesResponse {
  properties: IFeaturePropertyRow[];
  pagination: ApiPaginationResponseParams;
}
