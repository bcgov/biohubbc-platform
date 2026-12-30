import { Knex } from 'knex';

/**
 * Finds every predicate the given expressions use, at any level of nesting.
 *
 * Ended clauses are not followed, but the end dates of expressions and predicates themselves are not checked. Each
 * predicate is returned against the expression id that was passed in, not the nested expression that holds it. An
 * expression with no active clauses returns no rows.
 *
 * A predicate can be returned more than once; callers that need distinct rows remove repeats themselves. With 50,000
 * or more stored predicates, a `DISTINCT` here made the tag rule query several times slower.
 *
 * The input may refer to a table of the statement this query is placed in, so names defined here are prefixed to keep
 * them from hiding that table's alias.
 *
 * @example
 * For an expression `A AND (B OR C)`, returns three rows, one per predicate, all with the id of the whole expression.
 *
 * @param {Knex.QueryBuilder} expressionIdsQuery - Query returning the ids to start from, in an `expression_id` column.
 * @param {Knex} knex - Knex instance used to build the query.
 * @return {Knex.QueryBuilder} Query returning expression_id, predicate_id and feature_property_id rows.
 */
export function buildExpressionPredicatesQuery(expressionIdsQuery: Knex.QueryBuilder, knex: Knex): Knex.QueryBuilder {
  // UNION drops repeated pairs, so a nested expression used more than once is walked once per starting expression.
  const walk = knex.raw(
    `
    SELECT reference_root.expression_id, reference_root.expression_id
    FROM (?) reference_root
    UNION
    SELECT reference_walk.root_expression_id, reference_ec.child_expression_id
    FROM expression_reference reference_walk
    JOIN expression_clause reference_ec ON reference_ec.expression_id = reference_walk.expression_id
    WHERE reference_ec.child_expression_id IS NOT NULL
      AND reference_ec.record_end_date IS NULL
    `,
    [expressionIdsQuery]
  );

  return knex
    .withRecursive('expression_reference', ['root_expression_id', 'expression_id'], walk)
    .select({
      expression_id: 'expression_reference.root_expression_id',
      predicate_id: 'reference_p.predicate_id',
      feature_property_id: 'reference_p.feature_property_id'
    })
    .from('expression_reference')
    .join('expression_clause as reference_ec', 'reference_ec.expression_id', 'expression_reference.expression_id')
    .join('predicate as reference_p', 'reference_p.predicate_id', 'reference_ec.predicate_id')
    .whereNull('reference_ec.record_end_date');
}
