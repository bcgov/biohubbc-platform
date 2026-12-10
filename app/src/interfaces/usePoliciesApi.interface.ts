import { ApiPaginationResponseParams } from 'types/pagination';
import { ExpressionTreeExpression } from './expression.interface';
import { ITeamPolicyDetails } from './useTeamPoliciesApi.interface';

export enum PolicyStatus {
  REQUESTED = 'requested',
  REVIEWED = 'reviewed',
  APPROVED = 'approved',
  DENIED = 'denied'
}

/**
 * Policy response shape without statements.
 */
export interface IPolicySummary {
  policy_id: string;
  name: string;
  description: string | null;
  status: PolicyStatus;
  /** When the policy ends, or null when it has no end date. Sent by the policies list and the single policy read, which include ended policies. */
  record_end_date?: string | null;
}

export interface IPolicy extends IPolicySummary {
  statements: IPolicyStatement[];
  expressions: IPolicyExpression[];
}

/**
 * One policy as the single policy read returns it: the policy, and the data request it belongs to.
 */
export interface IPolicyDetail extends IPolicy {
  /** The data request that owns the policy, or null when the policy belongs to no data request. */
  data_request_id: string | null;
}

export interface IPolicyStatement {
  policy_statement_id: string;
  policy_id: string;
  effect: 'allow' | 'deny';
  submission_feature_urn: string;
  policy_expression_id: string | null;
}

export interface IPolicyExpression {
  policy_expression_id: string;
  policy_id: string;
  expression_id: string;
  name: string | null;
  description: string | null;
  expression: ExpressionTreeExpression;
}

/**
 * Paginated policies response.
 */
export interface IPoliciesResponse {
  policies: IPolicyDetail[];
  pagination: ApiPaginationResponseParams;
}

/**
 * Paginated policy expressions response.
 */
export interface IPolicyExpressionsResponse {
  expressions: IPolicyExpression[];
  pagination: ApiPaginationResponseParams;
}

/**
 * Paginated policy teams response.
 */
export interface IPolicyTeamsResponse {
  teams: ITeamPolicyDetails[];
  pagination: ApiPaginationResponseParams;
}

/**
 * Create policy request payload.
 */
export interface ICreatePolicyRequest {
  name: string;
  description?: string;
  statements: ICreatePolicyStatementRequest[];
}

/**
 * Create policy statement request.
 */
export interface ICreatePolicyStatementRequest {
  effect: 'allow' | 'deny';
  submission_feature_urn: string;
  policy_expression_id?: string | null;
}

/**
 * Create policy expression request.
 */
export interface ICreatePolicyExpressionRequest {
  name: string;
  description?: string | null;
  expression: ExpressionTreeExpression;
}

/**
 * Update policy request payload.
 */
export interface IUpdatePolicyRequest {
  name: string;
  description?: string;
  status?: PolicyStatus;
}

/**
 * Update policy status request payload.
 */
export interface IUpdatePolicyStatusRequest {
  status: PolicyStatus;
}
