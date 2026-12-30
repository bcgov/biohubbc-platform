import { SupportedRulePropertyTypes } from '../constants/expression';
import { IDBConnection } from '../database/db';
import { ApiGeneralError, ApiValidationError } from '../errors/api-error';
import { ExpressionTree } from '../models/expression-tree';
import {
  FeaturePropertyRuleDetail,
  FeaturePropertyRuleRequest,
  FeaturePropertyRuleValue
} from '../models/feature-property-rule';
import { FeaturePropertyRuleRepository } from '../repositories/feature-property-rule-repository';
import { DBService } from './db-service';
import { ExpressionTreeService } from './expression-tree-service';
import { FeaturePropertyService } from './feature-property-service';

/**
 * Service for the rules of calculated feature properties. A property's rules are one ordered list, read and saved as a
 * whole.
 */
export class FeaturePropertyRuleService extends DBService {
  featurePropertyRuleRepository: FeaturePropertyRuleRepository;
  featurePropertyService: FeaturePropertyService;
  expressionTreeService: ExpressionTreeService;

  constructor(connection: IDBConnection) {
    super(connection);
    this.featurePropertyRuleRepository = new FeaturePropertyRuleRepository(connection);
    this.featurePropertyService = new FeaturePropertyService(connection);
    this.expressionTreeService = new ExpressionTreeService(connection);
  }

  /**
   * Get a property's rules in order, each with its value and expression.
   *
   * The property itself is not checked: one that has no rules, or does not exist, returns an empty list, and a retired
   * one returns the rules it still has stored. Code that applies rules must skip retired properties: the checks on what
   * rules depend on leave them out.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @returns {Promise<FeaturePropertyRuleDetail[]>} The property's rules, in list order.
   * @throws {ApiNotFoundError} If a rule's stored predicate or expression was ended.
   * @throws {ApiGeneralError} If a rule's stored predicate does not use Equals, or holds no usable value.
   * @memberof FeaturePropertyRuleService
   */
  async getFeaturePropertyRules(featurePropertyId: number): Promise<FeaturePropertyRuleDetail[]> {
    const rules = await this.featurePropertyRuleRepository.getFeaturePropertyRules(featurePropertyId);

    const [predicatesById, expressionsById] = await Promise.all([
      this.expressionTreeService.readPredicates(rules.map((rule) => rule.predicate_id)),
      this.expressionTreeService.readExpressionTrees(rules.map((rule) => rule.expression_id))
    ]);

    return rules.map((rule) => {
      const predicate = predicatesById.get(rule.predicate_id);
      const value = FeaturePropertyRuleValue.safeParse(predicate?.value);
      const expression = expressionsById.get(rule.expression_id);

      if (predicate?.operator !== 'Equals' || !value.success || !expression) {
        throw new ApiGeneralError('Invalid stored feature property rule', [
          'FeaturePropertyRuleService->getFeaturePropertyRules',
          { featurePropertyRuleId: rule.feature_property_rule_id }
        ]);
      }

      return {
        feature_property_rule_id: rule.feature_property_rule_id,
        sort: rule.sort,
        value: value.data,
        expression,
        expression_result: rule.expression_result
      };
    });
  }

  /**
   * Replace a property's rules with a new ordered list. An empty list removes them all.
   *
   * The caller owns the transaction and must roll it back when this throws, since predicates and expressions may already
   * have been stored. Saves of rules, for any property, wait for each other until that transaction ends, so it should
   * end soon after.
   *
   * The rules of a retired property do not count in the checks on what rules depend on.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @param {FeaturePropertyRuleRequest[]} rules - The new rules, in order.
   * @returns {Promise<FeaturePropertyRuleDetail[]>} The saved rules, in list order.
   * @throws {ApiNotFoundError} If the property, or one an expression uses, does not exist, or the property is retired.
   * @throws {ApiValidationError} If the property cannot have rules, a value or expression is invalid, an expression is
   * limited to one Blueprint assignment, or the rules would depend on other rules.
   * @memberof FeaturePropertyRuleService
   */
  async replaceFeaturePropertyRules(
    featurePropertyId: number,
    rules: FeaturePropertyRuleRequest[]
  ): Promise<FeaturePropertyRuleDetail[]> {
    // Before any read, so that every check below sees what the previous save committed.
    await this.featurePropertyRuleRepository.lockFeaturePropertyRules();

    await this.assertFeaturePropertyCanHaveRules(featurePropertyId);

    // An empty list has no rules that could depend on other rules, so the checks below are not needed.
    if (rules.length === 0) {
      await this.featurePropertyRuleRepository.deleteFeaturePropertyRules(featurePropertyId);
      return [];
    }

    if (rules.some((rule) => this.hasBlueprintAssignment(rule.expression))) {
      throw new ApiValidationError('Rule expressions cannot be limited to one Blueprint assignment');
    }

    // Writing also validates the values and expressions, and the stored expressions are what the next check reads.
    // Values and conditions are two separate inserts, so another kind of write that adds the same new predicates in the
    // other order can deadlock with this one. PostgreSQL then aborts one of them, and nothing of it is stored.
    const predicateIds = await this.expressionTreeService.writePredicates(
      rules.map((rule) => ({
        type: 'predicate',
        feature_property_id: featurePropertyId,
        blueprint_feature_type_property_id: null,
        operator: 'Equals',
        value: rule.value
      }))
    );
    const expressionIds = await this.expressionTreeService.writeExpressionTrees(rules.map((rule) => rule.expression));

    await this.assertRulesAreIndependent(featurePropertyId, expressionIds);

    // Only after every check, so that a refused list leaves the earlier rules as they were.
    await this.featurePropertyRuleRepository.deleteFeaturePropertyRules(featurePropertyId);
    await this.featurePropertyRuleRepository.insertFeaturePropertyRules(
      rules.map((rule, index) => ({
        predicate_id: predicateIds[index],
        expression_id: expressionIds[index],
        expression_result: rule.expression_result ?? true,
        sort: index + 1
      }))
    );

    return this.getFeaturePropertyRules(featurePropertyId);
  }

  /**
   * Assert that a property is active, calculated, and of a type rules can set a value for.
   *
   * @private
   * @param {number} featurePropertyId - Feature property identifier.
   * @returns {Promise<void>}
   * @throws {ApiNotFoundError} If the property does not exist or is retired.
   * @throws {ApiValidationError} If the property is not calculated, or its type is not supported.
   * @memberof FeaturePropertyRuleService
   */
  private async assertFeaturePropertyCanHaveRules(featurePropertyId: number): Promise<void> {
    const featureProperty = await this.featurePropertyService.getFeatureProperty(featurePropertyId);

    if (!featureProperty.calculated_value) {
      throw new ApiValidationError('Only a calculated property can have rules');
    }

    if (!SupportedRulePropertyTypes.has(featureProperty.type_name)) {
      throw new ApiValidationError(`Rules are not supported for properties of type ${featureProperty.type_name}`);
    }
  }

  /**
   * Whether any condition of an expression, at any level of nesting, is limited to one Blueprint assignment.
   *
   * @private
   * @param {ExpressionTree} expression - Expression tree to check.
   * @returns {boolean} True when a condition names a Blueprint assignment.
   * @memberof FeaturePropertyRuleService
   */
  private hasBlueprintAssignment(expression: ExpressionTree): boolean {
    return expression.clauses.some((clause) =>
      clause.type === 'expression'
        ? this.hasBlueprintAssignment(clause)
        : clause.blueprint_feature_type_property_id !== null
    );
  }

  /**
   * Assert that a property's new rules would not depend on other rules, nor other rules on them.
   *
   * No property with rules may use another, in either direction, so calculated values never depend on the order the
   * properties are worked out in.
   *
   * @private
   * @param {number} featurePropertyId - Property the rules are for.
   * @param {string[]} expressionIds - Stored expressions of the new rules.
   * @returns {Promise<void>}
   * @throws {ApiValidationError} If an expression uses the property itself or one that has rules, or if the rules of
   * another property use this one.
   * @memberof FeaturePropertyRuleService
   */
  private async assertRulesAreIndependent(featurePropertyId: number, expressionIds: string[]): Promise<void> {
    const usedProperties = await this.expressionTreeService.getExpressionFeatureProperties(expressionIds);
    const usedPropertyIds = [...new Set(usedProperties.map((property) => property.feature_property_id))];

    if (usedPropertyIds.includes(featurePropertyId)) {
      throw new ApiValidationError('The rules of a property cannot use the property itself');
    }

    const usedWithRules = await this.featurePropertyRuleRepository.findFeaturePropertyIdsWithRules(usedPropertyIds);

    if (usedWithRules.length > 0) {
      throw new ApiValidationError('Rules cannot use a property that has rules of its own', usedWithRules);
    }

    const usedBy = await this.featurePropertyRuleRepository.findFeaturePropertyIdsWithRulesUsing(featurePropertyId);

    if (usedBy.length > 0) {
      throw new ApiValidationError('A property used by the rules of another property cannot have rules', usedBy);
    }
  }
}
