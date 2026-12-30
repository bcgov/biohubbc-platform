import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { Expression, ExpressionFeatureProperty } from '../models/expression';
import { BaseRepository } from './base-repository';
import { buildExpressionPredicatesQuery } from './expression-reference-sql';

export class ExpressionRepository extends BaseRepository {
  /**
   * Insert expression anchor rows for semantic expression hashes.
   *
   * A hash that already has an active row is skipped and not returned. `ON CONFLICT DO NOTHING`
   * against the active-hash unique index makes a writer that races another wait for its commit,
   * rather than aborting the loser's whole transaction with a unique violation. Rows are inserted in
   * hash order, so two writers with overlapping hashes wait in the same order instead of deadlocking.
   *
   * @param {Pick<Expression, 'operator' | 'expression_hash'>[]} anchors - Logical operators with their semantic hashes.
   * @return {Promise<Expression[]>} Only the rows this call inserted.
   */
  async insertExpressionAnchors(anchors: Pick<Expression, 'operator' | 'expression_hash'>[]): Promise<Expression[]> {
    if (anchors.length === 0) {
      return [];
    }

    const knex = getKnex();
    const query = knex('expression')
      .insert(anchors.toSorted((a, b) => a.expression_hash.localeCompare(b.expression_hash)))
      .onConflict(knex.raw('(expression_hash) WHERE record_end_date IS NULL'))
      .ignore()
      .returning(['expression_id', knex.raw('operator::text AS operator'), 'expression_hash']);

    const response = await this.connection.knex(query, Expression);
    return response.rows;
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
