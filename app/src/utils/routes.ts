import { MAX_INTEGER_ID } from 'constants/database';
import { FEATURE_TYPE_CONFIG, PRIORITY_FEATURE_TYPE } from 'constants/feature-type';
import { URL_PARAMS } from 'constants/query-params';
import { type SubmissionPropertyValuePathResolvers } from './routes.interface';

/**
 * Builds a search result URL for a feature type and optional query params.
 *
 * Use this whenever navigating to a feature-type search result page from search
 * tabs, preview list items, redirects, or other internal UI. It uses the feature
 * type name directly as the route segment and omits empty query values so
 * callers can pass partial param objects without producing blank URL parameters.
 *
 * @param {string} featureTypeName - Feature type name to place in the search URL path.
 * @param {Partial<Record<string, string | number | undefined>>} [params] - Optional query parameter values.
 * @returns {string} Search result URL for the feature type and supplied query parameters.
 */
export const buildSearchFeatureTypePath = (
  featureTypeName: string,
  params?: Partial<Record<string, string | number | undefined>>
): string => {
  const searchParams = new URLSearchParams();

  Object.entries(params ?? {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      searchParams.set(key, String(value));
    }
  });

  const queryString = searchParams.toString();
  const path = `/search/${featureTypeName}`;

  return queryString ? `${path}?${queryString}` : path;
};

/**
 * Builds the query string a search result page passes to the public feature pages it opens.
 *
 * The search page keeps its feature type in the path, so it is added to the query string for
 * `buildSearchReturnPath` to restore.
 *
 * @param {string} search - Query string of the search result page.
 * @param {string} [featureTypeName] - Feature type being searched, once resolved.
 * @returns {string} Query string (including the leading `?`), or an empty string when there are no parameters.
 */
export const buildFeatureSearchString = (search: string, featureTypeName?: string): string => {
  const searchParams = new URLSearchParams(search);
  searchParams.delete(URL_PARAMS.FEATURE_TYPE);

  if (featureTypeName) {
    searchParams.set(URL_PARAMS.FEATURE_TYPE, featureTypeName);
  }

  const queryString = searchParams.toString();

  return queryString ? `?${queryString}` : '';
};

/**
 * Builds the path from a public feature page back to the search it was opened from.
 *
 * Without an originating feature type, such as on a directly opened feature page, the path is the search root.
 *
 * @param {string} search - Query string of the feature page, built by `buildFeatureSearchString`.
 * @returns {string} Search path with the originating feature type and query.
 */
export const buildSearchReturnPath = (search: string): string => {
  const featureTypeName = new URLSearchParams(search).get(URL_PARAMS.FEATURE_TYPE) ?? '';

  return `${buildSearchFeatureTypePath(encodeURIComponent(featureTypeName))}${buildFeatureSearchString(search)}`;
};

/**
 * Resolves a route feature-type segment into page display metadata.
 *
 * Use this on search result pages after feature-type metadata has loaded. It
 * returns `null` for missing or unsupported route segments so callers can route
 * to the not-found page, and otherwise returns the normalized feature type name
 * plus the configured or API-provided page title.
 *
 * @param {string | undefined} route - Raw `:featureType` route parameter from the search URL.
 * @param {{ feature_type: { name: string; display_name: string } }[]} [availableFeatureTypes] - Feature types available from code metadata.
 * @returns {{ featureTypeName: string; title: string } | null} Search page route metadata, or null when the route is invalid.
 */
export const getSearchFeatureTypeRouteConfig = (
  route: string | undefined,
  availableFeatureTypes: { feature_type: { name: string; display_name: string } }[] = []
): { featureTypeName: string; title: string } | null => {
  const featureTypeName = route?.trim().toLowerCase();

  if (!featureTypeName) {
    return null;
  }

  const featureType = availableFeatureTypes.find((item) => item.feature_type.name === featureTypeName);

  if (!featureType) {
    return null;
  }

  const configuredLabel = FEATURE_TYPE_CONFIG[featureTypeName as PRIORITY_FEATURE_TYPE]?.label;

  return {
    featureTypeName,
    title: configuredLabel ?? featureType.feature_type.display_name
  };
};

/**
 * Parses a route parameter that identifies a record into its numeric id.
 *
 * Route parameters arrive as strings and may be absent or malformed, so a page resolves them here before handing
 * them to child components: anything that is not a positive integer up to the largest id a record can have yields
 * `null`, which the page treats as a missing record rather than passing a falsy value down the tree.
 *
 * @param {string | undefined} value - Raw route parameter value.
 * @returns {number | null} The parsed id, or `null` when the parameter does not identify a record.
 */
export const parseRouteId = (value: string | undefined): number | null => {
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }

  const id = Number(value);

  return id > 0 && id <= MAX_INTEGER_ID ? id : null;
};

/**
 * Builds the path of the taxon page for a taxon referenced from a submission's features.
 *
 * @param {string} basePath - Submission route base, e.g. `/portal/submission`.
 * @param {number} submissionId - Submission the referencing feature belongs to.
 * @param {number} taxonId - BioHub taxon identifier.
 * @param {string} [search=''] - Query string (including the leading `?`) to carry over, if any.
 * @returns {string} Taxon page path.
 */
export const buildSubmissionTaxonPath = (
  basePath: string,
  submissionId: number,
  taxonId: number,
  search = ''
): string => `${basePath}/${submissionId}/taxon/${taxonId}${search}`;

/**
 * Builds the path of the code page for a codeset code referenced from a submission's features.
 *
 * Codeset and code keys are contributor-supplied text, so each is URL-encoded as its own path segment.
 *
 * @param {string} basePath - Submission route base, e.g. `/portal/submission`.
 * @param {number} submissionId - Submission the referencing feature belongs to.
 * @param {string} codesetKey - Machine-readable key of the codeset.
 * @param {string} codeKey - Machine-readable key of the code within the codeset.
 * @param {string} [search=''] - Query string (including the leading `?`) to carry over, if any.
 * @returns {string} Code page path.
 */
export const buildSubmissionCodePath = (
  basePath: string,
  submissionId: number,
  codesetKey: string,
  codeKey: string,
  search = ''
): string =>
  `${basePath}/${submissionId}/code/${encodeURIComponent(codesetKey)}/${encodeURIComponent(codeKey)}${search}`;

/**
 * Builds the path of a submission feature's detail page.
 *
 * @param {string} basePath - Submission route base, e.g. `/portal/submission`.
 * @param {number} submissionId - Submission the feature belongs to.
 * @param {number} submissionFeatureId - The feature.
 * @param {string} [search=''] - Query string (including the leading `?`) to carry over, if any.
 * @returns {string} Feature detail page path.
 */
export const buildSubmissionFeaturePath = (
  basePath: string,
  submissionId: number,
  submissionFeatureId: number,
  search = ''
): string => `${basePath}/${submissionId}/feature/${submissionFeatureId}${search}`;

/**
 * Builds the path of a feature's public detail page, which is addressed by the feature alone.
 *
 * @param {number} submissionFeatureId - The feature.
 * @param {string} [search=''] - Query string (including the leading `?`) to carry over, if any.
 * @returns {string} Public feature detail page path.
 */
export const buildFeaturePath = (submissionFeatureId: number, search = ''): string =>
  `/feature/${submissionFeatureId}${search}`;

/**
 * Builds link target resolvers for submitted property values under a standard submission route base.
 *
 * @param {string} basePath - Submission route base, e.g. `/portal/submission`.
 * @param {string} [search=''] - Query string (including the leading `?`) to carry over, if any.
 * @returns {SubmissionPropertyValuePathResolvers} Link target resolvers for submitted property values.
 */
export const buildSubmissionPropertyValuePathResolvers = (
  basePath: string,
  search = ''
): SubmissionPropertyValuePathResolvers => ({
  getSubmissionTaxonPath: (submissionId, taxonId) => buildSubmissionTaxonPath(basePath, submissionId, taxonId, search),
  getSubmissionCodePath: (submissionId, codesetKey, codeKey) =>
    buildSubmissionCodePath(basePath, submissionId, codesetKey, codeKey, search),
  getSubmissionFeaturePath: (submissionId, submissionFeatureId) =>
    buildSubmissionFeaturePath(basePath, submissionId, submissionFeatureId, search)
});

/**
 * Builds link target resolvers for submitted property values shown on public pages, where a referenced feature links to
 * its public detail page rather than through its submission.
 *
 * @param {string} [search=''] - Query string (including the leading `?`) to carry over, if any.
 * @returns {SubmissionPropertyValuePathResolvers} Link target resolvers for submitted property values.
 */
export const buildPublicPropertyValuePathResolvers = (search = ''): SubmissionPropertyValuePathResolvers => ({
  ...buildSubmissionPropertyValuePathResolvers('/submission', search),
  getSubmissionFeaturePath: (_submissionId, submissionFeatureId) => buildFeaturePath(submissionFeatureId, search)
});

/**
 * Builds the path of a series' administrative page.
 *
 * @param {number} seriesId - The series.
 * @returns {string} Administrative series page path.
 */
export const buildAdminSeriesPath = (seriesId: number): string => `/admin/series/${seriesId}`;

/**
 * Builds the path of a series' Portal page.
 *
 * @param {number} seriesId - The series.
 * @returns {string} Portal series page path.
 */
export const buildPortalSeriesPath = (seriesId: number): string => `/portal/series/${seriesId}`;

/**
 * Builds the path of a series' public page.
 *
 * @param {number} seriesId - The series.
 * @returns {string} Public series page path.
 */
export const buildSeriesPath = (seriesId: number): string => `/series/${seriesId}`;
