import { IDBConnection } from '../../database/db';
import { isUrnNarrowedToSubmissionOrFeature, normalizeFeatureUrn } from '../../database/urn-utils';
import { ApiConflictError, ApiValidationError } from '../../errors/api-error';
import {
  CreatePolicyStatement,
  PolicyEffect,
  PolicyStatement,
  UpdatePolicyStatement
} from '../../models/policy-statement';
import { PolicyRepository } from '../../repositories/authorization/policy-repository';
import {
  ActivePolicyStatementWithExpression,
  PolicyStatementRepository
} from '../../repositories/authorization/policy-statement-repository';
import { TeamPolicyRepository } from '../../repositories/authorization/team-policy-repository';
import { PolicyExpressionRepository } from '../../repositories/policy-expression-repository';
import { DBService } from '../db-service';
import { SecurityScopeService } from './security-scope-service';

const DENY_STATEMENT_ON_DATA_REQUEST_POLICY_MESSAGE =
  "A data request's policy cannot have a deny statement. Narrow it with allow statements and expressions.";

const NARROWED_STATEMENT_ON_DATA_REQUEST_POLICY_MESSAGE =
  "A data request's policy applies statements by feature type only. Use urn:*:<feature type>:* and narrow it with an expression.";

export class PolicyStatementService extends DBService {
  policyStatementRepository: PolicyStatementRepository;
  policyRepository: PolicyRepository;
  policyExpressionRepository: PolicyExpressionRepository;
  securityScopeService: SecurityScopeService;
  teamPolicyRepository: TeamPolicyRepository;

  constructor(connection: IDBConnection) {
    super(connection);
    this.policyStatementRepository = new PolicyStatementRepository(connection);
    this.policyRepository = new PolicyRepository(connection);
    this.policyExpressionRepository = new PolicyExpressionRepository(connection);
    this.securityScopeService = new SecurityScopeService(connection);
    this.teamPolicyRepository = new TeamPolicyRepository(connection);
  }

  /**
   * Create a policy statement and refresh derived team access for the policy.
   *
   * The statement stores a reusable `security_scope_id` derived from the URN.
   * Creating a statement does not directly mutate anchors; anchor jobs are
   * queued through policy materialization when the policy has approved team
   * access.
   *
   * A deny statement, and a statement whose URN names a submission or a feature, are refused on a
   * data request's policy: its release is built with no requester access filter and applies allow
   * statements only, by feature type and expression.
   *
   * @param {CreatePolicyStatement} policyStatementData - Data required to create a new policy statement.
   * @return {Promise<PolicyStatement>} - The created policy statement record.
   * @throws {ApiConflictError} When a data request owns the policy and the effect is deny, or the URN
   *   has a submission or feature part other than `*`.
   * @memberof PolicyStatementService
   */
  async createPolicyStatement(policyStatementData: CreatePolicyStatement): Promise<PolicyStatement> {
    const dataRequestRefusalMessage = this.getDataRequestRefusalMessage(
      policyStatementData.effect,
      policyStatementData.submission_feature_urn
    );
    if (dataRequestRefusalMessage) {
      await this.assertPolicyNotOwnedByDataRequest(policyStatementData.policy_id, dataRequestRefusalMessage);
    }

    if (policyStatementData.policy_expression_id) {
      await this.assertPolicyExpressionBelongsToPolicy(
        policyStatementData.policy_id,
        policyStatementData.policy_expression_id
      );
    }

    const securityScope = await this.securityScopeService.ensureSecurityScope(
      policyStatementData.submission_feature_urn
    );
    const statement = await this.policyStatementRepository.insertPolicyStatement({
      policy_id: policyStatementData.policy_id,
      effect: policyStatementData.effect,
      security_scope_id: securityScope.security_scope_id,
      policy_expression_id: policyStatementData.policy_expression_id
    });

    await this.securityScopeService.refreshAccessForPolicy(statement.policy_id);

    return statement;
  }

  /**
   * Retrieve a policy statement record
   *
   * @param {string} policyStatementId - The ID of the policy statement to fetch.
   * @return {Promise<PolicyStatement>} - The policy statement record.
   * @memberof PolicyStatementService
   */
  getPolicyStatement(policyStatementId: string): Promise<PolicyStatement> {
    return this.policyStatementRepository.getPolicyStatement(policyStatementId);
  }

  /**
   * Retrieve multiple policy statement records for a policy
   *
   * @param {string} policyId - The ID of the policy to fetch statements for.
   * @return {Promise<PolicyStatement[]>} - The policy statement records.
   * @memberof PolicyStatementService
   */
  getPolicyStatements(policyId: string): Promise<PolicyStatement[]> {
    return this.policyStatementRepository.getPolicyStatements(policyId);
  }

  /**
   * Retrieve all active policy statements for a policy with their optional linked
   * expression ids in a single roundtrip.
   *
   * Used by the download pipeline to drive per-feature-type Parquet generation:
   * each row produces one Parquet file, and the linked expression id selects
   * between expression-tree evaluation and a broad feature-type projection.
   *
   * @param {string} policyId - The policy id whose active statements to fetch.
   * @return {Promise<ActivePolicyStatementWithExpression[]>} Active statements with optional expression ids.
   * @memberof PolicyStatementService
   */
  getActiveStatementsWithExpressionByPolicyId(policyId: string): Promise<ActivePolicyStatementWithExpression[]> {
    return this.policyStatementRepository.getActiveStatementsWithExpressionByPolicyId(policyId);
  }

  /**
   * Update a policy statement and refresh derived team access when its access
   * envelope changes.
   *
   * Changes to `policy_expression_id` only affect export filtering and do not
   * rebuild standing access. Changes to the policy id, effect, URN, or record
   * end date can change team grants, so the owning policy access cache is
   * refreshed. Scope anchors are retained as reusable cache rows.
   *
   * An update that sets the effect to deny, or sets a URN that names a submission or a feature, is
   * refused on a data request's policy: its release applies allow statements only, by feature type
   * and expression. An update that includes neither the effect nor the URN is not refused,
   * whatever is stored.
   *
   * @param {string} policyStatementId - The ID of the policy statement to update.
   * @param {UpdatePolicyStatement} policyStatementData - Partial data to update the policy statement record.
   * @return {Promise<PolicyStatement>} - The updated policy statement record.
   * @throws {ApiConflictError} When a data request owns the policy and the update sets the effect to
   *   deny, or sets a URN with a submission or feature part other than `*`.
   * @memberof PolicyStatementService
   */
  async updatePolicyStatement(
    policyStatementId: string,
    policyStatementData: UpdatePolicyStatement
  ): Promise<PolicyStatement> {
    const existingStatement = await this.policyStatementRepository.getPolicyStatement(policyStatementId);
    this.assertStatementStaysOnPolicy(existingStatement, policyStatementData);
    const scopeFieldsChanged = this.hasScopeDefiningStatementChange(existingStatement, policyStatementData);
    const targetPolicyId = policyStatementData.policy_id ?? existingStatement.policy_id;

    const dataRequestRefusalMessage = this.getDataRequestRefusalMessage(
      policyStatementData.effect,
      policyStatementData.submission_feature_urn
    );
    if (dataRequestRefusalMessage) {
      await this.assertPolicyNotOwnedByDataRequest(targetPolicyId, dataRequestRefusalMessage);
    }

    if (policyStatementData.policy_expression_id) {
      await this.assertPolicyExpressionBelongsToPolicy(targetPolicyId, policyStatementData.policy_expression_id);
    }

    const securityScope =
      policyStatementData.submission_feature_urn === undefined
        ? null
        : await this.securityScopeService.ensureSecurityScope(policyStatementData.submission_feature_urn);

    const statement = await this.policyStatementRepository.updatePolicyStatement(policyStatementId, {
      policy_id: policyStatementData.policy_id,
      effect: policyStatementData.effect,
      security_scope_id: securityScope?.security_scope_id,
      policy_expression_id: policyStatementData.policy_expression_id,
      record_end_date: policyStatementData.record_end_date
    });

    if (scopeFieldsChanged) {
      const policyIdsToRefresh = new Set([statement.policy_id]);
      if (existingStatement.policy_id !== statement.policy_id) {
        policyIdsToRefresh.add(existingStatement.policy_id);
      }
      for (const policyId of policyIdsToRefresh) {
        await this.securityScopeService.refreshAccessForPolicy(policyId);
      }
    }

    return statement;
  }

  /**
   * Soft-delete a policy statement and rebuild affected team grants.
   *
   * Access is revoked by re-deriving `team_security_scope` from the remaining
   * active approved policy chain. `security_scope_anchor` rows are left intact
   * because anchors are reusable cache entries and do not grant access alone.
   *
   * @param {string} policyStatementId - The id of the policy statement to delete
   * @return {Promise<void>}
   * @memberof PolicyStatementService
   */
  async deletePolicyStatement(policyStatementId: string): Promise<void> {
    const statement = await this.policyStatementRepository.getPolicyStatement(policyStatementId);
    const affectedTeamIds = await this.getTeamIdsForPolicy(statement.policy_id);

    await this.policyStatementRepository.deletePolicyStatement(policyStatementId);
    await this.securityScopeService.rebuildTeamSecurityScopesForTeams(affectedTeamIds);
  }

  /**
   * Determine whether an update changes the standing-access envelope of a
   * policy statement.
   *
   * Policy-expression link changes are intentionally excluded because linked
   * expressions narrow exports/search result selection; they do not define
   * which teams have standing access to a scope.
   *
   * @private
   * @param {PolicyStatement} existingStatement - Current persisted statement row.
   * @param {UpdatePolicyStatement} policyStatementData - Incoming partial update.
   * @return {boolean} True when derived team access should be refreshed.
   * @memberof PolicyStatementService
   */
  private hasScopeDefiningStatementChange(
    existingStatement: PolicyStatement,
    policyStatementData: UpdatePolicyStatement
  ): boolean {
    return (
      (policyStatementData.policy_id !== undefined && policyStatementData.policy_id !== existingStatement.policy_id) ||
      (policyStatementData.effect !== undefined && policyStatementData.effect !== existingStatement.effect) ||
      (policyStatementData.submission_feature_urn !== undefined &&
        normalizeFeatureUrn(policyStatementData.submission_feature_urn) !== existingStatement.submission_feature_urn) ||
      policyStatementData.record_end_date !== undefined
    );
  }

  /**
   * Fetch team ids linked to a policy.
   *
   * Used before statement deletion so team scope grants can be rebuilt after
   * the source statement is soft-deleted.
   *
   * @private
   * @param {string} policyId - Policy UUID whose linked teams should be fetched.
   * @return {Promise<string[]>} Team UUIDs linked to the policy.
   * @memberof PolicyStatementService
   */
  private async getTeamIdsForPolicy(policyId: string): Promise<string[]> {
    const teamPolicies = await this.teamPolicyRepository.getTeamPolicies({ policyIds: [policyId] });
    return teamPolicies.map((teamPolicy) => teamPolicy.team_id);
  }

  /**
   * The reason a data request's release could not apply a statement with the given effect and URN,
   * or null when it could.
   *
   * A release is built from the request's policy with no requester access filter, from allow
   * statements only, by feature type and expression. A deny statement, or a URN that names a
   * submission or a feature, would be stored and shown but not applied, so the data it was meant
   * to keep out would still be in the release. Other downloads keep the requester's access filter,
   * and a submission download's own statement names its submission, so they are not refused.
   *
   * @private
   * @param {PolicyEffect} [effect] - The statement's effect, when the write sets it.
   * @param {string} [submissionFeatureUrn] - The statement's URN, when the write sets it.
   * @return {string | null} The refusal message, or null when a release applies the statement.
   * @memberof PolicyStatementService
   */
  private getDataRequestRefusalMessage(effect?: PolicyEffect, submissionFeatureUrn?: string): string | null {
    if (effect === PolicyEffect.DENY) {
      return DENY_STATEMENT_ON_DATA_REQUEST_POLICY_MESSAGE;
    }

    if (submissionFeatureUrn !== undefined && isUrnNarrowedToSubmissionOrFeature(submissionFeatureUrn)) {
      return NARROWED_STATEMENT_ON_DATA_REQUEST_POLICY_MESSAGE;
    }

    return null;
  }

  /**
   * Assert that no data request owns a policy, before a statement its release cannot apply is
   * stored on it.
   *
   * @private
   * @param {string} policyId - Policy UUID the statement would belong to.
   * @param {string} message - Why a release cannot apply the statement, shown to the caller.
   * @return {Promise<void>}
   * @throws {ApiConflictError} When a data request owns the policy.
   * @memberof PolicyStatementService
   */
  private async assertPolicyNotOwnedByDataRequest(policyId: string, message: string): Promise<void> {
    const dataRequest = await this.policyRepository.findPolicyDataRequest(policyId);

    if (!dataRequest) {
      return;
    }

    throw new ApiConflictError(message, [
      'PolicyStatementService->assertPolicyNotOwnedByDataRequest',
      { policyId, dataRequestId: dataRequest.data_request_id }
    ]);
  }

  /**
   * Assert that a policy expression belongs to the same policy as the statement.
   *
   * Statement expressions are policy-scoped reusable filters. Linking an
   * expression from another policy would make the statement reference data
   * outside its policy ownership boundary.
   *
   * @private
   * @param {string} policyId - Policy UUID expected to own the expression.
   * @param {string} policyExpressionId - Policy expression UUID to validate.
   * @return {Promise<void>}
   * @throws {ApiValidationError} When the expression belongs to another policy.
   * @memberof PolicyStatementService
   */
  private async assertPolicyExpressionBelongsToPolicy(policyId: string, policyExpressionId: string): Promise<void> {
    const policyExpression = await this.policyExpressionRepository.getPolicyExpressionById(policyExpressionId);

    if (policyExpression.policy_id !== policyId) {
      throw new ApiValidationError('Policy expression does not belong to the policy statement policy', [
        'PolicyStatementService->assertPolicyExpressionBelongsToPolicy',
        { policyId, policyExpressionId }
      ]);
    }
  }

  /**
   * Assert that an update does not move a statement to another policy.
   *
   * Moving statements between policies would make cache reconciliation ambiguous:
   * callers need to know which policy lost access and which policy gained it.
   * Current mutation paths keep the policy stable and reject attempted moves.
   *
   * @private
   * @param {PolicyStatement} existingStatement - Current persisted statement row.
   * @param {UpdatePolicyStatement} policyStatementData - Incoming partial update.
   * @return {void}
   * @throws {ApiValidationError} When the update requests a different policy id.
   * @memberof PolicyStatementService
   */
  private assertStatementStaysOnPolicy(
    existingStatement: PolicyStatement,
    policyStatementData: UpdatePolicyStatement
  ): void {
    if (policyStatementData.policy_id === undefined || policyStatementData.policy_id === existingStatement.policy_id) {
      return;
    }

    throw new ApiValidationError('Policy statement cannot be moved to a different policy', [
      'PolicyStatementService->assertStatementStaysOnPolicy',
      {
        policyStatementId: existingStatement.policy_statement_id,
        currentPolicyId: existingStatement.policy_id,
        requestedPolicyId: policyStatementData.policy_id
      }
    ]);
  }
}
