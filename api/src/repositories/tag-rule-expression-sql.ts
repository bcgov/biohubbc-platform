/**
 * Pure SQL builders for tag rule matching.
 *
 * Each builder restricts a ticket query (alias `t`) to tickets one tag rule expression matches, so every rule compiles
 * to one condition over a single ticket.
 */

import { Knex } from 'knex';
import { getKnex } from '../database/db';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { TicketSubmissionUploadScope } from '../models/tag-rule';
import { buildExpressionPredicatesQuery } from './expression-reference-sql';
import { buildSubmissionUploadFeatureIdsSubquery } from './submission-upload-feature-search';

/**
 * Condition that a feature of one of the given submission uploads matches the expression. Uploads are evaluated within
 * their own boundary, following parent and feature-reference relationships as automatic security screening does.
 *
 * @param {Knex.QueryBuilder} builder Where-builder of the ticket query.
 * @param {NormalizedExpressionTree} expression Normalized rule expression.
 * @param {TicketSubmissionUploadScope[]} uploads The ticket's active submission uploads.
 * @returns {void}
 */
export function orWhereSubmissionUploadMatchesExpression(
  builder: Knex.QueryBuilder,
  expression: NormalizedExpressionTree,
  uploads: TicketSubmissionUploadScope[]
): void {
  for (const upload of uploads) {
    builder.orWhereExists(
      buildSubmissionUploadFeatureIdsSubquery(upload.submission_id, upload.submission_upload_id, expression).limit(1)
    );
  }
}

/**
 * Finds the property of every predicate the given expressions use, and the taxon of those that name one.
 *
 * The taxon is read by a subquery, not a join: with 50,000 or more stored predicates, a join here made the planner read
 * all of `predicate_taxon` for each rule. A predicate has at most one active taxon row (`predicate_taxon_nuk1`).
 *
 * @param {Knex.QueryBuilder} expressionIdsQuery Query returning the ids to start from, in an `expression_id` column.
 * @param {Knex} knex Knex instance used to build the query.
 * @returns {Knex.QueryBuilder} Query returning feature_property_id and taxon_id rows; taxon_id is null when none is named.
 */
function buildPredicateTaxaQuery(expressionIdsQuery: Knex.QueryBuilder, knex: Knex): Knex.QueryBuilder {
  const taxonIdQuery = knex('predicate_taxon as px')
    .select('px.taxon_id')
    .where('px.predicate_id', knex.ref('pr.predicate_id'))
    .whereNull('px.record_end_date');

  return knex
    .select('pr.feature_property_id', taxonIdQuery.as('taxon_id'))
    .from(buildExpressionPredicatesQuery(expressionIdsQuery, knex).as('pr'));
}

/**
 * Condition that one of the ticket's active data requests has an expression referring to what the rule expression
 * refers to: a predicate on the same property where neither names a taxon (a taxon `Exists` names none), or a taxon
 * predicate on one of the rule's taxa or a descendant of one.
 *
 * Both expressions are read by `buildPredicateTaxaQuery`, starting from the rule's expression and from the ticket's
 * requests; their properties and taxa are compared here. Taxon lineage walks up from each request taxon, so the cost
 * follows the depth of the hierarchy rather than the size of the rule taxa's subtrees.
 *
 * @param {Knex.QueryBuilder} builder Where-builder of the ticket query (alias `t`).
 * @param {string} expressionId Root expression id of the rule.
 * @returns {void}
 */
export function orWhereDataRequestReferencesExpression(builder: Knex.QueryBuilder, expressionId: string): void {
  const knex = getKnex();
  const ruleExpressionIdsQuery = knex.select(knex.raw('?::uuid AS expression_id', [expressionId]));
  const requestExpressionIdsQuery = knex('data_request as dr')
    .select('pe.expression_id')
    .join('download as d', 'd.download_id', 'dr.download_id')
    .join('policy_statement as ps', 'ps.policy_id', 'd.policy_id')
    .join('policy_expression as pe', 'pe.policy_expression_id', 'ps.policy_expression_id')
    .where('dr.ticket_id', knex.ref('t.ticket_id'))
    .whereNull('dr.record_end_date')
    .whereNull('d.record_end_date')
    .whereNull('ps.record_end_date')
    .whereNull('pe.record_end_date');

  builder.orWhereRaw(
    `EXISTS (
      WITH RECURSIVE rule_predicate AS (
        ?
      ),
      request_predicate AS (
        ?
      ),
      request_taxon_lineage(taxon_id, parent_taxon_id) AS (
        SELECT tx.taxon_id, tx.parent_taxon_id
        FROM taxon tx
        WHERE tx.taxon_id IN (SELECT taxon_id FROM request_predicate WHERE taxon_id IS NOT NULL)
        UNION
        SELECT tx.taxon_id, tx.parent_taxon_id
        FROM taxon tx
        JOIN request_taxon_lineage l ON tx.taxon_id = l.parent_taxon_id
      )
      -- A condition that names no taxon (including a taxon Exists) is compared by property, one that names a taxon by
      -- lineage. The two never match each other.
      SELECT 1
      FROM rule_predicate rp
      WHERE (
        rp.taxon_id IS NULL
        AND EXISTS (
          SELECT 1 FROM request_predicate rq WHERE rq.taxon_id IS NULL AND rq.feature_property_id = rp.feature_property_id
        )
      )
      OR (
        rp.taxon_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM request_taxon_lineage l WHERE l.taxon_id = rp.taxon_id)
      )
    )`,
    [buildPredicateTaxaQuery(ruleExpressionIdsQuery, knex), buildPredicateTaxaQuery(requestExpressionIdsQuery, knex)]
  );
}
