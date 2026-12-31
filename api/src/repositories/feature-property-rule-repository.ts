import SQL from 'sql-template-strings';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError } from '../errors/api-error';
import { FeaturePropertyId } from '../models/feature-property';
import { FeaturePropertyRule, FeaturePropertyRulePayload } from '../models/feature-property-rule';
import { BaseRepository } from './base-repository';
import { buildExpressionPredicatesQuery } from './expression-reference-sql';

/**
 * Repository for feature_property_rule table operations.
 */
export class FeaturePropertyRuleRepository extends BaseRepository {
  /**
   * Serialize saves of feature property rules until the transaction ends.
   *
   * One lock covers every property, because a save also checks the rules of other properties. It must run as its own
   * statement before anything is read: a statement's snapshot is taken before any lock it acquires, so reading in the
   * locking statement could miss rules that the previous holder committed while this one waited.
   *
   * @returns {Promise<void>} Resolves once the lock is held.
   * @memberof FeaturePropertyRuleRepository
   */
  async lockFeaturePropertyRules(): Promise<void> {
    const sqlStatement = SQL`SELECT pg_advisory_xact_lock(hashtext('feature_property_rule'));`;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Get the active rules of a property, in list order.
   *
   * Rules whose predicate was ended are included on purpose. A rule cannot be read without its predicate, so the reader
   * fails on it; leaving the rule out here would silently change how the property is calculated.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @returns {Promise<FeaturePropertyRule[]>} The property's active rules.
   * @memberof FeaturePropertyRuleRepository
   */
  async getFeaturePropertyRules(featurePropertyId: number): Promise<FeaturePropertyRule[]> {
    const knex = getKnex();
    const query = knex('feature_property_rule as fpr')
      .select([
        'fpr.feature_property_rule_id',
        'fpr.predicate_id',
        'fpr.expression_id',
        'fpr.expression_result',
        'fpr.sort'
      ])
      .join('predicate as p', 'p.predicate_id', 'fpr.predicate_id')
      .where('p.feature_property_id', featurePropertyId)
      .whereNull('fpr.record_end_date')
      .orderBy('fpr.sort', 'asc');

    const response = await this.connection.knex(query, FeaturePropertyRule);

    return response.rows;
  }

  /**
   * Find which of the given properties have active rules.
   *
   * Retired properties are left out, because their rules can no longer be cleared and would block other properties for
   * good. This is safe only while code that applies rules skips retired properties.
   *
   * @param {number[]} featurePropertyIds - Feature property identifiers.
   * @returns {Promise<FeaturePropertyId[]>} The given properties that have rules.
   * @memberof FeaturePropertyRuleRepository
   */
  async findFeaturePropertyIdsWithRules(featurePropertyIds: number[]): Promise<FeaturePropertyId[]> {
    if (featurePropertyIds.length === 0) {
      return [];
    }

    const knex = getKnex();
    const query = knex('feature_property_rule as fpr')
      .distinct('p.feature_property_id')
      .join('predicate as p', 'p.predicate_id', 'fpr.predicate_id')
      .join('feature_property as fp', 'fp.feature_property_id', 'p.feature_property_id')
      .whereIn('p.feature_property_id', featurePropertyIds)
      .whereNull('fpr.record_end_date')
      .whereNull('fp.record_end_date');

    const response = await this.connection.knex(query, FeaturePropertyId);

    return response.rows;
  }

  /**
   * Find the other properties whose active rules use a property in their expressions, at any level of nesting.
   *
   * Retired properties are left out, because their rules can no longer be cleared and would block other properties for
   * good. This is safe only while code that applies rules skips retired properties.
   *
   * The query starts from the active rules and walks down to the properties they use. Starting from the property would
   * read every predicate ever stored for it, and predicates are never removed.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @returns {Promise<FeaturePropertyId[]>} The other properties whose rules use it.
   * @memberof FeaturePropertyRuleRepository
   */
  async findFeaturePropertyIdsWithRulesUsing(featurePropertyId: number): Promise<FeaturePropertyId[]> {
    const knex = getKnex();
    const otherRulesQuery = knex('feature_property_rule as fpr')
      .select('p.feature_property_id', 'fpr.expression_id')
      .join('predicate as p', 'p.predicate_id', 'fpr.predicate_id')
      .join('feature_property as fp', 'fp.feature_property_id', 'p.feature_property_id')
      .whereNot('p.feature_property_id', featurePropertyId)
      .whereNull('fpr.record_end_date')
      .whereNull('fp.record_end_date');
    const usedPropertiesQuery = buildExpressionPredicatesQuery(knex.select('expression_id').from('other_rule'), knex);

    // Materialized, so that the filter on the property is applied after the walk and cannot become its starting point.
    const query = knex
      .with('other_rule', otherRulesQuery)
      .withMaterialized('used_property', usedPropertiesQuery)
      .distinct('other_rule.feature_property_id')
      .from('other_rule')
      .join('used_property', 'used_property.expression_id', 'other_rule.expression_id')
      .where('used_property.feature_property_id', featurePropertyId);

    const response = await this.connection.knex(query, FeaturePropertyId);

    return response.rows;
  }

  /**
   * Soft delete all active rules of a property. A property without rules is left as it is.
   *
   * The caller must hold the lock from `lockFeaturePropertyRules`; nothing else keeps two saves from mixing their lists.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @returns {Promise<void>}
   * @memberof FeaturePropertyRuleRepository
   */
  async deleteFeaturePropertyRules(featurePropertyId: number): Promise<void> {
    const knex = getKnex();
    const query = knex('feature_property_rule')
      .update({ record_end_date: knex.fn.now() })
      .whereIn('predicate_id', knex('predicate').select('predicate_id').where('feature_property_id', featurePropertyId))
      .whereNull('record_end_date');

    await this.connection.knex(query);
  }

  /**
   * Insert rules.
   *
   * The caller must hold the lock from `lockFeaturePropertyRules`; nothing else keeps two saves from mixing their lists.
   *
   * @param {FeaturePropertyRulePayload[]} rules - Rules to insert; at least one.
   * @returns {Promise<void>}
   * @throws {ApiExecuteSQLError} If the insert does not affect one row for each rule.
   * @memberof FeaturePropertyRuleRepository
   */
  async insertFeaturePropertyRules(rules: FeaturePropertyRulePayload[]): Promise<void> {
    const knex = getKnex();
    const query = knex('feature_property_rule').insert(
      rules.map((rule) => ({
        predicate_id: rule.predicate_id,
        expression_id: rule.expression_id,
        expression_result: rule.expression_result,
        sort: rule.sort
      }))
    );

    const response = await this.connection.knex(query);

    if (response.rowCount !== rules.length) {
      throw new ApiExecuteSQLError('Failed to insert feature property rules', [
        'FeaturePropertyRuleRepository->insertFeaturePropertyRules',
        `rowCount was ${response.rowCount}, expected ${rules.length}`
      ]);
    }
  }
}
