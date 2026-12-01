import { Knex } from 'knex';
import { ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT } from '../constants/security';
import { getKnex } from '../database/db';
import { CountResult } from '../models/count';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import {
  NormalizedSubmissionUploadFeatureSearchFilters,
  SearchFeatureFilters,
  SearchFeatureSecurityContext
} from '../models/search';
import type { SearchFeatureQueryOptions } from '../models/search-feature-pagination';
import {
  SubmissionUploadFeatureType,
  SubmissionUploadFeatureTypeFilters,
  SubmissionUploadScope
} from '../models/submission-upload';
import { SearchFeatureResultWithRelevancy } from '../services/search-feature-service.interface';
import { ApiCursorPaginationOptions, ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import { dependencies as expressionEvaluation } from './expression-evaluation';
import { applySearchFeatureOrder, getSearchFeatureQueryOptions } from './search-feature-pagination-sql';
import { isAccessibleToUser, isEffectivelySecured, isSubmissionFeatureCurrent } from './sql-fragments';
import { buildTypedPropertiesLateralJoinSql } from './submission-feature-property-sql';
import { buildSubmissionUploadFeatureIdsSubquery } from './submission-upload-feature-search';

/**
 * Repository for searching submission features by expression-tree criteria.
 */
export class SearchFeatureRepository extends BaseRepository {
  /**
   * List one page of the feature types stored in an upload with the number of features of each, including ended and
   * unpublished rows.
   *
   * @param {SubmissionUploadScope} scope Submission and upload boundary.
   * @param {SubmissionUploadFeatureTypeFilters} filters Reconciliation outcome to count.
   * @param {ApiPaginationOptions} pagination Page size, offset and validated sort.
   * @returns {Promise<SubmissionUploadFeatureType[]>} One page of feature types, with stable ordering.
   */
  async listSubmissionUploadFeatureTypes(
    scope: SubmissionUploadScope,
    filters: SubmissionUploadFeatureTypeFilters,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionUploadFeatureType[]> {
    const knex = getKnex();
    const query = knex('submission_feature as sf')
      .join('feature_type as ft', 'ft.feature_type_id', 'sf.feature_type_id')
      .where('sf.submission_id', scope.submissionId)
      .where('sf.submission_upload_id', scope.submissionUploadId)
      .where('sf.reconciliation', filters.reconciliation)
      .select('ft.name as feature_type_name', knex.raw('count(*)::integer as count'))
      .groupBy('ft.name')
      .orderBy(pagination.sort ?? 'feature_type_name', pagination.order ?? 'asc')
      .orderBy('feature_type_name', 'asc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);

    const response = await this.connection.knex(query, SubmissionUploadFeatureType);
    return response.rows;
  }

  /**
   * Count the feature types stored in an upload, including those of ended and unpublished rows.
   *
   * @param {SubmissionUploadScope} scope Submission and upload boundary.
   * @param {SubmissionUploadFeatureTypeFilters} filters Reconciliation outcome to count.
   * @returns {Promise<number>} Number of feature types.
   */
  async countSubmissionUploadFeatureTypes(
    scope: SubmissionUploadScope,
    filters: SubmissionUploadFeatureTypeFilters
  ): Promise<number> {
    const knex = getKnex();
    const query = knex('submission_feature as sf')
      .select(knex.raw('count(distinct sf.feature_type_id)::integer as count'))
      .where('sf.submission_id', scope.submissionId)
      .where('sf.submission_upload_id', scope.submissionUploadId)
      .where('sf.reconciliation', filters.reconciliation);

    const response = await this.connection.knex(query, CountResult);
    return response.rows[0].count;
  }

  /**
   * Search an upload's features, whatever their lifecycle, and resolve security through upload-local parent ancestry.
   * Published closure is neither required nor consulted; properties are not hydrated.
   *
   * @param {number} submissionId Submission boundary.
   * @param {string} submissionUploadId Upload boundary.
   * @param {NormalizedSubmissionUploadFeatureSearchFilters} filters Normalized criteria; omitted or null expression matches all upload features.
   * @param {ApiCursorPaginationOptions} [cursorPagination] Cursor ordering and page limit.
   * @returns {Promise<SearchFeatureResultWithRelevancy[]>} Matching features with review-time security state.
   */
  async searchSubmissionUploadFeatures(
    submissionId: number,
    submissionUploadId: string,
    filters: NormalizedSubmissionUploadFeatureSearchFilters,
    cursorPagination?: ApiCursorPaginationOptions
  ): Promise<SearchFeatureResultWithRelevancy[]> {
    const knex = getKnex();
    const options = getSearchFeatureQueryOptions(cursorPagination);
    const featureIds = buildSubmissionUploadFeatureIdsSubquery(
      submissionId,
      submissionUploadId,
      filters.expression ?? undefined,
      options
    );
    const query = knex
      .from(featureIds.as('matches'))
      .join('submission_feature as sf', 'sf.submission_feature_id', 'matches.submission_feature_id')
      .join('feature_type as ft', 'ft.feature_type_id', 'sf.feature_type_id')
      .select(
        'sf.submission_feature_id',
        'sf.parent_submission_feature_id',
        'sf.submission_id',
        knex.raw('sf.uuid::text as uuid'),
        'sf.feature_type_id',
        'ft.name as feature_type_name',
        'sf.create_date',
        knex.raw('1.0 AS relevancy_score'),
        knex.raw("'{}'::jsonb AS properties"),
        'security.provenance',
        knex.raw('security.provenance IS NOT NULL AS is_secured')
      )
      // Security is resolved per result row. Each ancestor step and each assignment lookup is keyed inside an
      // OFFSET 0 fence, with the upload boundary applied to the step's result, so a row costs a few index probes
      // however large the upload and however stale its statistics.
      .joinRaw(
        `LEFT JOIN LATERAL (
        WITH RECURSIVE ancestors AS (
          SELECT sf.submission_feature_id AS target_id
          UNION
          SELECT parent.submission_feature_id
          FROM ancestors
          CROSS JOIN LATERAL (
            SELECT parent.submission_feature_id, parent.submission_upload_id
            FROM submission_feature child
            JOIN submission_feature parent ON parent.submission_feature_id = child.parent_submission_feature_id
            WHERE child.submission_feature_id = ancestors.target_id
            OFFSET 0
          ) parent
          WHERE parent.submission_upload_id = ?::uuid
        )
        SELECT CASE WHEN bool_or(assignment.submission_feature_id = sf.submission_feature_id)
          THEN 'direct' ELSE 'inherited' END AS provenance
        FROM ancestors
        CROSS JOIN LATERAL (
          SELECT sfs.submission_feature_id
          FROM submission_feature_security sfs
          JOIN security_rule sr ON sr.security_rule_id = sfs.security_rule_id AND sr.record_end_date IS NULL
          JOIN security_category sc ON sc.security_category_id = sr.security_category_id AND sc.record_end_date IS NULL
          WHERE sfs.submission_feature_id = ancestors.target_id
            AND sfs.record_effective_date <= now() AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
          OFFSET 0
        ) assignment
        HAVING count(*) > 0
      ) security ON true`,
        [submissionUploadId]
      );
    applySearchFeatureOrder(query, 'sf', options);
    const response = await this.connection.knex(query, SearchFeatureResultWithRelevancy);
    return response.rows;
  }

  /**
   * Count review-upload matches without depending on published closure or public visibility.
   * @param {number} submissionId Submission boundary.
   * @param {string} submissionUploadId Upload boundary.
   * @param {NormalizedSubmissionUploadFeatureSearchFilters} filters Normalized criteria; omitted or null expression matches all upload features.
   * @returns {Promise<number>} Matching upload feature count.
   */
  async countSubmissionUploadFeatures(
    submissionId: number,
    submissionUploadId: string,
    filters: NormalizedSubmissionUploadFeatureSearchFilters
  ): Promise<number> {
    const knex = getKnex();
    const featureIds = buildSubmissionUploadFeatureIdsSubquery(
      submissionId,
      submissionUploadId,
      filters.expression ?? undefined
    );
    const query = knex.from(featureIds.as('matches')).select(knex.raw('count(*)::integer AS count'));
    const response = await this.connection.knex(query, CountResult);
    return response.rows[0].count;
  }

  /**
   * Searches for submission features matching the provided expression tree.
   *
   * @param {string | null} anchorFeatureType - Target feature type returned by the search
   * @param {NormalizedExpressionTree | null} expression - Optional validated and optimized expression criteria
   * @param {ApiCursorPaginationOptions} [cursorPagination] - Optional cursor-pagination options
   * @param {SearchFeatureSecurityContext} [securityContext] - Caller identity and access mode; defaults to anonymous
   * @param {SearchFeatureFilters} [filters] Submission/upload scope.
   * @return {Promise<SearchFeatureResultWithRelevancy[]>} Ordered, accessible feature rows
   */
  async searchFeaturesByExpressionTree(
    anchorFeatureType: string | null,
    expression: NormalizedExpressionTree | null,
    cursorPagination?: ApiCursorPaginationOptions,
    securityContext: SearchFeatureSecurityContext = ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT,
    filters?: SearchFeatureFilters
  ): Promise<SearchFeatureResultWithRelevancy[]> {
    const knex = getKnex();
    const queryOptions = getSearchFeatureQueryOptions(cursorPagination);
    let searchUserId: number | null | undefined = null;
    if (securityContext.type === 'user') {
      searchUserId = securityContext.systemUserId;
    } else if (securityContext.type === 'unrestricted') {
      searchUserId = undefined;
    }
    const featureIds = expression
      ? expressionEvaluation.buildExpressionTreeFeatureIdsSubquery(
          anchorFeatureType,
          expression,
          searchUserId,
          queryOptions
        )
      : expressionEvaluation.buildBroadFeatureTypeSubquery(anchorFeatureType, searchUserId, queryOptions);

    this.applySearchFilters(
      featureIds,
      expression ? 'anchor_sf.submission_feature_id' : 'sf.submission_feature_id',
      filters
    );
    const query = this.buildExpressionTreeSearchQuery(knex, anchorFeatureType, featureIds, queryOptions);

    const response = await this.connection.knex(query, SearchFeatureResultWithRelevancy);

    return response.rows;
  }

  /**
   * Counts matching anchor features.
   *
   * @param {string} anchorFeatureType - Target feature type returned by the search.
   * @param {NormalizedExpressionTree | null} expression - Validated criteria, or null for all features in scope.
   * @param {SearchFeatureSecurityContext} [securityContext] - Caller identity and access mode; defaults to anonymous.
   * @param {SearchFeatureFilters} [filters] Submission/upload scope.
   * @return {Promise<number>} Matching feature count.
   */
  async countFeaturesByExpressionTree(
    anchorFeatureType: string,
    expression: NormalizedExpressionTree | null,
    securityContext: SearchFeatureSecurityContext = ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT,
    filters?: SearchFeatureFilters
  ): Promise<number> {
    const knex = getKnex();
    let featureIds: Knex.QueryBuilder;
    if (securityContext.type === 'unrestricted') {
      featureIds = expression
        ? expressionEvaluation.buildExpressionTreeFeatureIdsSubquery(anchorFeatureType, expression, undefined)
        : expressionEvaluation.buildBroadFeatureTypeSubquery(anchorFeatureType, undefined);
    } else {
      const searchUserId = securityContext.type === 'user' ? securityContext.systemUserId : null;
      featureIds = expression
        ? expressionEvaluation.buildExpressionTreeCountFeatureIdsSubquery(anchorFeatureType, expression, searchUserId)
        : expressionEvaluation.buildBroadFeatureTypeCountSubquery(anchorFeatureType, searchUserId);
    }
    const countQuery = knex.from(featureIds.as('matching_features')).select(knex.raw('count(*)::integer as count'));
    this.applySearchFilters(countQuery, 'matching_features.submission_feature_id', filters);
    const response = await this.connection.knex(countQuery, CountResult);

    return response.rows[0]?.count ?? 0;
  }

  /**
   * Checks whether the expression matched secured features that are not visible to the caller.
   *
   * This is the source of the `has_inaccessible_secured_features` flag. It is a sibling of the visible search
   * query that reuses the same expression criteria and feature-type filter, but deliberately does NOT
   * apply the caller access filter before checking for inaccessible secured matches — otherwise the
   * very features we want to detect would already be removed.
   *
   * Implemented as an `EXISTS`/`LIMIT 1` probe over the unhydrated candidate set:
   * - For authenticated users: true when any matched feature is effectively secured and NOT accessible
   *   to the caller via the anchor-based read path (`isAccessibleToUser`). A caller holding a blanket
   *   grant (e.g. `urn:*:*:*`) over a feature secured before anchor recomputation ran may see a
   *   transient false-positive banner until anchors catch up (a short window, ~10s); this is accepted
   *   so the probe stays consistent with the visible-results access filter (also anchor-only).
   * - For anonymous users: true when any matched feature is effectively secured (none are accessible).
   *
   * No feature data is selected — only the boolean is returned, so no hidden secured rows are exposed.
   *
   * @param {string} anchorFeatureType - Target feature type returned by the search
   * @param {NormalizedExpressionTree | null} expression - Validated criteria, or null for all features in scope
   * @param {SearchFeatureSecurityContext} [securityContext] - Caller identity and access mode; defaults to anonymous.
   * @param {SearchFeatureFilters} [filters] Submission/upload scope.
   * @return {Promise<boolean>} True if matching secured features exist that the caller cannot access
   */
  async hasInaccessibleSecuredFeaturesByExpressionTree(
    anchorFeatureType: string,
    expression: NormalizedExpressionTree | null,
    securityContext: SearchFeatureSecurityContext = ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT,
    filters?: SearchFeatureFilters
  ): Promise<boolean> {
    if (securityContext.type === 'unrestricted') {
      return false;
    }
    const knex = getKnex();

    const expressionFeatureIds = expression
      ? expressionEvaluation.buildUnfilteredExpressionTreeFeatureIdsSubquery(anchorFeatureType, expression)
      : null;

    // Start from the tiny active-security set and project through closure to matching candidates. Broad
    // searches commonly have millions of unsecured matches; scanning all of them just to prove the
    // hidden-secured banner is false is the wrong direction.
    const existsQuery = knex('submission_feature_security as sfs')
      .select(knex.raw('1'))
      .join('submission_feature_closure as ancestry', (join) => {
        join
          .on('ancestry.target_submission_feature_id', '=', 'sfs.submission_feature_id')
          .andOn('ancestry.is_ancestor', '=', knex.raw('true'));
      })
      .join('submission_feature as sf', 'sf.submission_feature_id', 'ancestry.source_submission_feature_id')
      .join('feature_type as ft', 'sf.feature_type_id', 'ft.feature_type_id')
      .where('ft.name', anchorFeatureType)
      .whereRaw(isSubmissionFeatureCurrent('sf'))
      .whereRaw('sfs.record_effective_date <= now()')
      .where((activeSecurity) => {
        activeSecurity.whereNull('sfs.record_end_date').orWhereRaw('now() < sfs.record_end_date');
      })
      .whereExists(
        knex('submission_feature_closure as sfc')
          .select(knex.raw('1'))
          .whereRaw('sfc.source_submission_feature_id = sf.submission_feature_id')
          .whereRaw('sfc.target_submission_feature_id = sf.submission_feature_id')
      )
      .limit(1);

    this.applySearchFilters(existsQuery, 'sf.submission_feature_id', filters);

    if (expressionFeatureIds) {
      existsQuery.join(expressionFeatureIds.clone().as('expression_matches'), function () {
        this.on('expression_matches.submission_feature_id', '=', 'sf.submission_feature_id');
      });
    }

    // Authenticated: a secured match is hidden when the caller cannot access it. Reuses the shared
    // isAccessibleToUser check (anchor-based, identical to the visible-results access filter) so the
    // banner stays consistent with which rows are actually shown. The candidate is already effectively
    // secured here, so isAccessibleToUser short-circuits to its team-scope-anchor branch.
    // Anonymous context: every secured match is hidden.
    if (securityContext.type === 'user') {
      existsQuery.whereRaw(`NOT ${isAccessibleToUser('sf.submission_feature_id')}`, [securityContext.systemUserId]);
    }

    const response = await this.connection.knex(existsQuery);

    return response.rows.length > 0;
  }

  /**
   * Constrain shared search candidates before pagination.
   * @param {Knex.QueryBuilder} query Candidate query.
   * @param {string} featureIdColumn Qualified feature identifier.
   * @param {SearchFeatureFilters} [filters] Submission/upload scope.
   * @returns {void}
   */
  private applySearchFilters(query: Knex.QueryBuilder, featureIdColumn: string, filters?: SearchFeatureFilters): void {
    if (!filters) {
      return;
    }
    const knex = getKnex();

    const scopedFeatures = knex('submission_feature').select('submission_feature_id');
    if (filters.submissionIds?.length) {
      scopedFeatures
        .whereIn('submission_id', filters.submissionIds)
        .whereExists(
          knex('submission_feature_closure as scope_closure')
            .select(knex.raw('1'))
            .whereRaw('scope_closure.source_submission_feature_id = submission_feature.submission_feature_id')
            .whereRaw('scope_closure.target_submission_feature_id = submission_feature.submission_feature_id')
        );
    }
    if (filters.submissionUploadIds?.length) {
      scopedFeatures.whereIn('submission_upload_id', filters.submissionUploadIds).whereNull('record_end_date');
    }
    query.whereIn(featureIdColumn, scopedFeatures);
  }

  /**
   * Builds the hydrated expression-tree search projection.
   *
   * Hydrates anchor-type feature rows scoped (when provided) by a precomputed expression-tree
   * subquery from `expression-evaluation.buildExpressionTreeFeatureIdsSubquery`.
   * Feature properties are hydrated from typed property tables rather than
   * `submission_feature.data`, which remains ingestion source JSON only.
   * Applies expression/closure/security filters before pagination, then hydrates the typed property
   * JSON only for the authorized page of features.
   *
   * @param {Knex} knex - Knex instance
   * @param {string | null} anchorFeatureType - Route anchor/result feature type
   * @param {Knex.QueryBuilder} featureIds - Paginated subquery returning matching submission_feature_id values.
   * @param {SearchFeatureQueryOptions} queryOptions - Applied cursor pagination and sort options
   * @return {Knex.QueryBuilder} Knex query builder with security filter applied
   */
  private buildExpressionTreeSearchQuery(
    knex: Knex,
    anchorFeatureType: string | null,
    featureIds: Knex.QueryBuilder,
    queryOptions: SearchFeatureQueryOptions
  ): Knex.QueryBuilder {
    const authorizedFeatures = knex
      .from(featureIds.clone().as('expression_matches'))
      .join('submission_feature as sf', 'sf.submission_feature_id', 'expression_matches.submission_feature_id');

    authorizedFeatures
      .select(
        'sf.submission_feature_id',
        'sf.parent_submission_feature_id',
        'sf.submission_id',
        knex.raw('sf.uuid::text as uuid'),
        'sf.feature_type_id',
        'ft.name as feature_type_name',
        'sf.create_date',
        knex.raw('1.0 as relevancy_score')
      )
      .join('feature_type as ft', 'sf.feature_type_id', 'ft.feature_type_id')
      .modify((query) => {
        if (anchorFeatureType !== null) {
          query.where('ft.name', anchorFeatureType);
        }
      });

    const referenceScope = knex.raw(isSubmissionFeatureCurrent('referenced_sf'));
    const propertiesJoin = buildTypedPropertiesLateralJoinSql('authorized_features', referenceScope);
    const finalQuery = knex
      .from(authorizedFeatures.as('authorized_features'))
      .select(
        'authorized_features.submission_feature_id',
        'authorized_features.parent_submission_feature_id',
        knex.raw(`(SELECT CASE WHEN bool_or(sfs.submission_feature_id = authorized_features.submission_feature_id)
          THEN 'direct' ELSE 'inherited' END
          FROM submission_feature_closure c JOIN submission_feature_security sfs
            ON sfs.submission_feature_id = c.target_submission_feature_id
          WHERE c.source_submission_feature_id = authorized_features.submission_feature_id AND c.is_ancestor
            AND sfs.record_effective_date <= now()
            AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
          HAVING count(*) > 0) AS provenance`),
        'authorized_features.submission_id',
        'authorized_features.uuid',
        'authorized_features.feature_type_id',
        'authorized_features.feature_type_name',
        knex.raw(`COALESCE(typed_properties.properties, '{}'::jsonb) as properties`),
        knex.raw(`${isEffectivelySecured('authorized_features.submission_feature_id')} AS is_secured`),
        'authorized_features.relevancy_score',
        'authorized_features.create_date'
      )
      .joinRaw('?', [propertiesJoin]);

    applySearchFeatureOrder(finalQuery, 'authorized_features', queryOptions);

    return finalQuery;
  }
}
