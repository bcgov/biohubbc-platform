import SQL from 'sql-template-strings';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { CountResult } from '../models/count';
import {
  CreateSecurityRule,
  SecurityRule,
  SecurityRuleAndCategory,
  SecurityRuleFilters,
  SecurityRuleWithExpressions,
  SecurityRuleWithFeatureCount,
  UpdateSecurityRule
} from '../models/security-rule';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';

/**
 * Repository for `security_rule` table CRUD operations.
 *
 * @export
 * @class SecurityRuleRepository
 * @extends {BaseRepository}
 */
export class SecurityRuleRepository extends BaseRepository {
  /**
   * Gets security rules eligible for automatic screening, each with the ids of its active expressions.
   *
   * A rule is screenable when it is active (`is_active = true`) and neither it nor its category is
   * soft-deleted, which is the same availability manual assignment requires. An expression counts when
   * both its `security_rule_expression` link and the expression itself are current; a rule with none
   * has an empty `expression_ids`.
   *
   * @return {Promise<SecurityRuleWithExpressions[]>} Screenable rules ordered by id.
   * @memberof SecurityRuleRepository
   */
  async getScreenableSecurityRules(): Promise<SecurityRuleWithExpressions[]> {
    const sql = SQL`
      SELECT sr.security_rule_id, sr.name, expressions.expression_ids
      FROM security_rule sr
      JOIN security_category sc
        ON sc.security_category_id = sr.security_category_id
        AND sc.record_end_date IS NULL
      CROSS JOIN LATERAL (
        SELECT COALESCE(array_agg(sre.expression_id ORDER BY sre.expression_id), '{}') AS expression_ids
        FROM security_rule_expression sre
        JOIN expression e
          ON e.expression_id = sre.expression_id
          AND e.record_end_date IS NULL
        WHERE sre.security_rule_id = sr.security_rule_id
          AND sre.record_end_date IS NULL
      ) expressions
      WHERE sr.record_end_date IS NULL
        AND sr.is_active = true
      ORDER BY sr.security_rule_id;
    `;
    const response = await this.connection.sql(sql, SecurityRuleWithExpressions);
    return response.rows;
  }

  /**
   * Fetch rules and their category lifecycle fields for assignment validation, in one query.
   *
   * @param {number[]} securityRuleIds Rule identifiers.
   * @returns {Promise<SecurityRuleAndCategory[]>} The requested rules that exist, with their categories.
   * @memberof SecurityRuleRepository
   */
  async getSecurityRulesWithCategory(securityRuleIds: number[]): Promise<SecurityRuleAndCategory[]> {
    const knex = getKnex();

    const query = knex('security_rule as sr')
      .join('security_category as sc', 'sc.security_category_id', 'sr.security_category_id')
      .select(
        'sr.security_rule_id',
        'sr.policy_id',
        'sr.name',
        'sr.description',
        'sr.is_active',
        'sr.record_effective_date',
        'sr.record_end_date',
        'sc.security_category_id',
        'sc.name as category_name',
        'sc.description as category_description',
        'sc.record_effective_date as category_record_effective_date',
        'sc.record_end_date as category_record_end_date'
      )
      .whereIn('sr.security_rule_id', securityRuleIds);
    const response = await this.connection.knex(query, SecurityRuleAndCategory);
    return response.rows;
  }

  /**
   * Get paginated security rules with a count of the features each is assigned to.
   *
   * The count is the number of features named by the rule's assignment rows that have no end date, future-dated rows
   * included, whatever the features' lifecycle: features assigned the rule themselves, not features that inherit it.
   * A feature is in one row per rule (the assignment writers keep it in one source), so the cardinalities add up
   * without counting a feature twice.
   *
   * @param {SecurityRuleFilters} [filters] Optional name search and security category to limit the rules to.
   * @param {ApiPaginationOptions} [pagination]
   * @return {Promise<SecurityRuleWithFeatureCount[]>}
   * @memberof SecurityRuleRepository
   */
  async getSecurityRulesWithFeatureCount(
    filters?: SecurityRuleFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SecurityRuleWithFeatureCount[]> {
    const knex = getKnex();

    const query = knex
      .select(
        'sr.security_rule_id',
        'sr.security_category_id',
        'sc.name as category_name',
        'sr.name',
        'sr.description',
        'sr.is_active',
        knex.raw('COALESCE(SUM(rb_cardinality(assignment.assigned_feature_ids)), 0)::integer AS feature_count')
      )
      .from('security_rule as sr')
      .innerJoin('security_category as sc', function () {
        this.on('sr.security_category_id', '=', 'sc.security_category_id').andOnNull('sc.record_end_date');
      })
      .leftJoin('submission_upload_security_assignment as assignment', function () {
        this.on('assignment.security_rule_id', '=', 'sr.security_rule_id').andOnNull('assignment.record_end_date');
      })
      .whereNull('sr.record_end_date')
      .groupBy(
        'sr.security_rule_id',
        'sr.security_category_id',
        'sc.name',
        'sr.name',
        'sr.description',
        'sr.is_active'
      );

    if (filters?.search) {
      query.whereILike('sr.name', `%${filters.search}%`);
    }

    if (filters?.security_category_id) {
      query.where('sr.security_category_id', filters.security_category_id);
    }

    if (pagination) {
      this.applyPagination(query, pagination);
    }

    const response = await this.connection.knex(query, SecurityRuleWithFeatureCount);
    return response.rows;
  }

  /**
   * Get total count of active security rules matching optional filters.
   *
   * @param {SecurityRuleFilters} [filters] Optional name search and security category to limit the rules to.
   * @return {Promise<number>}
   * @throws {ApiExecuteSQLError} If the count query returns an unexpected row count.
   * @memberof SecurityRuleRepository
   */
  async getSecurityRulesCount(filters?: SecurityRuleFilters): Promise<number> {
    const knex = getKnex();

    const query = knex
      .select(knex.raw('count(*)::integer as count'))
      .from('security_rule')
      .whereNull('record_end_date');

    if (filters?.search) {
      query.whereILike('name', `%${filters.search}%`);
    }

    if (filters?.security_category_id) {
      query.where('security_category_id', filters.security_category_id);
    }

    const response = await this.connection.knex(query, CountResult);
    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get security rules count');
    }
    return response.rows[0].count;
  }

  /**
   * Insert a new security rule record.
   *
   * @param {CreateSecurityRule} data
   * @return {Promise<SecurityRule>}
   * @throws {ApiExecuteSQLError} If the insert does not affect exactly one row.
   * @memberof SecurityRuleRepository
   */
  async insertSecurityRule(data: CreateSecurityRule): Promise<SecurityRule> {
    const knex = getKnex();
    const insertData = {
      security_category_id: data.security_category_id,
      name: data.name,
      description: data.description,
      is_active: data.is_active,
      policy_id: null
    };

    const query = knex
      .table('security_rule')
      .insert(insertData)
      .returning(['security_rule_id', 'security_category_id', 'name', 'description', 'is_active']);

    const response = await this.connection.knex(query, SecurityRule);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert security rule', [
        'SecurityRuleRepository->insertSecurityRule',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get a single active security rule by ID.
   *
   * @param {number} securityRuleId - The ID of the rule to retrieve.
   * @return {Promise<SecurityRule>}
   * @throws {ApiNotFoundError} If no active rule exists for the ID.
   * @throws {ApiExecuteSQLError} If an unexpected row count is returned.
   * @memberof SecurityRuleRepository
   */
  async getSecurityRule(securityRuleId: number): Promise<SecurityRule> {
    const knex = getKnex();
    const query = knex
      .from('security_rule')
      .select(['security_rule_id', 'security_category_id', 'name', 'description', 'is_active'])
      .whereNull('record_end_date')
      .where('security_rule_id', securityRuleId);

    const response = await this.connection.knex(query, SecurityRule);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Security rule not found', [
        'SecurityRuleRepository->getSecurityRule',
        { securityRuleId }
      ]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'SecurityRuleRepository->getSecurityRule',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Update an active security rule record.
   *
   * @param {number} securityRuleId
   * @param {UpdateSecurityRule} data
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} If the update does not affect exactly one row.
   * @memberof SecurityRuleRepository
   */
  async updateSecurityRule(securityRuleId: number, data: UpdateSecurityRule): Promise<void> {
    const knex = getKnex();
    const query = knex
      .table('security_rule')
      .update({
        security_category_id: data.security_category_id,
        name: data.name,
        description: data.description,
        is_active: data.is_active
      })
      .whereNull('record_end_date')
      .where('security_rule_id', securityRuleId);

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update security rule', [
        'SecurityRuleRepository->updateSecurityRule',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Soft delete an active security rule record.
   *
   * @param {number} securityRuleId
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} If the delete does not affect exactly one row.
   * @memberof SecurityRuleRepository
   */
  async deleteSecurityRule(securityRuleId: number): Promise<void> {
    const knex = getKnex();
    const query = knex
      .table('security_rule')
      .update({ record_end_date: knex.fn.now() })
      .whereNull('record_end_date')
      .where('security_rule_id', securityRuleId)
      .returning(['security_rule_id']);

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to delete security rule', [
        'SecurityRuleRepository->deleteSecurityRule',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Count the features the given rule is assigned to: the features named by the rule's assignment rows that have no
   * end date. A future-dated assignment, one on an unpublished upload and one on a superseded feature all count.
   *
   * Used by the rule-delete guard to prevent deleting rules that are still applied to features.
   * @param {number} securityRuleId
   * @return {Promise<number>}
   * @throws {ApiExecuteSQLError} If the count query returns an unexpected row count.
   * @memberof SecurityRuleRepository
   */
  async getActiveAppliedFeatureCount(securityRuleId: number): Promise<number> {
    const knex = getKnex();
    const query = knex
      .select(knex.raw('COALESCE(SUM(rb_cardinality(assigned_feature_ids)), 0)::integer as count'))
      .from('submission_upload_security_assignment')
      .where('security_rule_id', securityRuleId)
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, CountResult);
    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get active applied feature count for security rule');
    }
    return response.rows[0].count;
  }
}
