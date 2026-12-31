import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { Expression, ExpressionFeatureProperty, ResolvedExpressionAnchor } from '../models/expression';
import { LogicalOperator } from '../models/logical-operator';
import { BaseRepository } from './base-repository';
import { buildExpressionPredicatesQuery } from './expression-reference-sql';

export class ExpressionRepository extends BaseRepository {
  /**
   * Insert an expression anchor row for a semantic expression hash.
   *
   * Callers are expected to pre-read by hash and reuse existing anchors. Two concurrent writers can
   * still both miss that pre-read; `ON CONFLICT DO NOTHING` against the active-hash unique index
   * makes the loser wait for the winner's commit and then adopt its row (`inserted: false`), rather
   * than aborting the loser's whole transaction with a unique violation.
   *
   * @param {LogicalOperator} operator - Expression logical operator.
   * @param {string} expressionHash - Deterministic semantic expression hash.
   * @return {Promise<ResolvedExpressionAnchor>} Resolved expression row with insert-state flag.
   * @throws {ApiExecuteSQLError} If neither the insert nor the conflict re-read yields a row.
   */
  async insertExpressionAnchor(operator: LogicalOperator, expressionHash: string): Promise<ResolvedExpressionAnchor> {
    const knex = getKnex();
    const query = knex('expression')
      .insert({
        operator,
        expression_hash: expressionHash
      })
      .onConflict(knex.raw('(expression_hash) WHERE record_end_date IS NULL'))
      .ignore()
      .returning([
        'expression_id',
        knex.raw('operator::text AS operator'),
        'expression_hash',
        knex.raw('true AS inserted')
      ]);

    const response = await this.connection.knex(query, ResolvedExpressionAnchor);

    if ((response.rowCount ?? 0) === 1) {
      return response.rows[0];
    }

    // A concurrent identical write won the race; its committed row is the anchor to reuse.
    const existing = await this.findExpressionByHash(expressionHash);

    if (!existing) {
      throw new ApiExecuteSQLError('Failed to insert expression anchor', [
        'ExpressionRepository->insertExpressionAnchor',
        'insert conflicted but no active row was found for the hash'
      ]);
    }

    return { ...existing, inserted: false };
  }

  /**
   * Find one active expression anchor row by semantic hash.
   *
   * @param {string} expressionHash - Deterministic semantic expression hash.
   * @return {Promise<Expression | null>} Matching active row, when present.
   * @throws {ApiExecuteSQLError} If more than one active row is returned.
   */
  async findExpressionByHash(expressionHash: string): Promise<Expression | null> {
    const knex = getKnex();
    const query = knex('expression')
      .select(['expression_id', knex.raw('operator::text AS operator'), 'expression_hash'])
      .where('expression_hash', expressionHash)
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, Expression);
    const rowCount = response.rowCount ?? 0;

    if (rowCount > 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'ExpressionRepository->findExpressionByHash',
        `expected rowCount=0|1, actual rowCount=${rowCount}`
      ]);
    }

    return response.rows[0] ?? null;
  }

  /**
   * Fetch active expression anchors by semantic hashes.
   *
   * @param {string[]} expressionHashes - Semantic expression hashes.
   * @return {Promise<Expression[]>} Matching active rows.
   */
  async getExpressionsByHashes(expressionHashes: string[]): Promise<Expression[]> {
    if (expressionHashes.length === 0) {
      return [];
    }

    const knex = getKnex();
    const query = knex('expression')
      .select(['expression_id', knex.raw('operator::text AS operator'), 'expression_hash'])
      .whereIn('expression_hash', [...new Set(expressionHashes)])
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, Expression);
    return response.rows;
  }

  /**
   * Fetch active expression anchors by id.
   *
   * @param {string[]} expressionIds - Expression identifiers.
   * @return {Promise<Expression[]>} Matching active expression rows.
   */
  async getExpressionsByIds(expressionIds: string[]): Promise<Expression[]> {
    if (expressionIds.length === 0) {
      return [];
    }

    const uniqueExpressionIds = [...new Set(expressionIds)];
    const knex = getKnex();
    const query = knex('expression')
      .select(['expression_id', knex.raw('operator::text AS operator'), 'expression_hash'])
      .whereIn('expression_id', uniqueExpressionIds)
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, Expression);
    const rows = response.rows;

    const byId = new Map(rows.map((row) => [row.expression_id, row]));

    return uniqueExpressionIds.map((expressionId) => {
      const row = byId.get(expressionId);
      if (!row) {
        throw new ApiNotFoundError('expression not found', [
          'ExpressionRepository->getExpressionsByIds',
          { expressionId }
        ]);
      }
      return row;
    });
  }

  /**
   * Fetch the feature properties used by each expression, at any level of nesting.
   *
   * A property used several times in one expression is returned once. Ids are not checked: an unknown id returns no
   * rows, the same as an expression with no active clauses, and an ended expression is still read. A caller that relies
   * on an expression using no properties must check first that the id exists.
   *
   * @param {string[]} expressionIds - Expression identifiers.
   * @return {Promise<ExpressionFeatureProperty[]>} Feature properties, each with the expression id that was passed in.
   */
  async getExpressionFeatureProperties(expressionIds: string[]): Promise<ExpressionFeatureProperty[]> {
    if (expressionIds.length === 0) {
      return [];
    }

    const knex = getKnex();
    const expressionIdsQuery = knex.select(
      knex.raw('unnest(?::uuid[]) AS expression_id', [[...new Set(expressionIds)]])
    );
    const query = knex
      .distinct('expression_predicate.expression_id', 'expression_predicate.feature_property_id')
      .from(buildExpressionPredicatesQuery(expressionIdsQuery, knex).as('expression_predicate'));

    const response = await this.connection.knex(query, ExpressionFeatureProperty);
    return response.rows;
  }

  /**
   * Fetch one active expression anchor row by id.
   *
   * @param {string} expressionId - Expression identifier.
   * @return {Promise<Expression>} Matching active expression row.
   * @throws {ApiNotFoundError} If no active expression exists for the id.
   * @throws {ApiExecuteSQLError} If more than one active row is returned.
   */
  async getExpressionById(expressionId: string): Promise<Expression> {
    const knex = getKnex();
    const query = knex('expression')
      .select(['expression_id', knex.raw('operator::text AS operator'), 'expression_hash'])
      .where('expression_id', expressionId)
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, Expression);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('expression not found', ['ExpressionRepository->getExpressionById', { expressionId }]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'ExpressionRepository->getExpressionById',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }
}
