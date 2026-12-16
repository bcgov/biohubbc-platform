import { ExpressionTree } from '../../models/expression-tree';
import { Policy, PolicyStatus } from '../../models/policy';
import { PolicyExpression } from '../../models/policy-expression';
import { PolicyStatement } from '../../models/policy-statement';

/**
 * Optional filters when querying policies.
 */
export interface PolicyFilters {
  /**
   * Optional policy id filter.
   */
  policyId?: string;

  /**
   * Optional policy-name search term.
   */
  search?: string;
}

/**
 * A policy expression with its hydrated expression tree.
 */
export interface PolicyExpressionWithExpression extends PolicyExpression {
  expression: ExpressionTree;
}

/**
 * A policy with its statements.
 */
export interface PolicyWithStatements extends Policy {
  statements: PolicyStatement[];
  expressions: PolicyExpressionWithExpression[];
}

/**
 * One policy read by ID: the policy with its statements, and the data request it belongs to, or null when it belongs
 * to none.
 */
export type PolicyDetail = PolicyWithStatements & { data_request_id: string | null };

export type CacheFanOutTransition = {
  policyId: string;
  from: PolicyStatus;
  to: PolicyStatus;
};
