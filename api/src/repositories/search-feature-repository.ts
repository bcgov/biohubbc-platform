import { Knex } from 'knex';
import { ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT } from '../constants/security';
import { getKnex } from '../database/db';
import { ApiValidationError } from '../errors/api-error';
import { CountResult } from '../models/count';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { SearchFeatureProperty } from '../models/feature-property';
import {
  NormalizedSubmissionUploadFeatureSearchFilters,
  SearchFeatureFilters,
  SearchFeatureSecurityContext
} from '../models/search';
import { SearchFeatureSort, type SearchFeatureQueryOptions } from '../models/search-feature-pagination';
import {
  SubmissionUploadFeatureType,
  SubmissionUploadFeatureTypeFilters,
  SubmissionUploadScope
} from '../models/submission-upload';
import { SearchFeatureResultWithRelevancy } from '../services/search-feature-service.interface';
import { ApiCursorPaginationOptions, ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import { buildDeniedEvidenceFeatureIdsQuery, dependencies as expressionEvaluation } from './expression-evaluation';
import {
  buildActiveSecurityCoverageQuery,
  buildCallerGrantsQuery,
  codePropertyValueJson,
  featureReferencePropertyValueJson,
  isEffectivelySecured,
  isSecurityAssignmentActive,
  isSubmissionFeatureCurrent,
  taxonPropertyValueJson
} from './sql-fragments';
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
    const options = this.getExpressionSearchQueryOptions(cursorPagination);
    const featureIds = buildSubmissionUploadFeatureIdsSubquery(
      submissionId,
      submissionUploadId,
      filters.expression ?? undefined,
      options
    );
    const query = knex
      .queryBuilder()
      // The features this upload's active assignments name, under rules and categories that are not ended, as one
      // bitmap. The walk stays inside the upload, and a feature is only ever in a bitmap of its own upload
      // (every assignment writer selects within one upload), so this upload's rows are all that can name an ancestor.
      // NULL when the upload has no such assignment: nothing is then secured.
      .withMaterialized(
        'upload_security_assigned',
        knex.raw(
          `SELECT rb_or_agg(assignment.assigned_feature_ids) AS feature_ids
          FROM submission_upload_security_assignment assignment
          JOIN security_rule sr ON sr.security_rule_id = assignment.security_rule_id AND sr.record_end_date IS NULL
          JOIN security_category sc ON sc.security_category_id = sr.security_category_id AND sc.record_end_date IS NULL
          WHERE assignment.submission_upload_id = ?::uuid
            AND ${isSecurityAssignmentActive('assignment')}`,
          [submissionUploadId]
        )
      )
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
      // Security is resolved per result row. Each ancestor step is keyed inside an OFFSET 0 fence, with the upload
      // boundary applied to the step's result, so a row costs a few index probes however large the upload and
      // however stale its statistics. Each ancestor is then tested against upload_security_assigned, the one bitmap
      // loaded for the whole query: no stored bitmap is read per row.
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
        SELECT CASE WHEN bool_or(ancestors.target_id = sf.submission_feature_id)
          THEN 'direct' ELSE 'inherited' END AS provenance
        FROM ancestors
        WHERE rb_contains((SELECT feature_ids FROM upload_security_assigned), ancestors.target_id)
        HAVING count(*) > 0
      ) security ON true`,
        [submissionUploadId]
      );
    this.applyExpressionSearchOrder(query, 'sf', options);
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
    const queryOptions = this.getExpressionSearchQueryOptions(cursorPagination);
    let searchUserId: number | null | undefined = null;
    if (securityContext.type === 'user') {
      searchUserId = securityContext.systemUserId;
    } else if (securityContext.type === 'unrestricted') {
      searchUserId = undefined;
    }
    // 'enclosing': the page statement built below declares active_security_coverage once, and the feature-ids
    // subquery reads that declaration instead of loading the coverage a second time.
    const featureIds = expressionEvaluation.buildSearchFeatureIdsSubquery(
      anchorFeatureType,
      expression,
      searchUserId,
      filters,
      queryOptions,
      'enclosing'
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
    expressionEvaluation.applySearchFeatureFilters(countQuery, 'matching_features.submission_feature_id', filters);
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
   * Implemented as a `LIMIT 1` probe. With an expression it starts from the expression's matches and tests each
   * against the denied bitmap; with none it starts from the denied ids and joins out to the candidates of the type.
   * Both report the same features:
   * - For authenticated users: true when any matched feature is covered by an active security assignment and its id
   *   is not in the caller's scope bitmap union. That is the set the visible-results filter (`isAccessibleToUser`)
   *   removes for security, read from the same two bitmaps. A caller holding a blanket grant (e.g. `urn:*:*:*`)
   *   over a feature secured before the scope's bitmap was refreshed may see a transient false-positive banner
   *   until the bitmap refresh runs; this is accepted so the probe stays consistent with the visible-results
   *   access filter (also bitmap-only).
   * - For anonymous users: true when any matched feature is covered (none are accessible).
   * - A current feature with no closure self-loop is hidden by the visible-results filter but is not reported here,
   *   as before: it is not a search candidate until its closure is built.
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

    // `denied` is the set the count estimates deny: active coverage, minus the caller's scope bitmap union for a
    // signed-in caller (anonymous: all of it). Coverage holds only features that had their closure self-loop when it
    // was computed, and the candidate must still have it, so a denied id is exactly a candidate the visible-results
    // filter (`isAccessibleToUser`) removes for being secured and not granted. The bitmaps are loaded once, in the
    // CTEs.
    const securityUserId = securityContext.type === 'user' ? securityContext.systemUserId : null;
    const probeQuery = knex
      .queryBuilder()
      .modify((query) => {
        if (securityUserId !== null) {
          query.withMaterialized('caller_grants', buildCallerGrantsQuery(knex, securityUserId));
        }
      })
      .withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex))
      .select(knex.raw('1'))
      .limit(1);

    if (expression) {
      // With an expression, start from its matches and test each against the denied bitmap, held as one row. The
      // probe stops at the first denied match, and its cost does not grow with the number of covered ids: turning
      // the bitmap into rows and joining them to the matches cost 0.7 s at 3.0M covered ids (measured for
      // SIMSBIOHUB-1223).
      //
      // The matches come unfiltered by access, but with every search-result eligibility check, which
      // `buildExpressionTargetIdsQuery` makes on each anchor: the anchor type, a current feature, and its closure
      // self-loop. They are not repeated here. Repeated as joins they change nothing in the result and let the
      // planner aggregate the whole closure first (511 ms against 1 ms for the same probe).
      //
      // An expression whose matches are mostly not denied still tests each match; one that matches nothing still
      // walks the anchors of the type, as the search itself does.
      probeQuery
        .withMaterialized('denied', buildDeniedEvidenceFeatureIdsQuery(knex, securityUserId))
        .from(
          expressionEvaluation
            .buildUnfilteredExpressionTreeFeatureIdsSubquery(anchorFeatureType, expression)
            .as('expression_matches')
        )
        .whereRaw('rb_contains((SELECT feature_ids FROM denied), expression_matches.submission_feature_id)');
      expressionEvaluation.applySearchFeatureFilters(probeQuery, 'expression_matches.submission_feature_id', filters);
    } else {
      // With no expression every current feature of the type matches, commonly millions of them unsecured. Start
      // from the denied ids instead and join out to the candidates, so the probe stops at the first one of the type.
      probeQuery
        .withMaterialized(
          'hidden',
          knex.raw('SELECT rb_iterate(denied.feature_ids) AS submission_feature_id FROM (?) AS denied', [
            buildDeniedEvidenceFeatureIdsQuery(knex, securityUserId)
          ])
        )
        .from('hidden')
        .join('submission_feature as sf', 'sf.submission_feature_id', 'hidden.submission_feature_id')
        .join('feature_type as ft', 'sf.feature_type_id', 'ft.feature_type_id')
        .where('ft.name', anchorFeatureType)
        .whereRaw(isSubmissionFeatureCurrent('sf'))
        .whereExists(
          knex('submission_feature_closure as sfc')
            .select(knex.raw('1'))
            .whereRaw('sfc.source_submission_feature_id = sf.submission_feature_id')
            .whereRaw('sfc.target_submission_feature_id = sf.submission_feature_id')
        );
      expressionEvaluation.applySearchFeatureFilters(probeQuery, 'sf.submission_feature_id', filters);
    }

    const response = await this.connection.knex(probeQuery);

    return response.rows.length > 0;
  }

  /**
   * Gets the property columns of the anchor feature type.
   *
   * Property definitions are type metadata, not search-result data. Keeping this query independent
   * of the expression prevents the full expression from being evaluated once per typed value table.
   * One column is returned per property ever assigned to the feature type, under any Blueprint at
   * any lifecycle, so every value hydrated below has a column whatever Blueprint it was stored
   * under. Retired definitions remain readable for previously indexed data. `allow_multiple` is true
   * when any assignment of the property allows several values; the order is the earliest assignment sort, then display name.
   *
   * @param {string} anchorFeatureType - Target feature type returned by the search
   * @return {Promise<SearchFeatureProperty[]>} Property columns of the anchor feature type.
   */
  async getFeatureTypeProperties(anchorFeatureType: string): Promise<SearchFeatureProperty[]> {
    const knex = getKnex();

    const query = knex('feature_type as ft')
      .select(
        'fp.feature_property_id',
        'fpt.feature_property_type_id',
        'fp.name',
        'fp.display_name',
        'fp.description',
        'fpt.name as type_name',
        'fp.calculated_value',
        knex.raw('BOOL_OR(bftp.allow_multiple) AS allow_multiple')
      )
      .join('blueprint_feature_type as bft', 'bft.feature_type_id', 'ft.feature_type_id')
      .join(
        'blueprint_feature_type_property as bftp',
        'bftp.blueprint_feature_type_id',
        'bft.blueprint_feature_type_id'
      )
      .join('feature_property as fp', 'fp.feature_property_id', 'bftp.feature_property_id')
      .join('feature_property_type as fpt', 'fpt.feature_property_type_id', 'fp.feature_property_type_id')
      .where('ft.name', anchorFeatureType)
      .groupBy(
        'fp.feature_property_id',
        'fpt.feature_property_type_id',
        'fp.name',
        'fp.display_name',
        'fp.description',
        'fpt.name',
        'fp.calculated_value'
      )
      .orderByRaw('MIN(bftp.sort) ASC NULLS LAST')
      .orderBy('fp.display_name', 'asc');
    const response = await this.connection.knex(query, SearchFeatureProperty);

    return response.rows;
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
   * @param {Knex.QueryBuilder} featureIds - Paginated subquery returning matching submission_feature_id values. It
   *   must not declare `active_security_coverage` itself (built with `'enclosing'`): this statement declares it.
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
    const propertiesJoin = this.buildTypedPropertiesLateralJoinSql(referenceScope);
    // active_security_coverage is declared here, once for the statement: is_secured and provenance read it out
    // here for every kind of caller, and the access filter inside the feature-ids subquery reads the same
    // declaration (a CTE is visible to every subquery of the statement that declares it). Downloads and the map's
    // feature set run the feature-ids subquery without this query around it, and there it declares its own.
    //
    // provenance says how a covered feature is secured: 'direct' when an active assignment names the feature itself,
    // 'inherited' when only an ancestor is named, NULL when no active assignment covers it. The features named by
    // active assignments are loaded once as active_security_assigned, so each row costs two in-memory bitmap tests
    // and no stored bitmap is probed per row. It reads the assignment table directly, with the same date
    // predicate as active coverage (isSecurityAssignmentActive).
    const finalQuery = knex
      .queryBuilder()
      .withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex))
      .withMaterialized(
        'active_security_assigned',
        knex.raw(
          `SELECT rb_or_agg(active_assignment.assigned_feature_ids) AS feature_ids
          FROM submission_upload_security_assignment active_assignment
          WHERE ${isSecurityAssignmentActive('active_assignment')}`
        )
      )
      .from(authorizedFeatures.as('authorized_features'))
      .select(
        'authorized_features.submission_feature_id',
        'authorized_features.parent_submission_feature_id',
        knex.raw(`CASE
          WHEN NOT COALESCE(rb_contains((SELECT feature_ids FROM active_security_coverage), authorized_features.submission_feature_id), false)
            THEN NULL
          WHEN COALESCE(rb_contains((SELECT feature_ids FROM active_security_assigned), authorized_features.submission_feature_id), false)
            THEN 'direct'
          ELSE 'inherited'
        END AS provenance`),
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

    this.applyExpressionSearchOrder(finalQuery, 'authorized_features', queryOptions);

    return finalQuery;
  }

  /**
   * Builds a lateral join that hydrates the public `properties` JSON object from indexed
   * typed property tables. Multiple rows for the same property, or properties configured
   * as allow_multiple, are surfaced as JSON arrays.
   *
   * Scalar-typed values are emitted as JSON scalars. Reference-typed values are emitted as
   * structured objects carrying a display `label` plus stable identifiers, built by the shared
   * `sql-fragments` builders so search rows and the feature-detail properties list agree:
   * - taxon: `{ taxon_id, tsn, rank, label }`
   * - code: `{ codeset_key, codeset_label, code_key, code_label, label }`
   * - feature: `{ urn, label }`
   *
   * @param {Knex.Raw} referenceScope Eligibility of referenced features for the owning workflow.
   * @return {Knex.Raw} Parameterized LEFT JOIN LATERAL SQL fragment
   */
  private buildTypedPropertiesLateralJoinSql(referenceScope: Knex.Raw): Knex.Raw {
    const knex = getKnex();
    return knex.raw(
      `
      LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(grouped_properties.name, grouped_properties.value ORDER BY grouped_properties.sort, grouped_properties.name) AS properties
        FROM (
          SELECT
            property_values.name,
            MIN(property_values.sort) AS sort,
            CASE
              WHEN BOOL_OR(property_values.allow_multiple) OR COUNT(*) > 1
                THEN jsonb_agg(property_values.value ORDER BY property_values.ordinal)
              ELSE (array_agg(property_values.value ORDER BY property_values.ordinal))[1]
            END AS value
          FROM (
            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_string_id AS ordinal,
              to_jsonb(p.value) AS value
            FROM submission_feature_property_string p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            JOIN feature_property_type fpt
              ON fpt.feature_property_type_id = fp.feature_property_type_id
             AND fpt.name IN ('string', 'number')
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_paragraph_id AS ordinal,
              to_jsonb(p.value) AS value
            FROM submission_feature_property_paragraph p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_number_id AS ordinal,
              to_jsonb(p.value) AS value
            FROM submission_feature_property_number p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_boolean_id AS ordinal,
              to_jsonb(p.value) AS value
            FROM submission_feature_property_boolean p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_timestamp_id AS ordinal,
              to_jsonb(
                CASE
                  WHEN p.date_value IS NOT NULL AND p.time_value IS NOT NULL
                    THEN to_char(p.date_value, 'YYYY-MM-DD') || 'T' || to_char(p.time_value, 'HH24:MI:SS')
                  WHEN p.date_value IS NOT NULL
                    THEN to_char(p.date_value, 'YYYY-MM-DD')
                  ELSE to_char(p.time_value, 'HH24:MI:SS')
                END
              ) AS value
            FROM submission_feature_property_timestamp p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_code_id AS ordinal,
              ${codePropertyValueJson('ccc', 'cs')} AS value
            FROM submission_feature_property_code p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            JOIN contributor_codeset_code ccc
              ON ccc.contributor_codeset_code_id = p.contributor_codeset_code_id
             AND ccc.record_end_date IS NULL
            JOIN contributor_codeset cs
              ON cs.contributor_codeset_id = ccc.contributor_codeset_id
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_taxon_id AS ordinal,
              ${taxonPropertyValueJson('t')} AS value
            FROM submission_feature_property_taxon p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            JOIN feature_property_type fpt
              ON fpt.feature_property_type_id = fp.feature_property_type_id
             AND fpt.name = 'taxon'
            JOIN taxon t
              ON t.taxon_id = p.taxon_id
             AND t.record_end_date IS NULL
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_geometry_id AS ordinal,
              public.ST_AsGeoJSON(p.value)::jsonb AS value
            FROM submission_feature_property_geometry p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_artifact_id AS ordinal,
              to_jsonb(a.object_key::text) AS value
            FROM submission_feature_property_artifact p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            JOIN artifact a ON a.artifact_id = p.artifact_id AND a.artifact_status = 'uploaded'
            WHERE p.submission_feature_id = authorized_features.submission_feature_id

            UNION ALL

            SELECT
              fp.name,
              bftp.sort,
              bftp.allow_multiple,
              p.submission_feature_property_feature_id AS ordinal,
              ${featureReferencePropertyValueJson('referenced_sf')} AS value
            FROM submission_feature_property_feature p
            JOIN blueprint_feature_type_property bftp
              ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
            JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            JOIN submission_feature referenced_sf
              ON referenced_sf.submission_feature_id = p.referenced_submission_feature_id
             AND ?
            WHERE p.submission_feature_id = authorized_features.submission_feature_id
          ) AS property_values
          GROUP BY property_values.name
        ) AS grouped_properties
      ) AS typed_properties ON true
    `,
      [referenceScope]
    );
  }

  /**
   * Applies stable SQL-side ordering for expression search results.
   *
   * @example
   * Sorting by `create_date DESC` adds `submission_feature_id DESC` as a deterministic tie-breaker. Sorting directly by
   * `submission_feature_id` adds no second order column because the primary key is already unique.
   *
   * @param {Knex.QueryBuilder} query - Search query
   * @param {string} tableAlias - Table alias used to qualify sortable columns.
   * @param {SearchFeatureQueryOptions} options - Cursor pagination and sort options
   * @return {Knex.QueryBuilder} Query with stable ordering applied
   */
  private applyExpressionSearchOrder(
    query: Knex.QueryBuilder,
    tableAlias: string,
    options: SearchFeatureQueryOptions
  ): Knex.QueryBuilder {
    query.orderBy(`${tableAlias}.${options.sort}`, options.order);

    if (options.sort !== 'submission_feature_id') {
      query.orderBy(`${tableAlias}.submission_feature_id`, options.order);
    }

    return query;
  }

  /**
   * Resolves the supported database sort and order for a feature search.
   *
   * Relevance currently has no variable score, so it uses stable feature-ID
   * ordering. Explicit ID and creation-date sorts retain their requested order.
   *
   * @example
   * An omitted sort or `relevancy_score` returns `{ sort: 'submission_feature_id', order: 'asc' }`.
   * `{ sort: 'create_date', order: 'desc' }` remains unchanged after validation.
   *
   * @param {ApiCursorPaginationOptions} [cursorPagination] - Requested cursor pagination and sorting
   * @return {{ sort: SearchFeatureSort; order: 'asc' | 'desc' }} Validated database sort definition
   */
  private getExpressionSearchSort(cursorPagination?: ApiCursorPaginationOptions): {
    sort: SearchFeatureSort;
    order: 'asc' | 'desc';
  } {
    if (!cursorPagination?.sort || cursorPagination.sort === 'relevancy_score') {
      return { sort: 'submission_feature_id', order: 'asc' };
    }

    const sort = SearchFeatureSort.safeParse(cursorPagination.sort);
    if (!sort.success) {
      throw new ApiValidationError('Unsupported search result sort field');
    }

    return {
      sort: sort.data,
      order: cursorPagination.order
    };
  }

  /**
   * Builds the normalized query options used to page the feature-ID subquery before hydration.
   *
   * The request boundary is already decoded and validated at the HTTP boundary. Only positional
   * values needed by the active sort are used to resume the query.
   *
   * @example
   * Input: `{ limit: 25, sort: 'create_date', order: 'desc', boundary }`
   * Output: `{ limit: 25, sort: 'create_date', order: 'desc', boundary }`
   *
   * Relevancy sorting is resolved earlier to stable feature-ID ordering because expression search currently has no
   * variable relevance score.
   *
   * @param {ApiCursorPaginationOptions} [cursorPagination] - Requested cursor pagination and sorting
   * @return {SearchFeatureQueryOptions} Database sort, boundary, and optional page limit
   */
  private getExpressionSearchQueryOptions(cursorPagination?: ApiCursorPaginationOptions): SearchFeatureQueryOptions {
    const sort = this.getExpressionSearchSort(cursorPagination);

    return {
      ...sort,
      ...(cursorPagination?.boundary && { boundary: cursorPagination.boundary }),
      ...(cursorPagination?.limit && { limit: cursorPagination.limit })
    };
  }
}
