import { FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT, SupportedRulePropertyTypes } from '../constants/expression';
import { IDBConnection } from '../database/db';
import { ApiConflictError, ApiGeneralError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import { ExpressionTree } from '../models/expression-tree';
import {
  FeaturePropertyRuleDetail,
  FeaturePropertyRuleList,
  FeaturePropertyRuleRequest,
  FeaturePropertyRuleSecurityRule,
  FeaturePropertyRuleValue
} from '../models/feature-property-rule';
import { FeaturePropertyRuleRepository } from '../repositories/feature-property-rule-repository';
import { BlueprintFeatureTypePropertyService } from './blueprint-feature-type-property-service';
import { BlueprintService } from './blueprint-service';
import { DBService } from './db-service';
import { ExpressionTreeService } from './expression-tree-service';
import { FeaturePropertyService } from './feature-property-service';
import { SecurityRuleService } from './security-rule-service';

/**
 * Service for the rules of calculated feature properties. A property's rules are one ordered list, read and saved as a
 * whole.
 */
export class FeaturePropertyRuleService extends DBService {
  featurePropertyRuleRepository: FeaturePropertyRuleRepository;
  featurePropertyService: FeaturePropertyService;
  expressionTreeService: ExpressionTreeService;
  securityRuleService: SecurityRuleService;
  blueprintService: BlueprintService;
  blueprintFeatureTypePropertyService: BlueprintFeatureTypePropertyService;

  constructor(connection: IDBConnection) {
    super(connection);
    this.featurePropertyRuleRepository = new FeaturePropertyRuleRepository(connection);
    this.featurePropertyService = new FeaturePropertyService(connection);
    this.expressionTreeService = new ExpressionTreeService(connection);
    this.securityRuleService = new SecurityRuleService(connection);
    this.blueprintService = new BlueprintService(connection);
    this.blueprintFeatureTypePropertyService = new BlueprintFeatureTypePropertyService(connection);
  }

  /**
   * Get an active property's rules in order, with the security rules that use the property.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @returns {Promise<FeaturePropertyRuleList>} The property's rules, empty when it has none, and the security rules.
   * @throws {ApiNotFoundError} If the property does not exist or is retired.
   * @memberof FeaturePropertyRuleService
   */
  async getFeaturePropertyRuleList(featurePropertyId: number): Promise<FeaturePropertyRuleList> {
    await this.featurePropertyService.getFeatureProperty(featurePropertyId);

    const rules = await this.getFeaturePropertyRules(featurePropertyId);

    return this.buildFeaturePropertyRuleList(featurePropertyId, rules);
  }

  /**
   * Replace a property's rules with a new ordered list, and return what a read returns. An empty list removes them all.
   *
   * Calculated values are not worked out again, and security screening is not run again.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @param {FeaturePropertyRuleRequest[]} rules - The new rules, in order.
   * @returns {Promise<FeaturePropertyRuleList>} The saved rules, and the security rules that use the property.
   * @throws {ApiNotFoundError} If the property does not exist or is retired.
   * @throws {ApiValidationError} If the property cannot have rules, or a rule is invalid. See
   * `replaceFeaturePropertyRules`.
   * @throws {ApiConflictError} If the list is not empty and a Blueprint that is not retired requires the property.
   * @memberof FeaturePropertyRuleService
   */
  async updateFeaturePropertyRuleList(
    featurePropertyId: number,
    rules: FeaturePropertyRuleRequest[]
  ): Promise<FeaturePropertyRuleList> {
    const savedRules = await this.replaceFeaturePropertyRules(featurePropertyId, rules);

    return this.buildFeaturePropertyRuleList(featurePropertyId, savedRules);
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
   * have been stored. Saves of rules, for any property, wait for each other until that transaction ends, and a list
   * that is not empty makes Blueprint edits wait too, so it should end soon after.
   *
   * The rules of a retired property do not count in the checks on what rules depend on.
   *
   * @param {number} featurePropertyId - Feature property identifier.
   * @param {FeaturePropertyRuleRequest[]} rules - The new rules, in order.
   * @returns {Promise<FeaturePropertyRuleDetail[]>} The saved rules, in list order.
   * @throws {ApiNotFoundError} If the property does not exist or is retired.
   * @throws {ApiValidationError} If the list has too many conditions, the property cannot have rules, a value or
   * expression is invalid or uses something that does not exist, an expression is limited to one Blueprint assignment,
   * or the rules would depend on other rules.
   * @throws {ApiConflictError} If the list is not empty and a Blueprint that is not retired requires the property.
   * @memberof FeaturePropertyRuleService
   */
  async replaceFeaturePropertyRules(
    featurePropertyId: number,
    rules: FeaturePropertyRuleRequest[]
  ): Promise<FeaturePropertyRuleDetail[]> {
    this.assertClauseCountWithinLimit(rules);

    // Before any read, so that every check below sees what the previous save committed.
    await this.featurePropertyRuleRepository.lockFeaturePropertyRules();

    await this.assertFeaturePropertyCanHaveRules(featurePropertyId);

    // An empty list cannot depend on other rules, or leave a required property without a value, so the checks below are
    // not needed.
    if (rules.length === 0) {
      await this.featurePropertyRuleRepository.deleteFeaturePropertyRules(featurePropertyId);
      return [];
    }

    if (rules.some((rule) => this.hasBlueprintAssignment(rule.expression))) {
      throw new ApiValidationError('Rule expressions cannot be limited to one Blueprint assignment');
    }

    // Writing also validates the values and expressions, and the stored expressions are what the next check reads.
    const { predicateIds, expressionIds } = await this.writeRulePredicatesAndExpressions(featurePropertyId, rules);

    await this.assertRulesAreIndependent(featurePropertyId, expressionIds);

    // The locks are always taken in this order, rules and then Blueprints. Blueprint edits hold the Blueprint lock when
    // they check for rules, but they never take the rules lock, so the two cannot deadlock. Taken this late to keep
    // Blueprint edits waiting as briefly as possible, and before the read below so that it sees the last edit.
    await this.blueprintService.lockBlueprintAdministration();
    await this.assertFeaturePropertyIsNotRequired(featurePropertyId);

    // Only after every check, so that a refused list leaves the earlier rules as they were.
    await this.featurePropertyRuleRepository.deleteFeaturePropertyRules(featurePropertyId);
    await this.featurePropertyRuleRepository.insertFeaturePropertyRules(
      rules.map((rule, index) => ({
        predicate_id: predicateIds[index],
        expression_id: expressionIds[index],
        expression_result: rule.expressionResult ?? true,
        sort: index + 1
      }))
    );

    return this.getFeaturePropertyRules(featurePropertyId);
  }

  /**
   * Assert that none of the given properties has rules, so that a Blueprint can require them.
   *
   * The caller must hold the Blueprint administration lock, which a save of rules also takes, until its own change is
   * committed. The rules of a retired property do not count.
   *
   * @param {number[]} featurePropertyIds - Feature property identifiers.
   * @returns {Promise<void>}
   * @throws {ApiConflictError} If any of the properties has rules.
   * @memberof FeaturePropertyRuleService
   */
  async assertFeaturePropertiesHaveNoRules(featurePropertyIds: number[]): Promise<void> {
    const withRules = await this.featurePropertyRuleRepository.findFeaturePropertyIdsWithRules(featurePropertyIds);

    if (withRules.length > 0) {
      throw new ApiConflictError(
        'A Blueprint cannot require a property that has rules, because the rules may give it no value. Remove the rules first',
        withRules
      );
    }
  }

  /**
   * Assert that a list of rules is small enough to store in one save.
   *
   * @private
   * @param {FeaturePropertyRuleRequest[]} rules - The new rules.
   * @returns {void}
   * @throws {ApiValidationError} If the rules hold too many conditions and nested groups in total.
   * @memberof FeaturePropertyRuleService
   */
  private assertClauseCountWithinLimit(rules: FeaturePropertyRuleRequest[]): void {
    const countClauses = (expression: ExpressionTree): number =>
      expression.clauses.reduce(
        (count, clause) => count + 1 + (clause.type === 'expression' ? countClauses(clause) : 0),
        0
      );

    const clauseCount = rules.reduce((count, rule) => count + countClauses(rule.expression), 0);

    if (clauseCount > FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT) {
      throw new ApiValidationError(
        `The rules can hold at most ${FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT} conditions and nested groups in total`,
        [{ clauseCount }]
      );
    }
  }

  /**
   * Put a property's rules together with the security rules that use the property.
   *
   * @private
   * @param {number} featurePropertyId - Feature property identifier.
   * @param {FeaturePropertyRuleDetail[]} rules - The property's rules, in order.
   * @returns {Promise<FeaturePropertyRuleList>} The rules without their positions, and the security rules.
   * @memberof FeaturePropertyRuleService
   */
  private async buildFeaturePropertyRuleList(
    featurePropertyId: number,
    rules: FeaturePropertyRuleDetail[]
  ): Promise<FeaturePropertyRuleList> {
    return {
      rules: rules.map((rule) => ({
        feature_property_rule_id: rule.feature_property_rule_id,
        value: rule.value,
        expression: rule.expression,
        expression_result: rule.expression_result
      })),
      security_rules: await this.findSecurityRulesUsing(featurePropertyId)
    };
  }

  /**
   * Find the security rules used in screening whose expressions use a property, at any level of nesting.
   *
   * @private
   * @param {number} featurePropertyId - Feature property identifier.
   * @returns {Promise<FeaturePropertyRuleSecurityRule[]>} The security rules, each once, ordered by id.
   * @memberof FeaturePropertyRuleService
   */
  private async findSecurityRulesUsing(featurePropertyId: number): Promise<FeaturePropertyRuleSecurityRule[]> {
    const securityRules = await this.securityRuleService.getScreenableSecurityRules();
    const usedProperties = await this.expressionTreeService.getExpressionFeatureProperties(
      securityRules.flatMap((securityRule) => securityRule.expression_ids)
    );
    const expressionIdsUsingProperty = new Set(
      usedProperties
        .filter((property) => property.feature_property_id === featurePropertyId)
        .map((property) => property.expression_id)
    );

    return securityRules
      .filter((securityRule) => securityRule.expression_ids.some((id) => expressionIdsUsingProperty.has(id)))
      .map((securityRule) => ({ security_rule_id: securityRule.security_rule_id, name: securityRule.name }));
  }

  /**
   * Store the values of a property's new rules as predicates, and their expressions.
   *
   * @private
   * @param {number} featurePropertyId - Property the rules are for, already known to exist.
   * @param {FeaturePropertyRuleRequest[]} rules - The new rules, in order.
   * @returns {Promise<{ predicateIds: string[]; expressionIds: string[] }>} Stored ids, in the order of the rules.
   * @throws {ApiValidationError} If a value or expression is invalid, or uses something that does not exist.
   * @memberof FeaturePropertyRuleService
   */
  private async writeRulePredicatesAndExpressions(
    featurePropertyId: number,
    rules: FeaturePropertyRuleRequest[]
  ): Promise<{ predicateIds: string[]; expressionIds: string[] }> {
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

    try {
      const expressionIds = await this.expressionTreeService.writeExpressionTrees(rules.map((rule) => rule.expression));

      return { predicateIds, expressionIds };
    } catch (error) {
      // What is missing here is something a rule names, not the property being saved, so the rule is what is wrong.
      if (error instanceof ApiNotFoundError) {
        throw new ApiValidationError(error.message, error.errors);
      }

      throw error;
    }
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
   * Assert that no active Blueprint requires a property. Drafts and future Blueprints count; retired ones do not.
   *
   * Uploads of a submission that still defaults to a retired Blueprint are checked against it, so they need a submitted
   * value for the property whether or not it has rules.
   *
   * @private
   * @param {number} featurePropertyId - Property the rules are for.
   * @returns {Promise<void>}
   * @throws {ApiConflictError} If any Blueprint that is not retired requires the property.
   * @memberof FeaturePropertyRuleService
   */
  private async assertFeaturePropertyIsNotRequired(featurePropertyId: number): Promise<void> {
    const requiredBy = await this.blueprintFeatureTypePropertyService.findBlueprintsRequiringFeatureProperty(
      featurePropertyId
    );

    if (requiredBy.length > 0) {
      throw new ApiConflictError(
        'A property that a Blueprint requires cannot have rules, because the rules may give it no value. Make it optional if the Blueprint can still be edited. Otherwise publish a new version where it is optional, and retire this one',
        requiredBy
      );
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
