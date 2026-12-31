import { z } from 'zod';
import { ExpressionTree } from './expression-tree';

/**
 * One rule in the ordered list of a calculated feature property. Its property and value are held by the predicate.
 */
export const FeaturePropertyRule = z.object({
  feature_property_rule_id: z.guid(),
  predicate_id: z.guid(),
  expression_id: z.guid(),
  expression_result: z.boolean(),
  sort: z.number()
});
export type FeaturePropertyRule = z.infer<typeof FeaturePropertyRule>;

/**
 * Value a rule sets. A taxon is given as its ITIS TSN or scientific name, and is always read back as the TSN.
 */
export const FeaturePropertyRuleValue = z.union([z.string(), z.number(), z.boolean()]);
export type FeaturePropertyRuleValue = z.infer<typeof FeaturePropertyRuleValue>;

/**
 * Rule with its value and expression, both of which can be saved again.
 *
 * The expression means the same as the one that was saved, but clause order, grouping and the way a taxon is named may
 * differ, so the two should not be compared to detect a change.
 */
export interface FeaturePropertyRuleDetail {
  feature_property_rule_id: string;
  sort: number;
  value: FeaturePropertyRuleValue;
  expression: ExpressionTree;
  expression_result: boolean;
}

/**
 * Rule to save. Its position comes from its place in the list, and its property from the list it is saved in.
 */
export interface FeaturePropertyRuleRequest {
  value: FeaturePropertyRuleValue;
  expression: ExpressionTree;
  /** The result the expression must have for the rule to apply. Defaults to true. */
  expressionResult?: boolean;
}

/**
 * Rule as an administrator reads it. Its position is its place in the list.
 */
export type FeaturePropertyRuleListItem = Omit<FeaturePropertyRuleDetail, 'sort'>;

/**
 * Security rule whose expressions use a feature property.
 */
export interface FeaturePropertyRuleSecurityRule {
  security_rule_id: number;
  name: string;
}

/**
 * A property's rules in order, with the security rules that use the property.
 */
export interface FeaturePropertyRuleList {
  rules: FeaturePropertyRuleListItem[];
  security_rules: FeaturePropertyRuleSecurityRule[];
}

/**
 * Rule columns written on insert, with the value and expression stored as ids.
 */
export interface FeaturePropertyRulePayload {
  predicate_id: string;
  expression_id: string;
  expression_result: boolean;
  sort: number;
}
