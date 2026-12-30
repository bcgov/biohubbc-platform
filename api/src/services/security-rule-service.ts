import { IDBConnection } from '../database/db';
import { ApiConflictError, ApiValidationError } from '../errors/api-error';
import {
  CreateSecurityRule,
  SecurityRule,
  SecurityRuleDetail,
  SecurityRuleFilters,
  SecurityRulePayload,
  SecurityRuleWithExpression,
  SecurityRuleWithFeatureCount,
  UpdateSecurityRule
} from '../models/security-rule';
import { SecurityCategoryRepository } from '../repositories/security-category-repository';
import { SecurityRuleRepository } from '../repositories/security-rule-repository';
import { getUnique } from '../utils/unique';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { DBService } from './db-service';
import { ExpressionTreeService } from './expression-tree-service';

/**
 * Service for `security_rule` CRUD operations.
 *
 * @export
 * @class SecurityRuleService
 * @extends {DBService}
 */
export class SecurityRuleService extends DBService {
  securityRuleRepository: SecurityRuleRepository;
  securityCategoryRepository: SecurityCategoryRepository;
  expressionTreeService: ExpressionTreeService;

  constructor(connection: IDBConnection) {
    super(connection);
    this.securityRuleRepository = new SecurityRuleRepository(connection);
    this.securityCategoryRepository = new SecurityCategoryRepository(connection);
    this.expressionTreeService = new ExpressionTreeService(connection);
  }

  /**
   * Gets security rules eligible for automatic screening, each with the id of its active expression.
   *
   * A rule is screenable when it and its category are not soft-deleted (`record_end_date IS NULL`)
   * and `is_active = true`. Admins can opt individual rules out of
   * screening without soft-deleting them.
   *
   * @return {Promise<SecurityRuleWithExpression[]>} Screenable rules; `expression_id` is null for a rule with no active expression.
   * @memberof SecurityRuleService
   */
  async getScreenableSecurityRules(): Promise<SecurityRuleWithExpression[]> {
    return this.securityRuleRepository.getScreenableSecurityRules();
  }

  /**
   * Assert that each requested rule and its category have not been deleted, reading every rule in one query.
   * Rules opted out of automatic screening remain valid for manual assignments.
   *
   * @param {number[]} securityRuleIds Rules requested for assignment.
   * @returns {Promise<void>} Resolves when every requested rule is available.
   * @throws {ApiValidationError} When a rule is missing or its rule/category is deleted.
   * @memberof SecurityRuleService
   */
  async assertSecurityRulesValid(securityRuleIds: number[]): Promise<void> {
    const requestedIds = getUnique(securityRuleIds);
    if (!requestedIds.length) {
      return;
    }

    const rules = await this.securityRuleRepository.getSecurityRulesWithCategory(requestedIds);
    const availableRules = rules.filter(
      (rule) => rule.record_end_date === null && rule.category_record_end_date === null
    );
    if (availableRules.length !== requestedIds.length) {
      throw new ApiValidationError('One or more security rules are unavailable.', [{ securityRuleIds }]);
    }
  }

  /**
   * Get paginated security rules with a count of associated active submission features.
   *
   * @param {SecurityRuleFilters} [filters] Optional name search and security category to limit the rules to.
   * @param {ApiPaginationOptions} [pagination]
   * @return {Promise<SecurityRuleWithFeatureCount[]>}
   * @memberof SecurityRuleService
   */
  async getSecurityRulesWithFeatureCount(
    filters?: SecurityRuleFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SecurityRuleWithFeatureCount[]> {
    return this.securityRuleRepository.getSecurityRulesWithFeatureCount(filters, pagination);
  }

  /**
   * Get total count of active security rules matching optional filters.
   *
   * @param {SecurityRuleFilters} [filters] Optional name search and security category to limit the rules to.
   * @return {Promise<number>}
   * @memberof SecurityRuleService
   */
  async getSecurityRulesCount(filters?: SecurityRuleFilters): Promise<number> {
    return this.securityRuleRepository.getSecurityRulesCount(filters);
  }

  /**
   * Create a new security rule record with its expression, if it has one. Validates that the referenced category
   * exists first.
   *
   * @param {CreateSecurityRule} data
   * @return {Promise<SecurityRuleDetail>}
   * @throws {ApiNotFoundError} If the referenced security category, or a property in the expression, does not exist.
   * @throws {HTTP400} If the expression is invalid.
   * @memberof SecurityRuleService
   */
  async createSecurityRule(data: CreateSecurityRule): Promise<SecurityRuleDetail> {
    await this.securityCategoryRepository.getSecurityCategory(data.security_category_id);

    const payload = await this.getSecurityRulePayload(data);
    const created = await this.securityRuleRepository.insertSecurityRule(payload);

    return this.getSecurityRule(created.security_rule_id);
  }

  /**
   * Get a single active security rule by ID with its expression, for editing.
   *
   * @param {number} securityRuleId
   * @return {Promise<SecurityRuleDetail>} The rule; `expression` is null when it has no active expression.
   * @throws {ApiNotFoundError} If no active rule exists for the ID.
   * @memberof SecurityRuleService
   */
  async getSecurityRule(securityRuleId: number): Promise<SecurityRuleDetail> {
    const securityRule = await this.securityRuleRepository.getSecurityRule(securityRuleId);
    const expression = securityRule.expression_id
      ? await this.expressionTreeService.readExpressionTree(securityRule.expression_id)
      : null;

    return { ...securityRule, expression };
  }

  /**
   * Update a security rule record by ID and return the updated record.
   * Validates that the referenced category exists before updating. A null expression removes the rule's expression.
   *
   * @param {number} securityRuleId
   * @param {UpdateSecurityRule} data
   * @return {Promise<SecurityRuleDetail>}
   * @throws {ApiNotFoundError} If the rule, the referenced category, or a property in the expression, does not exist.
   * @throws {ApiConflictError} If the rule has changed since the given `revision_count`.
   * @throws {HTTP400} If the expression is invalid.
   * @memberof SecurityRuleService
   */
  async updateSecurityRule(securityRuleId: number, data: UpdateSecurityRule): Promise<SecurityRuleDetail> {
    await this.securityCategoryRepository.getSecurityCategory(data.security_category_id);

    const current = await this.securityRuleRepository.getSecurityRule(securityRuleId);
    const payload = await this.getSecurityRulePayload(data, current);
    await this.securityRuleRepository.updateSecurityRule(securityRuleId, {
      ...payload,
      revision_count: data.revision_count
    });

    return this.getSecurityRule(securityRuleId);
  }

  /**
   * Assert that the security rule is not actively applied to any submission features. Throws if it is.
   *
   * @param {number} securityRuleId
   * @return {Promise<void>}
   * @throws {ApiConflictError} If the rule is still applied to one or more features.
   * @memberof SecurityRuleService
   */
  async assertSecurityRuleIsUnused(securityRuleId: number): Promise<void> {
    const count = await this.securityRuleRepository.getActiveAppliedFeatureCount(securityRuleId);

    if (count > 0) {
      throw new ApiConflictError('Cannot delete a security rule that is still applied to one or more features', [
        'SecurityRuleService->assertSecurityRuleIsUnused',
        { securityRuleId, count }
      ]);
    }
  }

  /**
   * Soft-delete a security rule by ID.
   *
   * @param {number} securityRuleId
   * @return {Promise<void>}
   * @throws {ApiConflictError} If the rule is still applied to one or more features.
   * @throws {ApiExecuteSQLError} If the delete does not affect exactly one row.
   * @memberof SecurityRuleService
   */
  async deleteSecurityRule(securityRuleId: number): Promise<void> {
    await this.assertSecurityRuleIsUnused(securityRuleId);
    await this.securityRuleRepository.deleteSecurityRule(securityRuleId);
  }

  /**
   * Build the columns to write from a security rule request.
   *
   * @private
   * @param {CreateSecurityRule | UpdateSecurityRule} data Security rule request.
   * @param {SecurityRule} [current] The rule being updated. Its expression is kept, without being checked again, when the
   * request does not change it. Switching the rule on does check it, because one failing rule stops all screening.
   * @return {Promise<SecurityRulePayload>} Columns to write.
   * @memberof SecurityRuleService
   */
  private async getSecurityRulePayload(
    data: CreateSecurityRule | UpdateSecurityRule,
    current?: SecurityRule
  ): Promise<SecurityRulePayload> {
    const { name, description, security_category_id, is_active, expression } = data;
    const fields = { name, description, security_category_id, is_active };

    if (!expression) {
      return { ...fields, expression_id: null };
    }

    const isSwitchedOn = is_active && !current?.is_active;
    const { expression_id } =
      current?.expression_id && !isSwitchedOn
        ? await this.expressionTreeService.updateExpressionTree(current.expression_id, expression)
        : await this.expressionTreeService.writeExpressionTree(expression);

    return { ...fields, expression_id };
  }
}
