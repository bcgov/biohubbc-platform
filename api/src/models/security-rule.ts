import { z } from 'zod';
import { ExpressionTree } from './expression-tree';

export const SecurityRuleRecord = z.object({
  security_rule_id: z.number(),
  policy_id: z.guid().nullable(),
  name: z.string(),
  description: z.string(),
  is_active: z.boolean(),
  record_effective_date: z.string(),
  record_end_date: z.string().nullable(),
  create_date: z.string(),
  create_user: z.number(),
  update_date: z.string().nullable(),
  update_user: z.number().nullable(),
  revision_count: z.number()
});

export type SecurityRuleRecord = z.infer<typeof SecurityRuleRecord>;

/**
 * A screenable rule with the id of its active expression. Null means the rule has no expression to
 * evaluate, so screening skips it.
 */
export const SecurityRuleWithExpression = SecurityRuleRecord.pick({ security_rule_id: true, name: true }).extend({
  expression_id: z.guid().nullable()
});

export type SecurityRuleWithExpression = z.infer<typeof SecurityRuleWithExpression>;

export const SecurityRuleAndCategory = z.object({
  security_rule_id: z.number(),
  policy_id: z.guid().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  is_active: z.boolean(),
  record_effective_date: z.string(),
  record_end_date: z.string().nullable(),
  security_category_id: z.number(),
  category_name: z.string(),
  category_description: z.string().nullable(),
  category_record_effective_date: z.string(),
  category_record_end_date: z.string().nullable()
});

export type SecurityRuleAndCategory = z.infer<typeof SecurityRuleAndCategory>;

export const SecurityRuleWithFeatureCount = z.object({
  security_rule_id: z.number(),
  security_category_id: z.number(),
  category_name: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  is_active: z.boolean(),
  feature_count: z.number()
});

export type SecurityRuleWithFeatureCount = z.infer<typeof SecurityRuleWithFeatureCount>;

export const SecurityRule = z.object({
  security_rule_id: z.number(),
  security_category_id: z.number(),
  name: z.string(),
  description: z.string().nullable(),
  is_active: z.boolean(),
  expression_id: z.guid().nullable(),
  revision_count: z.number()
});

export type SecurityRule = z.infer<typeof SecurityRule>;

/**
 * Security rule with its expression read back as an API-shaped tree, for editing. Null means the rule has no active
 * expression, so screening skips it.
 */
export interface SecurityRuleDetail extends SecurityRule {
  expression: ExpressionTree | null;
}

/**
 * Create security rule request. The expression is always stated, and null creates a rule without one.
 */
export interface CreateSecurityRule {
  name: string;
  description: string;
  security_category_id: number;
  is_active: boolean;
  expression: ExpressionTree | null;
}

/**
 * Update security rule request. The expression is always stated, and null removes it. `revision_count` is the one the
 * rule was loaded with.
 */
export interface UpdateSecurityRule {
  name: string;
  description: string;
  security_category_id: number;
  is_active: boolean;
  expression: ExpressionTree | null;
  revision_count: number;
}

/**
 * Security rule columns written on insert and update, with the rule's expression stored as an expression id.
 */
export interface SecurityRulePayload {
  name: string;
  description: string;
  security_category_id: number;
  is_active: boolean;
  expression_id: string | null;
}

export interface SecuritySearchFilters {
  search?: string;
}

export interface SecurityRuleFilters {
  search?: string;
  security_category_id?: number;
}
