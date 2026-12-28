import { Knex } from 'knex';
import { getKnex } from '../database/db';
import { NormalizedExpressionTree, NormalizedExpressionTreeClause } from '../models/expression-tree-internal';
import type { SearchFeatureFilters } from '../models/search';
import type { SearchFeatureQueryOptions } from '../models/search-feature-pagination';
import { hasCompatiblePredicates } from '../utils/expression-optimization';
import {
  applyEvidenceFilters,
  applyPropertyReferenceLifecycleFilters,
  buildPredicateAssignmentIdsQuery,
  getEvidencePredicates,
  getPredicateTableConfig,
  getScalarPredicateValues,
  isAndEqualityExpression
} from './expression-predicate-sql';
import { applySearchQueryOptions } from './search-feature-pagination-sql';
import {
  buildActiveSecurityCoverageQuery,
  buildCallerGrantsQuery,
  buildSecurityFilter,
  isSubmissionFeatureCurrent
} from './sql-fragments';

/**
 * Pure SQL builders that compile an expression tree into Knex
 * subqueries returning matching submission_feature_id values for an anchor
 * feature type.
 *
 * The evaluator starts from closure-eligible anchor features and compiles the
 * expression tree directly into nested SQL AND/OR groups. Every predicate is a
 * correlated EXISTS probe over its typed property table. Same-type evidence
 * must be the anchor row itself; different-type evidence may be connected
 * through `submission_feature_closure` in either direction. The evaluator does
 * not recursively walk content edges.
 *
 * Read-time evaluator shared by the search wrapper (POST /api/search/feature)
 * and the download pipeline (POST /api/download). Both paths consume the same
 * emitted SQL, so a single substrate keeps semantics — including security
 * filtering — identical across both consumers.
 *
 * Inputs are assumed to be validated and optimized before reaching this module.
 * These functions only translate the explicit optimized representation into SQL.
 *
 * Shape parallels `sql-fragments.ts`: stateless module functions that emit
 * knex QueryBuilders without ever executing SQL or holding a connection.
 */

// Where the `active_security_coverage` CTE that a feature-id query's access filter reads is declared.
//
// - `'own'` (the default): the query declares it itself, so it is complete whether it runs alone or as a subquery.
//   Downloads and the map's feature set run it this way.
// - `'enclosing'`: the statement the query is nested in declares it, and the query reads that one. A CTE is visible
//   to every subquery of the statement that declares it, so the coverage is loaded once for the whole statement. The
//   query still reads the CTE: run alone, or nested in a statement that forgot to declare it, it fails with "relation
//   active_security_coverage does not exist" and returns nothing.

/**
 * Build a Knex subquery that returns submission_feature_id rows matching the
 * given expression tree, scoped to the anchor feature type — without executing.
 * The security filter is applied for a user id or `null`; `undefined` applies no
 * access filter (see `systemUserId`).
 *
 * Used by:
 * - `SearchFeatureRepository.searchFeaturesByExpressionTree(...)` to drive the
 *   hydrated search projection.
 * - The download pipeline to compose the resolved feature set as a SQL
 *   subquery inside a streaming cursor (no JS array round-trip for large ID
 *   sets).
 *
 * @param {string | null} anchorFeatureType - Result type; null searches all published types for wildcard policy screening.
 * @param {NormalizedExpressionTree} expression - Expression tree criteria
 * @param {number | null | undefined} systemUserId - Security context: a user id, `null` (anonymous, public
 *   only), or `undefined` for no access filter, used for internal admin reads and for a data release, which is held
 *   behind a system administrator's decision.
 * @param {SearchFeatureQueryOptions} [options] - Optional anchor ordering and pagination
 * @param {'own' | 'enclosing'} [coverage='own'] - Where `active_security_coverage` is declared.
 * @return {Knex.QueryBuilder} Unexecuted subquery returning submission_feature_id rows
 */
export function buildExpressionTreeFeatureIdsSubquery(
  anchorFeatureType: string | null,
  expression: NormalizedExpressionTree,
  systemUserId: number | null | undefined,
  options?: SearchFeatureQueryOptions,
  coverage: 'own' | 'enclosing' = 'own'
): Knex.QueryBuilder {
  const knex = getKnex();
  return buildExpressionTargetIdsQuery(anchorFeatureType, expression, knex, systemUserId, options, coverage);
}

/**
 * Build a Knex subquery that returns every closure-eligible submission_feature_id for the given
 * feature type — the broad, no-expression-filter projection used when a policy statement
 * carries no expression link.
 *
 * Counterpart to `buildExpressionTreeFeatureIdsSubquery` for the broad path. The
 * security filter is applied for a user id or `null`; `undefined` applies no access
 * filter (see `systemUserId`).
 *
 * @param {string | null} featureTypeName - Result type; null searches all published types for wildcard policy screening.
 * @param {number | null | undefined} systemUserId - Security context: a user id, `null` (anonymous, public
 *   only), or `undefined` for no access filter, used for internal admin reads and for a data release, which is held
 *   behind a system administrator's decision.
 * @param {SearchFeatureQueryOptions} [options] - Optional search ordering and page limit.
 * @param {'own' | 'enclosing'} [coverage='own'] - Where `active_security_coverage` is declared.
 * @return {Knex.QueryBuilder} Unexecuted subquery returning submission_feature_id rows.
 */
export function buildBroadFeatureTypeSubquery(
  featureTypeName: string | null,
  systemUserId: number | null | undefined,
  options?: SearchFeatureQueryOptions,
  coverage: 'own' | 'enclosing' = 'own'
): Knex.QueryBuilder {
  const knex = getKnex();
  let query = knex('submission_feature as sf')
    .select('sf.submission_feature_id')
    .whereRaw(isSubmissionFeatureCurrent('sf'));

  // A limited search must start from the type/order index. A semi-join lets a bad closure-row
  // estimate drive the plan from every self-loop before applying a sparse feature type. Unpaginated
  // exports retain the set-oriented semi-join because they necessarily consume the complete set.
  if (options?.limit) {
    const featureTypeId = knex('feature_type as ft')
      .select('ft.feature_type_id')
      .modify((query) => {
        if (featureTypeName !== null) {
          query.where('ft.name', featureTypeName);
        }
      });

    query = query.where('sf.feature_type_id', featureTypeName === null ? 'in' : '=', featureTypeId).whereRaw(
      `(
          SELECT true
          FROM submission_feature_closure sfc
          WHERE sfc.source_submission_feature_id = sf.submission_feature_id
            AND sfc.target_submission_feature_id = sf.submission_feature_id
          LIMIT 1
        ) IS TRUE`
    );
  } else {
    query = query
      .join('feature_type as ft', 'sf.feature_type_id', 'ft.feature_type_id')
      .modify((query) => {
        if (featureTypeName !== null) {
          query.where('ft.name', featureTypeName);
        }
      })
      .whereExists(
        knex('submission_feature_closure as sfc')
          .select(knex.raw('1'))
          .whereRaw('sfc.source_submission_feature_id = sf.submission_feature_id')
          .whereRaw('sfc.target_submission_feature_id = sf.submission_feature_id')
      );
  }

  // The filter reads caller_grants for a signed-in caller and active_security_coverage for every filtered caller.
  // Both are declared here, on the query that owns the filter, so it is complete whether it runs alone or nested;
  // unless the caller says the enclosing statement declares the coverage, which is then loaded once for both.
  const securityFilter = buildSecurityFilter(knex, systemUserId, 'sf.submission_feature_id');
  if (systemUserId) {
    query = query.withMaterialized('caller_grants', buildCallerGrantsQuery(knex, systemUserId));
  }
  if (securityFilter) {
    if (coverage === 'own') {
      query = query.withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex));
    }
    query = query.whereRaw(securityFilter);
  }

  applySearchQueryOptions(query, 'sf', options);

  return query;
}

/**
 * The id parts of a policy statement's URN, as stored. Each is cast to an integer in the query, as the
 * `security_scope` URN validation trigger casts it, so the query reads an id exactly as the check that accepted it
 * did.
 */
export interface UrnScope {
  /** Submission the features belong to; `null` for any submission. */
  submissionId: string | null;
  /** The one feature selected; `null` for any feature. */
  submissionFeatureId: string | null;
}

/**
 * Build a Knex subquery that returns every closure-eligible submission_feature_id a policy statement's URN covers:
 * the features of the given feature type, in one submission when the URN names one, and the one feature when the
 * URN names one. The security filter is applied for the given user.
 *
 * The broad projection of `buildBroadFeatureTypeSubquery`, limited by the URN. The submission and feature predicates
 * sit inside the projection so the scan starts from the submission's features (`submission_feature_idx1`) or the
 * feature's row rather than the whole feature type.
 *
 * @param {string} featureTypeName - Result type.
 * @param {UrnScope} urnScope - The URN's id parts as stored.
 * @param {number | null | undefined} systemUserId - Security context: a user id, `null` (anonymous, only unsecured
 *   features), or `undefined` for no access filter.
 * @return {Knex.QueryBuilder} Unexecuted subquery returning submission_feature_id rows.
 */
export function buildUrnFeatureTypeSubquery(
  featureTypeName: string,
  urnScope: UrnScope,
  systemUserId: number | null | undefined
): Knex.QueryBuilder {
  const query = buildBroadFeatureTypeSubquery(featureTypeName, systemUserId);

  if (urnScope.submissionId !== null) {
    query.whereRaw('?? = ?::integer', ['sf.submission_id', urnScope.submissionId]);
  }
  if (urnScope.submissionFeatureId !== null) {
    query.whereRaw('?? = ?::integer', ['sf.submission_feature_id', urnScope.submissionFeatureId]);
  }

  return query;
}

/**
 * Build a Knex subquery that returns the submission_feature_id rows matching the given expression tree among the
 * features a policy statement's URN covers: the anchor feature type, in one submission when the URN names one, and
 * the one feature when the URN names one. The security filter is applied for the given user.
 *
 * The projection of `buildExpressionTreeFeatureIdsSubquery`, limited by the URN. The submission and feature
 * predicates sit on the anchor relation, so the expression is evaluated only for the features the URN covers.
 *
 * @param {string} anchorFeatureType - Result type.
 * @param {NormalizedExpressionTree} expression - Expression tree criteria.
 * @param {UrnScope} urnScope - The URN's id parts as stored.
 * @param {number | null | undefined} systemUserId - Security context: a user id, `null` (anonymous, only unsecured
 *   features), or `undefined` for no access filter.
 * @return {Knex.QueryBuilder} Unexecuted subquery returning submission_feature_id rows.
 */
export function buildUrnExpressionTreeFeatureIdsSubquery(
  anchorFeatureType: string,
  expression: NormalizedExpressionTree,
  urnScope: UrnScope,
  systemUserId: number | null | undefined
): Knex.QueryBuilder {
  const knex = getKnex();
  const query = buildExpressionTargetIdsQuery(anchorFeatureType, expression, knex, systemUserId);

  if (urnScope.submissionId !== null) {
    query.whereRaw('?? = ?::integer', ['anchor_sf.submission_id', urnScope.submissionId]);
  }
  if (urnScope.submissionFeatureId !== null) {
    query.whereRaw('?? = ?::integer', ['anchor_sf.submission_feature_id', urnScope.submissionFeatureId]);
  }

  return query;
}

/**
 * Build a Knex subquery that returns the submission_feature_id of every feature a search shows its caller: the
 * expression's matches, or every visible current feature of the type when there is no expression, limited to the
 * submission or upload scope.
 *
 * The feature search list and the map's feature set (`MartinContextService`) both resolve their features here, so
 * the map draws exactly what the list returns for the same caller, feature type, expression and scope.
 *
 * @param {string | null} anchorFeatureType - Result type; null searches all published types for wildcard policy screening.
 * @param {(NormalizedExpressionTree | null)} expression - Validated and optimized criteria, or null for all features in scope.
 * @param {number | null | undefined} systemUserId - Security context (null = anonymous, undefined = unrestricted).
 * @param {SearchFeatureFilters} [filters] - Submission/upload scope.
 * @param {SearchFeatureQueryOptions} [options] - Optional anchor ordering and pagination.
 * @param {'own' | 'enclosing'} [coverage='own'] - Where `active_security_coverage` is declared. The
 *   search page passes `'enclosing'`: its statement declares the CTE once, for this subquery and for its own columns.
 * @return {Knex.QueryBuilder} Unexecuted subquery returning submission_feature_id rows.
 */
export function buildSearchFeatureIdsSubquery(
  anchorFeatureType: string | null,
  expression: NormalizedExpressionTree | null,
  systemUserId: number | null | undefined,
  filters?: SearchFeatureFilters,
  options?: SearchFeatureQueryOptions,
  coverage: 'own' | 'enclosing' = 'own'
): Knex.QueryBuilder {
  const featureIds = expression
    ? dependencies.buildExpressionTreeFeatureIdsSubquery(anchorFeatureType, expression, systemUserId, options, coverage)
    : dependencies.buildBroadFeatureTypeSubquery(anchorFeatureType, systemUserId, options, coverage);

  applySearchFeatureFilters(
    featureIds,
    expression ? 'anchor_sf.submission_feature_id' : 'sf.submission_feature_id',
    filters
  );

  return featureIds;
}

/**
 * Limit a search's candidate features to a submission or upload scope, before pagination.
 *
 * A submission scope keeps the scope's current features (those with a closure self-loop); an upload scope keeps the
 * upload's features that are not end-dated. Without a submission or upload id the query is left unchanged.
 *
 * @param {Knex.QueryBuilder} query - Candidate query, modified in place.
 * @param {string} featureIdColumn - Qualified feature identifier column of `query`.
 * @param {SearchFeatureFilters} [filters] - Submission/upload scope.
 * @return {void}
 */
export function applySearchFeatureFilters(
  query: Knex.QueryBuilder,
  featureIdColumn: string,
  filters?: SearchFeatureFilters
): void {
  if (!filters || (!filters.submissionIds?.length && !filters.submissionUploadIds?.length)) {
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
 * Builds the current feature IDs used by the broad estimate path.
 *
 * Unlike the paginated broad search, this query resolves security as one denied set (active coverage minus the
 * caller's grants) and tests each id against it, instead of evaluating the canonical access predicate for every
 * matching feature.
 * It deliberately omits closure self-loop readiness, matching the expression estimate's tolerance
 * for an asynchronously rebuilding closure while avoiding millions of point probes.
 *
 * @param {string} featureTypeName - Feature type to count.
 * @param {number | null} systemUserId - Security context (null = anonymous).
 * @return {Knex.QueryBuilder} Unexecuted query returning visible feature IDs.
 */
export function buildBroadFeatureTypeCountSubquery(
  featureTypeName: string,
  systemUserId: number | null
): Knex.QueryBuilder {
  const knex = getKnex();
  const denied = buildDeniedEvidenceFeatureIdsQuery(knex, systemUserId);

  // `denied` reads caller_grants and active_security_coverage, so both are declared first.
  return knex
    .queryBuilder()
    .modify((query) => {
      if (systemUserId !== null) {
        query.withMaterialized('caller_grants', buildCallerGrantsQuery(knex, systemUserId));
      }
    })
    .withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex))
    .withMaterialized('denied', denied)
    .from('submission_feature as sf')
    .select('sf.submission_feature_id')
    .join('feature_type as ft', 'ft.feature_type_id', 'sf.feature_type_id')
    .where('ft.name', featureTypeName)
    .whereRaw(isSubmissionFeatureCurrent('sf'))
    .whereRaw(isNotDeniedEvidence('sf.submission_feature_id'));
}

/**
 * Build a Knex subquery that returns submission_feature_id rows matching the given
 * expression tree, scoped to the anchor feature type, WITHOUT any security/access filtering.
 *
 * This is the expression-matched candidate set *before* the caller access filter is applied.
 * It exists solely to detect whether a search matched secured features the caller cannot see
 * (`has_inaccessible_secured_features`) — it must never be used to return feature rows to a caller,
 * because it does not exclude inaccessible secured features.
 *
 * Routes through the same `buildExpressionTargetIdsQuery` substrate as the filtered variant, but
 * passes `systemUserId = undefined` so `buildSecurityFilter` returns `null` at every layer (both
 * the evidence-level and target-level filters), leaving the candidate set unfiltered.
 *
 * @param {string} anchorFeatureType - Published result feature type.
 * @param {NormalizedExpressionTree} expression - Expression tree criteria
 * @return {Knex.QueryBuilder} Unexecuted subquery returning submission_feature_id rows, no security filter applied
 */
export function buildUnfilteredExpressionTreeFeatureIdsSubquery(
  anchorFeatureType: string,
  expression: NormalizedExpressionTree
): Knex.QueryBuilder {
  const knex = getKnex();
  // systemUserId omitted → buildSecurityFilter returns null at every layer → no access filtering.
  return buildExpressionTargetIdsQuery(anchorFeatureType, expression, knex);
}

/**
 * Builds the exact anchor-feature set for an expression tree.
 *
 * This count-oriented projection starts from indexed typed-property rows, maps each predicate's
 * evidence through closure to the requested anchor type, then combines those anchor ID sets using
 * the expression's AND/OR operators. Starting from evidence avoids evaluating the expression once
 * for every possible anchor while still counting the same feature type returned by search.
 *
 * @param {NormalizedExpressionTree} expression - Expression tree criteria.
 * @param {number | null} systemUserId - Security context (null = anonymous).
 * @return {Knex.QueryBuilder} Unexecuted query returning unique matching anchor IDs.
 */
export function buildExpressionTreeCountFeatureIdsSubquery(
  anchorFeatureType: string,
  expression: NormalizedExpressionTree,
  systemUserId: number | null
): Knex.QueryBuilder {
  const knex = getKnex();
  const denied = buildDeniedEvidenceFeatureIdsQuery(knex, systemUserId);
  const matchingAnchors = buildCountClauseAnchorIdsQuery(expression, anchorFeatureType, knex);

  // `denied` reads caller_grants and active_security_coverage, so both are declared first.
  return knex
    .queryBuilder()
    .modify((query) => {
      if (systemUserId !== null) {
        query.withMaterialized('caller_grants', buildCallerGrantsQuery(knex, systemUserId));
      }
    })
    .withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex))
    .withMaterialized('denied', denied)
    .from(matchingAnchors.as('matching_anchors'))
    .select('matching_anchors.submission_feature_id')
    .whereRaw(buildExpressionAvailability(expression, knex))
    .whereRaw(isNotDeniedEvidence('matching_anchors.submission_feature_id'));
}

/**
 * Stubbable dependency surface. Production callers route through this bag so
 * tests can replace individual builders with sinon stubs (ESM exports cannot
 * be reassigned directly).
 */
export const dependencies = {
  buildExpressionTreeFeatureIdsSubquery,
  buildBroadFeatureTypeSubquery,
  buildUrnFeatureTypeSubquery,
  buildUrnExpressionTreeFeatureIdsSubquery,
  buildSearchFeatureIdsSubquery,
  applySearchFeatureFilters,
  buildBroadFeatureTypeCountSubquery,
  buildUnfilteredExpressionTreeFeatureIdsSubquery,
  buildExpressionTreeCountFeatureIdsSubquery
};

/**
 * Recursively builds the anchor IDs matching one expression clause.
 *
 * Predicates and compatible predicate expressions use evidence-first queries. Other expressions combine complete
 * child anchor sets with SQL intersection or union according to their logical operator.
 *
 * @example
 * `AND(Count > 7, Name = 'elk')` builds the intersection of the independently resolved Count and Name anchor sets.
 * `OR(Name = 'elk', Name = 'deer')` is compatible and instead builds one evidence query with an `IN` filter.
 *
 * @param {NormalizedExpressionTreeClause} clause - Predicate or expression to evaluate.
 * @param {string} anchorFeatureType - Feature type returned by the count query.
 * @param {Knex} knex - Knex instance used to build the query.
 * @return {Knex.QueryBuilder} Query returning matching anchor IDs.
 */
function buildCountClauseAnchorIdsQuery(
  clause: NormalizedExpressionTreeClause,
  anchorFeatureType: string,
  knex: Knex
): Knex.QueryBuilder {
  if (clause.type === 'predicate') {
    return buildPredicateAnchorIdsQuery(clause, anchorFeatureType, knex);
  }

  if (hasCompatiblePredicates(clause)) {
    return isAndEqualityExpression(clause)
      ? buildAndEqualityAnchorIdsQuery(clause, anchorFeatureType, knex)
      : buildPredicateAnchorIdsQuery(clause, anchorFeatureType, knex);
  }

  const [firstClause, ...remainingClauses] = clause.clauses.map((childClause, index) => {
    const alias = `count_clause_${index}`;

    return knex
      .from(buildCountClauseAnchorIdsQuery(childClause, anchorFeatureType, knex).as(alias))
      .select(`${alias}.submission_feature_id`);
  });

  return clause.operator === 'AND'
    ? firstClause.intersect(remainingClauses, true)
    : firstClause.union(remainingClauses, true);
}

/**
 * Maps one indexed predicate evidence set to closure-eligible anchors of the requested type.
 *
 * @example
 * For a `Survey.name = 'wetland'` predicate with `SampleSite` as the requested anchor type, matching Survey evidence is
 * projected through closure to related SampleSite anchors. A matching SampleSite property row is returned directly.
 * Anchors and evidence without closure self-loops are excluded as inactive or ineligible.
 *
 * @param {NormalizedExpressionTreeClause} evidence - Predicate or compatible same-property expression.
 * @param {string} anchorFeatureType - Feature type returned by the count query.
 * @param {Knex} knex - Knex instance used to build the query.
 * @return {Knex.QueryBuilder} Query returning matching anchor IDs.
 */
function buildPredicateAnchorIdsQuery(
  evidence: NormalizedExpressionTreeClause,
  anchorFeatureType: string,
  knex: Knex
): Knex.QueryBuilder {
  const predicates = getEvidencePredicates(evidence);
  const property = predicates[0];
  const operator = evidence.type === 'expression' ? evidence.operator : 'AND';
  const { tableName } = getPredicateTableConfig(property.internal_predicate);
  const anchorFeatureTypeId = () =>
    knex('feature_type as count_ft').select('count_ft.feature_type_id').where('count_ft.name', anchorFeatureType);
  const closureSelfIsAvailable = (closureAlias: string, submissionFeatureId: string) =>
    knex.raw(`(
      SELECT true
      FROM submission_feature_closure ${closureAlias}
      WHERE ${closureAlias}.source_submission_feature_id = ${submissionFeatureId}
        AND ${closureAlias}.target_submission_feature_id = ${submissionFeatureId}
      LIMIT 1
    ) IS TRUE`);
  const buildDirectEvidence = (anchorId: string) =>
    applyEvidenceFilters(
      knex(`${tableName} as p`)
        .select(knex.raw('1'))
        .whereRaw(`p.submission_feature_id = ${anchorId}`)
        .whereIn(
          'p.blueprint_feature_type_property_id',
          buildPredicateAssignmentIdsQuery(property, knex).where('bft.feature_type_id', anchorFeatureTypeId())
        ),
      predicates,
      knex,
      operator
    );

  // The property-assignment trigger guarantees that a property's feature type matches its feature.
  // Resolving the anchor's concrete property id therefore establishes the direct feature type without
  // probing submission_feature once per match; the closure self join remains the current-state gate.
  const directEvidence = applyEvidenceFilters(
    knex(`${tableName} as p`)
      .select('p.submission_feature_id')
      .distinctOn('p.submission_feature_id')
      .join('submission_feature_closure as count_direct_self', function () {
        this.on('count_direct_self.source_submission_feature_id', '=', 'p.submission_feature_id');
      })
      .whereRaw(
        '(count_direct_self.source_submission_feature_id = count_direct_self.target_submission_feature_id) IS TRUE'
      )
      .whereIn(
        'p.blueprint_feature_type_property_id',
        buildPredicateAssignmentIdsQuery(property, knex).where('bft.feature_type_id', anchorFeatureTypeId())
      )
      .orderBy('p.submission_feature_id'),
    predicates,
    knex,
    operator
  );
  const direct = knex.from(directEvidence.as('count_direct')).select('count_direct.submission_feature_id');

  const buildRelated = (
    closureAlias: string,
    anchorColumn: 'source_submission_feature_id' | 'target_submission_feature_id',
    evidenceColumn: 'source_submission_feature_id' | 'target_submission_feature_id'
  ) => {
    const relatedPropertyRows = applyEvidenceFilters(
      knex(`${tableName} as p`)
        .select('p.submission_feature_id')
        .whereRaw('p.blueprint_feature_type_property_id = count_related_bftp.blueprint_feature_type_property_id'),
      predicates,
      knex,
      operator
    ).offset(knex.raw('0') as unknown as number);
    const relatedEvidence = knex
      .from(
        buildPredicateAssignmentIdsQuery(property, knex)
          .whereNot('bft.feature_type_id', anchorFeatureTypeId())
          .as('count_related_bftp')
      )
      .select('count_property_match.submission_feature_id')
      .joinRaw('JOIN LATERAL (?) AS count_property_match ON true', [relatedPropertyRows])
      .offset(knex.raw('0') as unknown as number);
    const relatedAnchors = knex(`submission_feature_closure as ${closureAlias}`)
      .select({ submission_feature_id: `${closureAlias}.${anchorColumn}` })
      .join(
        'submission_feature as count_anchor',
        'count_anchor.submission_feature_id',
        `${closureAlias}.${anchorColumn}`
      )
      .whereRaw(`${closureAlias}.${evidenceColumn} = count_property_evidence.submission_feature_id`)
      .where('count_anchor.feature_type_id', anchorFeatureTypeId())
      .whereRaw(closureSelfIsAvailable('count_anchor_self', 'count_anchor.submission_feature_id'))
      .offset(knex.raw('0') as unknown as number);

    // The lateral property probe resolves each concrete non-anchor property independently, while
    // the lateral closure probe preserves evidence-first traversal. OFFSET 0 prevents PostgreSQL
    // from flattening either boundary, including the dominant anchor property in its cardinality
    // estimate, and scanning every anchor twice for a sparse related-evidence set.
    return knex
      .from(relatedEvidence.as('count_property_evidence'))
      .distinct('count_related_anchor.submission_feature_id')
      .joinRaw('JOIN LATERAL (?) AS count_related_anchor ON true', [relatedAnchors])
      .whereRaw(closureSelfIsAvailable('count_evidence_self', 'count_property_evidence.submission_feature_id'))
      .whereRaw(isNotDeniedEvidence('count_property_evidence.submission_feature_id'));
  };

  const related = buildRelated(
    'count_closure_forward',
    'source_submission_feature_id',
    'target_submission_feature_id'
  ).union(
    [buildRelated('count_closure_reverse', 'target_submission_feature_id', 'source_submission_feature_id')],
    true
  );
  const relatedOnly = knex
    .from(related.as('count_related'))
    .select('count_related.submission_feature_id')
    .whereNotExists(buildDirectEvidence('count_related.submission_feature_id'));

  // Direct and related evidence can resolve to the same anchor. Excluding direct matches from the
  // comparatively sparse related set lets the large direct set stream through UNION ALL without a
  // global sort/hash solely for deduplication.
  return direct.unionAll([relatedOnly], true);
}

/**
 * Maps one AND expression to anchors and requires every requested value.
 *
 * Property rows are filtered once, projected through the same direct/forward/reverse
 * closure rules as ordinary predicates, and grouped only after evidence has been
 * mapped to its result anchor. Distinct evidence rows and distinct related features
 * may therefore jointly satisfy the expression.
 *
 * @example
 * For `Count = 77 AND Count = 100`, an anchor with values `[77, 100]` matches, as does an anchor related to two visible
 * evidence features contributing 77 and 100 separately. An anchor with only 77 does not match. Aggregation occurs after
 * evidence-to-anchor projection and requires the number of distinct matched values to equal the requested value count.
 *
 * @param {NormalizedExpressionTree} expression - AND expression containing same-property equality predicates.
 * @param {string} anchorFeatureType - Feature type returned by the count query.
 * @param {Knex} knex - Knex instance used to build the query.
 * @return {Knex.QueryBuilder} Query returning anchors that matched every equality value.
 */
function buildAndEqualityAnchorIdsQuery(
  expression: NormalizedExpressionTree,
  anchorFeatureType: string,
  knex: Knex
): Knex.QueryBuilder {
  const predicates = getEvidencePredicates(expression);
  const property = predicates[0];
  const { tableName, valueColumn } = getPredicateTableConfig(property.internal_predicate);
  const values = getScalarPredicateValues(predicates);
  const anchorFeatureTypeId = () =>
    knex('feature_type as grouped_count_ft')
      .select('grouped_count_ft.feature_type_id')
      .where('grouped_count_ft.name', anchorFeatureType);

  const directRows = applyPropertyReferenceLifecycleFilters(
    knex(`${tableName} as p`)
      .select({ submission_feature_id: 'p.submission_feature_id', matched_value: valueColumn })
      .join('submission_feature_closure as grouped_direct_self', function () {
        this.on('grouped_direct_self.source_submission_feature_id', '=', 'p.submission_feature_id').andOn(
          'grouped_direct_self.target_submission_feature_id',
          '=',
          'p.submission_feature_id'
        );
      })
      .whereIn(
        'p.blueprint_feature_type_property_id',
        buildPredicateAssignmentIdsQuery(property, knex).where('bft.feature_type_id', anchorFeatureTypeId())
      )
      .whereIn(valueColumn, values),
    property.internal_predicate
  );

  /**
   * Maps related equality evidence to count-query anchors in one closure direction.
   *
   * @param {string} closureAlias - Unique alias for the closure relation.
   * @param {'source_submission_feature_id' | 'target_submission_feature_id'} anchorColumn - Closure column containing the anchor ID.
   * @param {'source_submission_feature_id' | 'target_submission_feature_id'} evidenceColumn - Closure column containing the evidence ID.
   * @return {Knex.QueryBuilder} Query returning anchor IDs and their matched equality values.
   */
  const buildRelatedRows = (
    closureAlias: string,
    anchorColumn: 'source_submission_feature_id' | 'target_submission_feature_id',
    evidenceColumn: 'source_submission_feature_id' | 'target_submission_feature_id'
  ) =>
    applyPropertyReferenceLifecycleFilters(
      knex(`${tableName} as p`)
        .select({ submission_feature_id: `${closureAlias}.${anchorColumn}`, matched_value: valueColumn })
        .join(
          `submission_feature_closure as ${closureAlias}`,
          `${closureAlias}.${evidenceColumn}`,
          'p.submission_feature_id'
        )
        .join(
          'submission_feature as grouped_anchor',
          'grouped_anchor.submission_feature_id',
          `${closureAlias}.${anchorColumn}`
        )
        .where('grouped_anchor.feature_type_id', anchorFeatureTypeId())
        .whereIn(
          'p.blueprint_feature_type_property_id',
          buildPredicateAssignmentIdsQuery(property, knex).whereNot('bft.feature_type_id', anchorFeatureTypeId())
        )
        .whereIn(valueColumn, values)
        .whereExists(
          knex('submission_feature_closure as grouped_evidence_self')
            .select(knex.raw('1'))
            .whereRaw('grouped_evidence_self.source_submission_feature_id = p.submission_feature_id')
            .whereRaw('grouped_evidence_self.target_submission_feature_id = p.submission_feature_id')
        )
        .whereExists(
          knex('submission_feature_closure as grouped_anchor_self')
            .select(knex.raw('1'))
            .whereRaw('grouped_anchor_self.source_submission_feature_id = grouped_anchor.submission_feature_id')
            .whereRaw('grouped_anchor_self.target_submission_feature_id = grouped_anchor.submission_feature_id')
        )
        .whereRaw(isNotDeniedEvidence('p.submission_feature_id')),
      property.internal_predicate
    );

  const mappedEvidence = directRows.unionAll(
    [
      buildRelatedRows('grouped_count_forward', 'source_submission_feature_id', 'target_submission_feature_id'),
      buildRelatedRows('grouped_count_reverse', 'target_submission_feature_id', 'source_submission_feature_id')
    ],
    true
  );

  return knex
    .from(mappedEvidence.as('grouped_evidence'))
    .select('grouped_evidence.submission_feature_id')
    .groupBy('grouped_evidence.submission_feature_id')
    .havingRaw('count(DISTINCT grouped_evidence.matched_value) = ?', [values.length]);
}

/**
 * Body of the `denied` CTE: the secured features the caller cannot access, as a single row with one `feature_ids`
 * bitmap column.
 *
 * Count estimates deliberately resolve security as one set rather than applying the result-path security predicate
 * to every evidence row. The set is the active security coverage, and for a signed-in caller the coverage minus the
 * caller's scope bitmap union; a NULL union removes nothing, so it denies every covered id. `feature_ids` is NULL
 * when no assignment is active, which denies nothing.
 *
 * It reads the `active_security_coverage` CTE and, for a signed-in caller, the `caller_grants` CTE. The query that
 * uses this one declares both before `denied`; without them it fails in the database.
 *
 * The result path remains authoritative and fail-closed; this estimate omits closure self-loop eligibility, so a
 * current feature whose closure is not built yet is in no coverage and may make the displayed approximate total high.
 *
 * The hidden-secured probe (`SearchFeatureRepository.hasInaccessibleSecuredFeaturesByExpressionTree`) iterates the
 * same set, so "secured and not granted" is defined in one place.
 *
 * @param {Knex} knex - Knex instance.
 * @param {number | null} systemUserId - Security context (null = anonymous).
 * @return {Knex.Raw} Raw `SELECT` returning one row (`feature_ids`: a `roaringbitmap`, or NULL), with no bindings.
 */
export function buildDeniedEvidenceFeatureIdsQuery(knex: Knex, systemUserId: number | null): Knex.Raw {
  if (systemUserId === null) {
    return knex.raw('SELECT feature_ids FROM active_security_coverage');
  }

  return knex.raw(
    `SELECT rb_andnot(
      (SELECT feature_ids FROM active_security_coverage),
      COALESCE((SELECT feature_ids FROM caller_grants), rb_build('{}'::integer[]))
    ) AS feature_ids`
  );
}

/**
 * Predicate for a feature that is not in the `denied` CTE ({@link buildDeniedEvidenceFeatureIdsQuery}), which the
 * query it is placed in, or a query that one is nested in, must declare.
 *
 * @param {string} featureIdExpr - Trusted SQL expression for the submission_feature_id to test.
 * @return {string} Boolean SQL expression with zero placeholders.
 */
function isNotDeniedEvidence(featureIdExpr: string): string {
  return `NOT COALESCE(rb_contains((SELECT feature_ids FROM denied), ${featureIdExpr}), false)`;
}

/**
 * Builds the single anchor-feature query used for every expression shape.
 *
 * Keeping the anchor relation outside the expression lets PostgreSQL apply the
 * feature-type and ordering indexes once. The recursive compiler below adds
 * nested AND/OR expressions without materializing and deduplicating a full
 * target-id set for every leaf.
 *
 * @example
 * Input: anchor type `species_observation`, expression `Count > 7 AND Count < 9`.
 * Output: a query scanning eligible species-observation anchors once and attaching one correlated numeric-evidence
 * probe whose property row must satisfy both bounds.
 *
 * @param {string} anchorFeatureType - Feature type name that result IDs must belong to.
 * @param {NormalizedExpressionTreeClause} clause - Predicate or expression clause.
 * @param {Knex} knex - Knex instance used to build the subquery.
 * @param {number | null} [systemUserId] - Security context (null = anonymous).
 * @param {SearchFeatureQueryOptions} [options] - Optional anchor ordering and pagination.
 * @param {'own' | 'enclosing'} [coverage='own'] - Where `active_security_coverage` is declared.
 * @return {Knex.QueryBuilder} Unexecuted subquery returning target submission_feature_id rows.
 */
function buildExpressionTargetIdsQuery(
  anchorFeatureType: string | null,
  clause: NormalizedExpressionTreeClause,
  knex: Knex,
  systemUserId?: number | null,
  options?: SearchFeatureQueryOptions,
  coverage: 'own' | 'enclosing' = 'own'
): Knex.QueryBuilder {
  // A scalar LIMIT probe is deliberate here. PostgreSQL may decorrelate a regular EXISTS into a
  // closure-first semi-join, scanning every self-loop before the outer page LIMIT.
  const query = knex('submission_feature as anchor_sf')
    .select('anchor_sf.submission_feature_id')
    .whereRaw(isSubmissionFeatureCurrent('anchor_sf'))
    .where(
      'anchor_sf.feature_type_id',
      anchorFeatureType === null ? 'in' : '=',
      knex('feature_type as anchor_ft')
        .select('anchor_ft.feature_type_id')
        .modify((query) => {
          if (anchorFeatureType !== null) {
            query.where('anchor_ft.name', anchorFeatureType);
          }
        })
    ).whereRaw(`(
      SELECT true
      FROM submission_feature_closure anchor_self
      WHERE anchor_self.source_submission_feature_id = anchor_sf.submission_feature_id
        AND anchor_self.target_submission_feature_id = anchor_sf.submission_feature_id
      LIMIT 1
    ) IS TRUE`);

  // Resolve impossible expressions once before probing every anchor. This guard is deliberately
  // uncorrelated and mirrors only the expression's boolean shape: every actual match requires the
  // corresponding typed evidence to exist somewhere. It does not project anchors or apply access
  // filtering, so it can only short-circuit an empty evidence set and cannot remove a valid result.
  query.whereRaw(buildExpressionAvailability(clause, knex));

  applyPublishedExpressionClause(query, clause, knex, systemUserId);

  // Declared once on the anchor query; the evidence filters nested in the expression clauses read the same CTEs:
  // caller_grants for a signed-in caller, active_security_coverage for every filtered caller. When the caller says
  // the enclosing statement declares the coverage, it is not declared again here and is loaded once for both.
  const anchorSecurityFilter = buildSecurityFilter(knex, systemUserId, 'anchor_sf.submission_feature_id');
  if (systemUserId) {
    query.withMaterialized('caller_grants', buildCallerGrantsQuery(knex, systemUserId));
  }
  if (anchorSecurityFilter) {
    if (coverage === 'own') {
      query.withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex));
    }
    query.whereRaw(anchorSecurityFilter);
  }

  applySearchQueryOptions(query, 'anchor_sf', options);

  return query;
}

/**
 * Builds an uncorrelated expression that verifies the typed evidence required by a clause exists.
 *
 * Predicate probes start from the indexed property table and retain the expression tree's AND/OR
 * structure. Scalar LIMIT probes prevent PostgreSQL from turning closure readiness into a scan of
 * the complete closure table. Security remains on the authoritative correlated expression below;
 * this guard only proves that an empty raw evidence set makes the expression impossible.
 *
 * @example
 * `AND(A, B)` becomes `available(A) AND available(B)`, while `OR(A, B)` becomes
 * `available(A) OR available(B)`. This is only an early impossibility check; authoritative security and relationship
 * evaluation still occurs in the correlated expression query.
 *
 * @param {NormalizedExpressionTreeClause} clause - Predicate or expression whose evidence must exist.
 * @param {Knex} knex - Knex instance used to build the availability expression.
 * @return {Knex.Raw} Boolean SQL expression that is false when required evidence is unavailable.
 */
function buildExpressionAvailability(clause: NormalizedExpressionTreeClause, knex: Knex): Knex.Raw {
  if (clause.type === 'predicate' || hasCompatiblePredicates(clause)) {
    return buildEvidenceAvailability(clause, knex);
  }

  const operator = clause.operator === 'AND' ? ' AND ' : ' OR ';
  const children = clause.clauses.map((childClause) => buildExpressionAvailability(childClause, knex));

  return knex.raw(`(${children.map(() => '?').join(operator)})`, children);
}

/**
 * Builds the uncorrelated availability probe for predicates that must match one property row.
 *
 * @param {NormalizedExpressionTreeClause} evidence - Predicate or compatible same-property expression.
 * @param {Knex} knex - Knex instance used to build the probe.
 * @return {Knex.Raw} Boolean scalar-subquery expression.
 */
function buildEvidenceAvailability(evidence: NormalizedExpressionTreeClause, knex: Knex): Knex.Raw {
  const predicates = getEvidencePredicates(evidence);
  const property = predicates[0];
  const { tableName, valueColumn } = getPredicateTableConfig(property.internal_predicate);

  if (isAndEqualityExpression(evidence)) {
    const values = getScalarPredicateValues(predicates);
    const query = knex(`${tableName} as p`)
      .select(knex.raw('true'))
      .whereIn('p.blueprint_feature_type_property_id', buildPredicateAssignmentIdsQuery(property, knex))
      .whereIn(valueColumn, values)
      .whereRaw(
        `(
          SELECT true
          FROM submission_feature_closure evidence_available_self
          WHERE evidence_available_self.source_submission_feature_id = p.submission_feature_id
            AND evidence_available_self.target_submission_feature_id = p.submission_feature_id
          LIMIT 1
        ) IS TRUE`
      )
      .havingRaw(`count(DISTINCT ${valueColumn}) = ?`, [values.length])
      .limit(1);

    return knex.raw('(?) IS TRUE', [query]);
  }

  const query = applyEvidenceFilters(
    knex(`${tableName} as p`)
      .select(knex.raw('true'))
      .whereIn('p.blueprint_feature_type_property_id', buildPredicateAssignmentIdsQuery(property, knex))
      .whereRaw(
        `(
          SELECT true
          FROM submission_feature_closure evidence_available_self
          WHERE evidence_available_self.source_submission_feature_id = p.submission_feature_id
            AND evidence_available_self.target_submission_feature_id = p.submission_feature_id
          LIMIT 1
        ) IS TRUE`
      )
      .limit(1),
    predicates,
    knex,
    evidence.type === 'expression' ? evidence.operator : 'AND'
  );

  return knex.raw('(?) IS TRUE', [query]);
}

/**
 * Recursively appends a published-search clause with the caller's security context.
 *
 * @example
 * A predicate appends one correlated evidence condition. A regular `AND(A, OR(B, C))` recursively creates nested Knex
 * groups. A compatible range or equality expression takes the coalesced single-scan pathway before general recursion.
 *
 * @param {Knex.QueryBuilder} query - Anchor query or nested boolean expression.
 * @param {NormalizedExpressionTreeClause} clause - Clause to append.
 * @param {Knex} knex - Knex instance used to build predicate subqueries.
 * @param {number | null} [systemUserId] - Security context.
 * @return {Knex.QueryBuilder} The query with the clause appended.
 */
function applyPublishedExpressionClause(
  query: Knex.QueryBuilder,
  clause: NormalizedExpressionTreeClause,
  knex: Knex,
  systemUserId?: number | null
): Knex.QueryBuilder {
  if (clause.type === 'predicate') {
    return query.whereRaw(buildPublishedEvidenceExpression(clause, knex, systemUserId));
  }

  if (hasCompatiblePredicates(clause)) {
    return query.whereRaw(
      isAndEqualityExpression(clause)
        ? buildPublishedAndEqualityExpression(clause, knex, systemUserId)
        : buildPublishedEvidenceExpression(clause, knex, systemUserId)
    );
  }

  return query.where((expressionGroup) => {
    clause.clauses.forEach((childClause, index) => {
      const appendChild = (childGroup: Knex.QueryBuilder) => {
        applyPublishedExpressionClause(childGroup, childClause, knex, systemUserId);
      };

      if (index === 0 || clause.operator === 'AND') {
        expressionGroup.where(appendChild);
      } else {
        expressionGroup.orWhere(appendChild);
      }
    });
  });
}

/**
 * Builds a published-search AND equality match using closure and caller-visible evidence.
 *
 * Evidence values are mapped to the current anchor before aggregation. This preserves
 * multi-valued semantics and allows separate visible related evidence features to
 * contribute different required values without repeating metadata and closure work
 * once for every predicate.
 *
 * @example
 * `Count = 77 AND Count = 100` filters one property domain to both values, maps visible direct and related evidence to
 * the current anchor, then applies `COUNT(DISTINCT matched_value) = 2`. This preserves multi-valued AND semantics while
 * avoiding two complete metadata, closure, and security probes.
 *
 * @param {NormalizedExpressionTree} expression - AND expression containing same-property equality predicates.
 * @param {Knex} knex - Knex instance used to build the expression.
 * @param {number | null} [systemUserId] - Security context for related evidence.
 * @return {Knex.Raw} Correlated boolean expression for the current anchor.
 */
function buildPublishedAndEqualityExpression(
  expression: NormalizedExpressionTree,
  knex: Knex,
  systemUserId?: number | null
): Knex.Raw {
  const predicates = getEvidencePredicates(expression);
  const property = predicates[0];
  const { tableName, valueColumn } = getPredicateTableConfig(property.internal_predicate);
  const values = getScalarPredicateValues(predicates);

  const directRows = applyPropertyReferenceLifecycleFilters(
    knex(`${tableName} as p`)
      .select({ matched_value: valueColumn })
      .whereRaw('p.submission_feature_id = anchor_sf.submission_feature_id')
      .whereIn(
        'p.blueprint_feature_type_property_id',
        buildPredicateAssignmentIdsQuery(property, knex).whereRaw('bft.feature_type_id = anchor_sf.feature_type_id')
      )
      .whereIn(valueColumn, values),
    property.internal_predicate
  );

  /**
   * Maps related equality evidence to the current search anchor in one closure direction.
   *
   * @param {string} closureAlias - Unique alias for the closure relation.
   * @param {'source_submission_feature_id' | 'target_submission_feature_id'} anchorColumn - Closure column containing the anchor ID.
   * @param {'source_submission_feature_id' | 'target_submission_feature_id'} evidenceColumn - Closure column containing the evidence ID.
   * @return {Knex.QueryBuilder} Query returning matched values visible to the caller.
   */
  const buildRelatedRows = (
    closureAlias: string,
    anchorColumn: 'source_submission_feature_id' | 'target_submission_feature_id',
    evidenceColumn: 'source_submission_feature_id' | 'target_submission_feature_id'
  ) => {
    let relatedRows = applyPropertyReferenceLifecycleFilters(
      knex(`submission_feature_closure as ${closureAlias}`)
        .select({ matched_value: valueColumn })
        .join(`${tableName} as p`, 'p.submission_feature_id', `${closureAlias}.${evidenceColumn}`)
        .whereRaw(`${closureAlias}.${anchorColumn} = anchor_sf.submission_feature_id`)
        .whereIn(
          'p.blueprint_feature_type_property_id',
          buildPredicateAssignmentIdsQuery(property, knex).whereRaw('bft.feature_type_id <> anchor_sf.feature_type_id')
        )
        .whereIn(valueColumn, values)
        .whereExists(
          knex('submission_feature_closure as grouped_search_evidence_self')
            .select(knex.raw('1'))
            .whereRaw('grouped_search_evidence_self.source_submission_feature_id = p.submission_feature_id')
            .whereRaw('grouped_search_evidence_self.target_submission_feature_id = p.submission_feature_id')
        ),
      property.internal_predicate
    );

    const evidenceSecurityFilter = buildSecurityFilter(knex, systemUserId, 'p.submission_feature_id');
    if (evidenceSecurityFilter) {
      relatedRows = relatedRows.whereRaw(evidenceSecurityFilter);
    }

    return relatedRows;
  };

  const mappedEvidence = directRows.unionAll(
    [
      buildRelatedRows('grouped_search_forward', 'source_submission_feature_id', 'target_submission_feature_id'),
      buildRelatedRows('grouped_search_reverse', 'target_submission_feature_id', 'source_submission_feature_id')
    ],
    true
  );
  const match = knex
    .from(mappedEvidence.as('grouped_search_evidence'))
    .select(knex.raw('true'))
    .havingRaw('count(DISTINCT grouped_search_evidence.matched_value) = ?', [values.length])
    .limit(1);

  return knex.raw('(?) IS TRUE', [match]);
}

/**
 * Builds a published-search evidence probe using closure and caller visibility.
 *
 * The leaf contains three correlated scalar probes: direct same-type evidence,
 * cross-type evidence reached forward through closure, and cross-type evidence
 * reached in reverse. The scalar shape intentionally keeps each probe correlated; if
 * PostgreSQL decorrelates these broad predicates it may materialize millions of
 * evidence rows before the outer page LIMIT can stop the anchor scan.
 *
 * @example
 * For a Survey predicate and SampleSite anchor, the returned boolean is true when the anchor itself has matching
 * same-type evidence or when visible Survey evidence is connected to it through closure in either direction.
 *
 * @param {NormalizedExpressionTreeClause} evidence - Predicate or compatible same-property expression.
 * @param {Knex} knex - Knex instance used to build the subquery.
 * @param {number | null} [systemUserId] - Security context.
 * @return {Knex.Raw} Correlated boolean expression for the anchor WHERE clause.
 */
function buildPublishedEvidenceExpression(
  evidence: NormalizedExpressionTreeClause,
  knex: Knex,
  systemUserId?: number | null
): Knex.Raw {
  const predicates = getEvidencePredicates(evidence);
  const property = predicates[0];
  const operator = evidence.type === 'expression' ? evidence.operator : 'AND';
  const { tableName } = getPredicateTableConfig(property.internal_predicate);

  const directEvidence = applyEvidenceFilters(
    knex(`${tableName} as p`)
      .select(knex.raw('true'))
      .whereRaw('p.submission_feature_id = anchor_sf.submission_feature_id')
      .whereIn(
        'p.blueprint_feature_type_property_id',
        buildPredicateAssignmentIdsQuery(property, knex).whereRaw('bft.feature_type_id = anchor_sf.feature_type_id')
      ),
    predicates,
    knex,
    operator
  ).limit(1);

  /**
   * Probe caller-visible evidence in one direction through published closure.
   * @param {string} closureAlias Alias for published closure.
   * @param {'source_submission_feature_id' | 'target_submission_feature_id'} anchorColumn Column containing the anchor ID.
   * @param {'source_submission_feature_id' | 'target_submission_feature_id'} evidenceColumn Column containing the evidence ID.
   * @returns {Knex.QueryBuilder} Correlated evidence probe with public visibility applied.
   */
  const buildCrossTypeEvidence = (
    closureAlias: string,
    anchorColumn: 'source_submission_feature_id' | 'target_submission_feature_id',
    evidenceColumn: 'source_submission_feature_id' | 'target_submission_feature_id'
  ) => {
    let crossTypeEvidence = applyEvidenceFilters(
      knex(`submission_feature_closure as ${closureAlias}`)
        .select(knex.raw('true'))
        .join(`${tableName} as p`, 'p.submission_feature_id', `${closureAlias}.${evidenceColumn}`)
        .whereRaw(`${closureAlias}.${anchorColumn} = anchor_sf.submission_feature_id`)
        .whereIn(
          'p.blueprint_feature_type_property_id',
          buildPredicateAssignmentIdsQuery(property, knex).whereRaw('bft.feature_type_id <> anchor_sf.feature_type_id')
        )
        .whereExists(
          knex('submission_feature_closure as evidence_self')
            .select(knex.raw('1'))
            .whereRaw('evidence_self.source_submission_feature_id = p.submission_feature_id')
            .whereRaw('evidence_self.target_submission_feature_id = p.submission_feature_id')
        ),
      predicates,
      knex,
      operator
    );

    const evidenceSecurityFilter = buildSecurityFilter(knex, systemUserId, 'p.submission_feature_id');
    if (evidenceSecurityFilter) {
      crossTypeEvidence = crossTypeEvidence.whereRaw(evidenceSecurityFilter);
    }

    return crossTypeEvidence.limit(1);
  };

  const forwardEvidence = buildCrossTypeEvidence(
    'closure_forward',
    'source_submission_feature_id',
    'target_submission_feature_id'
  );
  const reverseEvidence = buildCrossTypeEvidence(
    'closure_reverse',
    'target_submission_feature_id',
    'source_submission_feature_id'
  );

  // Scalar subqueries retain their correlation under PostgreSQL planning. A
  // regular EXISTS here can be rewritten into a hashed global evidence set,
  // defeating page LIMIT for common predicates on multi-million-row tables.
  return knex.raw('((?) IS TRUE OR (?) IS TRUE OR (?) IS TRUE)', [directEvidence, forwardEvidence, reverseEvidence]);
}
