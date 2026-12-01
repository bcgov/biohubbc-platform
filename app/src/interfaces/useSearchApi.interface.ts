import { PRIORITY_FEATURE_TYPE } from 'constants/feature-type';
import { ExpressionPredicateOperator } from 'interfaces/expression.interface';
import { JsonValue } from 'types/json';
import { ApiCursorResponseParams, ApiPaginationResponseParams } from 'types/pagination';

/** Request parameters for the keyword search summary */
export interface ISearchSummaryFilters {
  keyword: string;
}

/**
 * A column of a feature type in search results: one entry per property ever assigned to the type,
 * under any Blueprint. `allow_multiple` is true when any assignment of the property allows several values.
 */
export interface SearchFeatureProperty {
  feature_property_id: number;
  feature_property_type_id?: number;
  name: string;
  display_name: string;
  description: string | null;
  type_name: string;
  calculated_value: boolean;
  allow_multiple: boolean;
}

export interface SearchFeatureResponse {
  features: SearchFeatureResultWithRelevancy[];
  properties: SearchFeatureProperty[];
  /** True when the search matched secured features hidden from the caller by access filtering. */
  has_inaccessible_secured_features: boolean;
  pagination: ApiCursorResponseParams;
}

/** Total for a feature expression search. */
export interface SearchFeatureCountResponse {
  total: number;
}

/** A feature with its property values, as feature tables show it */
export interface FeatureTableRow {
  submission_feature_id: number;
  submission_id: number;
  uuid: string;
  feature_type_id: number;
  feature_type_name: string;
  properties: Record<string, JsonValue>;
  is_secured: boolean;
  create_date: string;
}

/** Search result representing a matched feature with relevancy */
export interface SearchFeatureResultWithRelevancy extends FeatureTableRow {
  relevancy_score: number;
}

/** Taxon search result */
export interface SearchTaxonResult {
  taxon_id: number;
  itis_tsn: number;
  itis_scientific_name: string;
  common_name: string | null;
  rank: string | null;
  relevancy_score: number;
}

/** Base summary row type */
interface SearchSummaryTotal {
  total: number;
}

/** Summary row for a feature type */
export interface SearchSummaryFeature extends SearchSummaryTotal {
  feature_type_name: PRIORITY_FEATURE_TYPE;
}

/** Summary row for a submission */
export type SearchSummarySubmission = SearchSummaryTotal;

/** Summary row for a taxon */
export type SearchSummaryTaxon = SearchSummaryTotal;

/** Response from the search summary endpoint */
export interface SearchSummaryResponse {
  features: SearchSummaryFeature[];
  submissions: SearchSummarySubmission;
  taxonomy: SearchSummaryTaxon;
}

/** Request parameters for searching properties */
export interface ISearchPropertyFilters {
  /** Free-text search term for properties (e.g., 'weight') */
  keyword?: string;

  /** Optional feature types to narrow the property search (e.g., ['species_observation']) */
  feature_types?: string[];
}

/** Request parameters for searching local taxon records */
export interface ISearchTaxonFilters {
  /** Free-text search term for taxon scientific name, common name, code, or TSN */
  keyword?: string;
}

/**
 * Individual property result containing details and values grouped by type
 */
export interface SearchPropertyResult {
  feature_property_id: number;
  property_name: string;
  property_display_name: string;
  feature_property_type: SearchPropertyType;
  operators: ExpressionPredicateOperator[];
  relevancy_score: number;
}

export type SearchPropertyType =
  | 'string'
  | 'paragraph'
  | 'number'
  | 'boolean'
  | 'datetime'
  | 'taxon'
  | 'spatial'
  | 'code';

/**
 * Grouped property results organized by value type
 */
export interface GroupedPropertyResults {
  string: SearchPropertyResult[];
  paragraph: SearchPropertyResult[];
  number: SearchPropertyResult[];
  boolean: SearchPropertyResult[];
  datetime: SearchPropertyResult[];
  taxon: SearchPropertyResult[];
  spatial: SearchPropertyResult[];
  code: SearchPropertyResult[];
}

/**
 * Complete property search response with grouped results and pagination
 */
export interface SearchPropertyResponse {
  properties: GroupedPropertyResults;
  pagination: ApiPaginationResponseParams;
}

/** Complete local taxon search response */
export interface SearchTaxonResponse {
  taxonomy: SearchTaxonResult[];
  pagination: ApiPaginationResponseParams;
}
