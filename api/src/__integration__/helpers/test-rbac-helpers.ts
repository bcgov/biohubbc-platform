/**
 * Shared RBAC test helpers for integration tests that need security scopes,
 * teams, policies, and scope feature bitmaps.
 *
 * All functions accept an IDBConnection (transaction-scoped) so they participate
 * in the test's rollback isolation.
 */
import SQL from 'sql-template-strings';
import { IDBConnection } from '../../database/db';
import { PolicyStatus } from '../../models/policy';
import { PolicyEffect } from '../../models/policy-statement';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SecurityScopeUrn } from '../../services/access-policy/security-scope-service.interface';
import { computeScopeHash } from '../../utils/scope-hash';

/**
 * Mark a submission feature as secured.
 * Uses security_rule_id 1 from seed data.
 */
export async function secureFeature(connection: IDBConnection, submissionFeatureId: number): Promise<void> {
  const systemUserId = connection.systemUserId();
  await connection.sql(SQL`
    INSERT INTO submission_feature_security (submission_feature_id, security_rule_id, create_user)
    VALUES (${submissionFeatureId}, 1, ${systemUserId});
  `);
}

export async function createTeam(connection: IDBConnection, name: string): Promise<string> {
  const systemUserId = connection.systemUserId();
  const result = await connection.sql(SQL`
    INSERT INTO team (name, create_user)
    VALUES (${name}, ${systemUserId})
    RETURNING team_id;
  `);
  return result.rows[0].team_id;
}

export async function addTeamMember(connection: IDBConnection, teamId: string, systemUserId: number): Promise<void> {
  const apiUserId = connection.systemUserId();
  await connection.sql(SQL`
    INSERT INTO team_member (team_id, system_user_id, create_user)
    VALUES (${teamId}, ${systemUserId}, ${apiUserId});
  `);
}

/**
 * Insert a policy row. Defaults to `status='approved'` so existing callers that
 * only need a working access-policy do not have to thread the status through;
 * tests exercising the request → reviewed → approved lifecycle override it.
 *
 * The `status` parameter is cast to `biohub.policy_status` in SQL because pg
 * binds string parameters as `text`; without the explicit cast Postgres
 * rejects the INSERT (no implicit text → policy_status coercion).
 */
export async function createPolicy(
  connection: IDBConnection,
  name: string,
  status: PolicyStatus = 'approved'
): Promise<string> {
  const systemUserId = connection.systemUserId();
  const result = await connection.sql(SQL`
    INSERT INTO policy (name, status, create_user)
    VALUES (${name}, ${status}::biohub.policy_status, ${systemUserId})
    RETURNING policy_id;
  `);
  return result.rows[0].policy_id;
}

/**
 * Create a policy statement with the given URN.
 * The policy statement references a reusable security_scope row for its URN envelope.
 *
 * Defaults to `effect='allow'` so existing callers that grant access keep
 * their original shape; tests for DENY-only policies override the effect.
 *
 * The `effect` parameter is cast to `biohub.policy_effect` in SQL because pg
 * binds string parameters as `text`; without the explicit cast Postgres
 * rejects the INSERT (no implicit text → policy_effect coercion).
 */
export async function createPolicyStatement(
  connection: IDBConnection,
  policyId: string,
  urn: string,
  effect: PolicyEffect = PolicyEffect.ALLOW
): Promise<string> {
  const systemUserId = connection.systemUserId();
  const scopeHash = computeScopeHash(urn);
  const [, urnSubmissionId, urnFeatureType, urnFeatureId] = urn.split(':');
  const scopeResult = await connection.sql(SQL`
    INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id)
    VALUES (${scopeHash}, ${urnSubmissionId}, ${urnFeatureType}, ${urnFeatureId})
    ON CONFLICT (scope_hash) DO UPDATE SET scope_hash = EXCLUDED.scope_hash
    RETURNING security_scope_id;
  `);
  const securityScopeId = scopeResult.rows[0].security_scope_id;

  const result = await connection.sql(SQL`
    INSERT INTO policy_statement (policy_id, effect, security_scope_id, create_user)
    VALUES (${policyId}, ${effect}::biohub.policy_effect, ${securityScopeId}, ${systemUserId})
    RETURNING policy_statement_id;
  `);
  return result.rows[0].policy_statement_id;
}

export async function createTeamPolicy(connection: IDBConnection, teamId: string, policyId: string): Promise<string> {
  const systemUserId = connection.systemUserId();
  const result = await connection.sql(SQL`
    INSERT INTO team_policy (team_id, policy_id, create_user)
    VALUES (${teamId}, ${policyId}, ${systemUserId})
    RETURNING team_policy_id;
  `);
  return result.rows[0].team_policy_id;
}

/**
 * Build a scope's feature bitmap (`security_scope.feature_ids`) from its stored URN, the way the bitmap job
 * does: resolve the URN, then run a full build. Search, counts, single-feature checks and map tiles all read
 * this bitmap.
 *
 * Builds nothing when the scope's URN does not resolve.
 * No commits between batches, so it stays in the test's wrapping transaction for rollback isolation.
 *
 * @param {SecurityScopeRepository} scopeRepo Repository on the test's connection.
 * @param {string} scopeId The scope to build.
 * @return {*}  {Promise<boolean>} Whether the scope's URN resolved, and so whether a build ran.
 */
export async function buildScopeFeatureBitmap(scopeRepo: SecurityScopeRepository, scopeId: string): Promise<boolean> {
  const urn = await scopeRepo.resolveUrnForScope(scopeId);

  if (!urn) {
    return false;
  }

  await buildFullScopeFeatureBitmap(new SecurityScopeService(scopeRepo.connection), scopeId, urn);

  return true;
}

/**
 * Run a full build of a scope's feature bitmap the way the bitmap job does (start, then every keyset
 * batch), but on the service's one connection, so it stays in the test's wrapping transaction.
 *
 * @param securityScopeService Service on the test's connection.
 * @param securityScopeId The scope to build.
 * @param urn The scope's resolved URN.
 */
export async function buildFullScopeFeatureBitmap(
  securityScopeService: SecurityScopeService,
  securityScopeId: string,
  urn: SecurityScopeUrn
): Promise<void> {
  await securityScopeService.startScopeFeatureBitmapBuild(securityScopeId);

  let lastSubmissionId: number | null = 0;

  while (lastSubmissionId !== null) {
    lastSubmissionId = await securityScopeService.buildScopeFeatureBitmapBatch(securityScopeId, urn, lastSubmissionId);
  }
}

/**
 * Set up the full scope chain for a policy statement, bypassing pg-boss:
 * 1. Create or get security_scope (deduped by scope_hash)
 * 2. Map policy_statement → security_scope
 * 3. Build the scope's feature bitmap synchronously
 *
 * @param {SecurityScopeRepository} scopeRepo Repository on the test's connection.
 * @param {string} policyStatementId The statement to point at the scope.
 * @param {string} urn The scope's URN.
 * @return {*}  {Promise<string>} The security_scope_id.
 */
export async function setupScopeChain(
  scopeRepo: SecurityScopeRepository,
  policyStatementId: string,
  urn: string
): Promise<string> {
  const scopeHash = computeScopeHash(urn);
  const [, urnSubmissionId, urnFeatureType, urnFeatureId] = urn.split(':');
  const inserted = await scopeRepo.insertSecurityScope(scopeHash, {
    urn_submission_id: urnSubmissionId,
    urn_feature_type: urnFeatureType,
    urn_feature_id: urnFeatureId
  });

  const scopeId = inserted
    ? inserted.security_scope_id
    : (await scopeRepo.getSecurityScopeByScopeHash(scopeHash)).security_scope_id;

  await scopeRepo.connection.query(
    'UPDATE policy_statement SET security_scope_id = $1 WHERE policy_statement_id = $2',
    [scopeId, policyStatementId]
  );
  await buildScopeFeatureBitmap(scopeRepo, scopeId);

  return scopeId;
}

/**
 * Full RBAC setup: policy → statement → scope chain → team → member → team-policy → team scopes.
 * Returns all created IDs for assertions.
 */
export async function setupFullAccess(
  connection: IDBConnection,
  scopeRepo: SecurityScopeRepository,
  urn: string,
  userId: number,
  teamName: string
): Promise<{ policyId: string; stmtId: string; scopeId: string; teamId: string }> {
  const policyId = await createPolicy(connection, `${teamName}-policy`);
  const stmtId = await createPolicyStatement(connection, policyId, urn);
  const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

  const teamId = await createTeam(connection, teamName);
  await addTeamMember(connection, teamId, userId);
  await createTeamPolicy(connection, teamId, policyId);
  await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyId);

  return { policyId, stmtId, scopeId, teamId };
}
