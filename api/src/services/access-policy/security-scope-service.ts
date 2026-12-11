import { IDBConnection } from '../../database/db';
import { normalizeFeatureUrn, parseFeatureUrn } from '../../database/urn-utils';
import { ApiExecuteSQLError, ApiValidationError } from '../../errors/api-error';
import { SecurityScope } from '../../models/security-scope';
import { publishComputeScopeAnchorsJob, publishComputeScopeFeatureBitmapJob } from '../../queue/publisher';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { TeamPolicyRepository } from '../../repositories/authorization/team-policy-repository';
import { getLogger } from '../../utils/logger';
import { computeScopeHash } from '../../utils/scope-hash';
import { DBService } from '../db-service';
import { AnchorBatchResult, SecurityScopeUrn } from './security-scope-service.interface';

const defaultLog = getLogger('security-scope-service');

/**
 * Service for managing the team-access scope cache — the normalized model that
 * replaces the materialized team_feature cache.
 *
 * The cache only describes standing access grants. Statement-scope anchor
 * computation materializes lazily when a live `team_policy` link exists for an
 * approved policy. Statement creation alone never produces cache rows — a policy
 * without approval and a linked team is a stored filter expression, not an
 * access grant.
 *
 * `security_scope` is intentionally based only on the statement's URN envelope.
 * `policy_expression_id` narrows
 * downstream result/export selection, but it is not part of the standing access
 * envelope used for secured-anchor traversal.
 *
 * Materialization order: policy statements reference reusable `security_scope`
 * rows when they are written. Team-link and linked approval paths enqueue anchor
 * recomputation for the active statement scopes before granting team access.
 * Revocation-only paths just rebuild the derived `team_security_scope` grants
 * from the policy chain.
 *
 * Repository handles all SQL; this service handles sequencing and decision logic.
 */
export class SecurityScopeService extends DBService {
  securityScopeRepository: SecurityScopeRepository;
  teamPolicyRepository: TeamPolicyRepository;

  /**
   * Mutable dependency bag used by tests to avoid stubbing module namespace exports under ESM.
   */
  static readonly dependencies = {
    publishComputeScopeAnchorsJob,
    publishComputeScopeFeatureBitmapJob,
    computeScopeHash
  };

  constructor(connection: IDBConnection) {
    super(connection);
    this.securityScopeRepository = new SecurityScopeRepository(connection);
    this.teamPolicyRepository = new TeamPolicyRepository(connection);
  }

  /**
   * Insert or reuse the canonical security scope for a statement URN.
   *
   * The URN's feature type is normalized first, so a URN that differs only by the case of its feature type reuses the
   * same scope and matches the stored feature type name.
   *
   * A submission or feature part must be `*` or an id in its plain form: digits with no leading zero, no larger than
   * the `integer` columns it names (2147483647). The parts are
   * stored as text and the readers of a scope compare them as text, so an id written another way (`05`) would be
   * a different scope from `5` and match no feature in the access check, though the database's integer cast accepts
   * it. Such a URN is refused before anything is stored.
   *
   * The database then checks the URN when the scope is stored (the `security_scope` URN validation trigger): each
   * part other than `*` must name an existing submission, feature type or feature; a named feature must be of the
   * named type; and, when all three parts are named, the feature must be in the named submission. A URN it refuses is
   * the caller's input, so the refusal is answered as a validation error carrying the trigger's reason, not as a
   * failed query.
   *
   * @param urn The submission_feature_urn (e.g., 'urn:10:telemetry:*')
   * @returns The security scope row (new or existing)
   * @throws {ApiValidationError} If an id part is not in its plain form, or the database refuses the URN.
   */
  async ensureSecurityScope(urn: string): Promise<SecurityScope> {
    const normalizedUrn = normalizeFeatureUrn(urn);
    const scopeHash = SecurityScopeService.dependencies.computeScopeHash(normalizedUrn);
    const urnParts = parseFeatureUrn(normalizedUrn);

    if (!isUrnIdPart(urnParts.submissionId) || !isUrnIdPart(urnParts.submissionFeatureId)) {
      throw new ApiValidationError(
        `The URN ${normalizedUrn} cannot be saved: its submission and feature parts must each be * or a number from 1 to 2147483647 with no leading zero.`,
        ['SecurityScopeService->ensureSecurityScope', { urn: normalizedUrn }]
      );
    }

    const scopeUrn: SecurityScopeUrn = {
      urn_submission_id: urnParts.submissionId,
      urn_feature_type: urnParts.featureTypeName,
      urn_feature_id: urnParts.submissionFeatureId
    };

    let securityScope: SecurityScope;
    try {
      securityScope = await this.securityScopeRepository.ensureSecurityScope(scopeHash, scopeUrn);
    } catch (error) {
      const reason = getUrnRefusalReason(error);

      if (reason === null) {
        throw error;
      }

      throw new ApiValidationError(`The URN ${normalizedUrn} cannot be saved: ${reason}.`, [
        'SecurityScopeService->ensureSecurityScope',
        { urn: normalizedUrn }
      ]);
    }

    defaultLog.info({
      label: 'ensureSecurityScope',
      message: 'Security scope ensured',
      securityScopeId: securityScope.security_scope_id,
      scopeHash
    });

    return securityScope;
  }

  /**
   * Rebuild affected team grants after access-defining policy rows are removed.
   *
   * `security_scope_anchor` is a reusable scope cache and does not grant access
   * on its own. Policy/statement mutations revoke access by rebuilding
   * `team_security_scope`; anchor recomputation is reserved for feature-security
   * and feature-lifecycle changes.
   *
   * @param affectedTeamIds UUIDs of teams that had access through those statements
   */
  async rebuildTeamSecurityScopesForTeams(affectedTeamIds: string[]): Promise<void> {
    for (const teamId of affectedTeamIds) {
      await this.rebuildTeamSecurityScopes(teamId);
    }
  }

  /**
   * Wipe and re-derive team_security_scope for a team from the full policy chain.
   *
   * A team can reach the same scope through multiple policies. Surgically removing
   * one policy's scopes requires checking whether each scope is still reachable
   * through another policy — a graph reachability problem. At ~30 rows per team,
   * DELETE + INSERT is faster than the reachability query and guaranteed correct.
   *
   * @param teamId UUID of the team to rebuild
   */
  async rebuildTeamSecurityScopes(teamId: string): Promise<void> {
    await this.securityScopeRepository.deleteTeamSecurityScopes(teamId);
    await this.securityScopeRepository.insertTeamSecurityScopesFromPolicyChain(teamId);
  }

  /**
   * Materialize the policy-wide access-cache rows for a policy's ALLOW statements.
   *
   * Clears the feature bitmap of each statement scope that no team holds, then
   * publishes one anchor-computation job and one feature-bitmap build job per
   * active ALLOW statement scope on the policy. A bitmap is refreshed only while
   * its scope is held, so a scope that is picked up again grants nothing until
   * its build has run, rather than granting from a bitmap that went out of date. Scope rows are created when
   * statements are written and are shared across every team that links to the
   * same policy.
   *
   * Both access gates (`policy.status='approved'`, `policy_statement.effect='ALLOW'`)
   * live in the SQL that returns the statement list. When the repository
   * returns `[]` — either gate filtered everything out — the method
   * short-circuits and returns `false` so callers can skip the team-grant step.
   * Statements are processed sequentially (not via `Promise.all`) so a
   * publish failure of either job aborts before more work is queued.
   *
   * This is the policy-wide half of the lazy-materialization entry point.
   * Callers that also need to grant team access for this policy should invoke
   * `grantTeamAccessForPolicy(teamId, policyId)` after this method returns
   * `true`. Splitting the calls lets the fan-out path (one policy → N teams)
   * materialize statement scopes once and only loop per team for the team-grant
   * insert.
   *
   * @param policyId UUID of the policy whose ALLOW statements should be materialized
   * @returns `true` if statement scopes were materialized, `false` if the policy
   *   had no active ALLOW statements (gate-filtered or not approved)
   */
  async materializePolicyStatementScopes(policyId: string): Promise<boolean> {
    const materializedPolicyIds = await this.materializeStatementScopesForPolicies([policyId]);

    return materializedPolicyIds.has(policyId);
  }

  /**
   * Materialize the policy-wide access-cache rows for the ALLOW statements of several policies, in
   * one pass: {@link materializePolicyStatementScopes} for a request that links more than one policy.
   *
   * The scopes of every policy are locked in a single statement, in `security_scope_id` order. A
   * request that locked for one policy and then the next would take the rows out of that order and
   * could deadlock with another writer of the same rows. A scope shared by two of the policies is
   * cleared and queued once.
   *
   * @param policyIds UUIDs of the policies whose ALLOW statements should be materialized
   * @returns The policies whose statement scopes were materialized: those that are approved and
   *   have at least one active ALLOW statement
   */
  async materializeStatementScopesForPolicies(policyIds: string[]): Promise<Set<string>> {
    const materializedPolicyIds = new Set<string>();
    const scopeIds = new Set<string>();

    for (const policyId of policyIds) {
      const statements = await this.securityScopeRepository.findActiveAllowStatementsForApprovedPolicy(policyId);

      if (statements.length > 0) {
        materializedPolicyIds.add(policyId);
      }

      for (const statement of statements) {
        scopeIds.add(statement.security_scope_id);
      }
    }

    if (scopeIds.size === 0) {
      return materializedPolicyIds;
    }

    // A scope no team holds has had no bitmap refresh while it was unheld. Clear its bitmap before the
    // caller grants it, so it grants nothing until the build queued below has run.
    // The lock and the clear are two statements: the clear re-checks for holders after the lock is held.
    // The request waits a bounded time for the rows: a bitmap writer holds a scope's row for one batch.
    await this.securityScopeRepository.setScopeLockTimeout();
    const unheldScopes = await this.securityScopeRepository.lockUnheldSecurityScopesForFeatureIdsUpdate([...scopeIds]);

    if (unheldScopes.length > 0) {
      await this.securityScopeRepository.updateUnheldSecurityScopeFeatureIdsToNull(
        unheldScopes.map((scope) => scope.security_scope_id)
      );
    }

    for (const securityScopeId of scopeIds) {
      await SecurityScopeService.dependencies.publishComputeScopeAnchorsJob(this.connection, {
        securityScopeId,
        submissionId: null
      });
      await SecurityScopeService.dependencies.publishComputeScopeFeatureBitmapJob(this.connection, {
        securityScopeId,
        submissionId: null
      });
    }

    return materializedPolicyIds;
  }

  /**
   * Insert the team-specific `team_security_scope` rows for a (team, policy)
   * pair.
   *
   * Joins `team_policy → policy_statement.security_scope_id` to produce
   * the team's grant rows. The SQL re-asserts both access gates
   * (`p.status='approved'`, `effect='ALLOW'`) and uses `ON CONFLICT DO NOTHING`
   * for idempotency. Callers should invoke `materializePolicyStatementScopes`
   * first so anchor recomputation is queued before team access is visible.
   *
   * @param teamId UUID of the team gaining access
   * @param policyId UUID of the policy whose ALLOW statements grant the access
   */
  async grantTeamAccessForPolicy(teamId: string, policyId: string): Promise<void> {
    await this.securityScopeRepository.insertTeamSecurityScopesForPolicy(teamId, policyId);
  }

  /**
   * Convenience wrapper for the common single-(team, policy) materialization
   * sequence: materialize the policy's statement scopes, then grant the team's
   * access. Equivalent to:
   *
   *   const materialized = await materializePolicyStatementScopes(policyId);
   *   if (materialized) await grantTeamAccessForPolicy(teamId, policyId);
   *
   * Fan-out callers (one policy → N teams) should call the two methods
   * directly so the statement-scope materialization runs once, not per team.
   *
   * @param teamId UUID of the team gaining access
   * @param policyId UUID of the policy whose ALLOW statements grant the access
   */
  async materializeStatementScopesAndTeamAccess(teamId: string, policyId: string): Promise<void> {
    const materialized = await this.materializePolicyStatementScopes(policyId);
    if (materialized) {
      await this.grantTeamAccessForPolicy(teamId, policyId);
    }
  }

  /**
   * Reconcile all derived access-cache rows for a policy after an access-defining
   * policy source changes.
   *
   * The source write has already happened before this method is called. This
   * method materializes the current approved ALLOW statement scopes, then
   * rebuilds each linked team's access grants from the current policy chain.
   * Rebuilding instead of only inserting is important for mutations that can
   * remove access, such as DENY changes, status gates, deleted statements, or
   * changed statement URNs. Statement expression links are export filters, not
   * standing access grants, so changing only `policy_expression_id` does not need
   * this rebuild.
   *
   * @param policyId UUID of the policy whose derived access rows should be reconciled
   */
  async refreshAccessForPolicy(policyId: string): Promise<void> {
    const teamPolicies = await this.teamPolicyRepository.getTeamPolicies({ policyIds: [policyId] });
    await this.refreshAccessForPolicyTeams(
      policyId,
      teamPolicies.map((teamPolicy) => teamPolicy.team_id)
    );
  }

  /**
   * Reconcile derived access-cache rows for a policy and known linked teams.
   *
   * Use this when the caller has already fetched the team-policy links as part
   * of a larger policy mutation. It avoids re-reading `team_policy` while
   * preserving the same materialize-then-rebuild ordering as
   * `refreshAccessForPolicy`. No team links means no standing access can be
   * granted, so anchor recomputation is skipped until a team_policy link exists.
   *
   * @param policyId UUID of the policy whose derived access rows should be reconciled
   * @param teamIds UUIDs of linked teams to rebuild
   */
  async refreshAccessForPolicyTeams(policyId: string, teamIds: string[]): Promise<void> {
    if (teamIds.length === 0) {
      return;
    }

    await this.materializePolicyStatementScopes(policyId);

    for (const teamId of teamIds) {
      await this.rebuildTeamSecurityScopes(teamId);
    }
  }

  /**
   * Find scopes matching a submission and trigger anchor recomputation and a feature bitmap refresh.
   *
   * Called when a submission's feature graph is rebuilt or its security rule assignments change.
   * New secured features may become anchors for existing scopes that cover
   * the affected submission's URN pattern, and the features each scope grants in that
   * submission may change. Each job is limited to the submission, so a wildcard scope
   * does not rescan every other submission's features: the anchor job recomputes the
   * submission's anchors, and the bitmap job refreshes the submission's part of the
   * scope's `feature_ids`.
   *
   * @param submissionId The submission whose feature graph or security rule assignments changed
   */
  async triggerAnchorComputationForSubmission(submissionId: number): Promise<void> {
    const scopes = await this.securityScopeRepository.findScopeIdsMatchingSubmission(submissionId);

    if (scopes.length === 0) {
      return;
    }

    for (const scope of scopes) {
      await SecurityScopeService.dependencies.publishComputeScopeAnchorsJob(this.connection, {
        securityScopeId: scope.security_scope_id,
        submissionId
      });
      await SecurityScopeService.dependencies.publishComputeScopeFeatureBitmapJob(this.connection, {
        securityScopeId: scope.security_scope_id,
        submissionId
      });
    }
  }

  /**
   * Resolve the single submission an anchor recompute can be limited to.
   *
   * Closure, and therefore every anchor's ancestry, is per submission. A scope URN naming one submission can
   * only anchor that submission's features; a run triggered by one submission's graph change can only
   * change that submission's anchors. A wildcard scope recomputed for a policy change spans every submission.
   *
   * @param {SecurityScopeUrn} urn URN components resolved through `resolveUrnForScope`.
   * @param {number | null} triggeringSubmissionId Submission whose graph changed, or null for a policy change.
   * @returns {number | null} The submission to limit both anchor scans to, or null to scan every submission.
   */
  static getAnchorSubmissionId(urn: SecurityScopeUrn, triggeringSubmissionId: number | null): number | null {
    if (urn.urn_submission_id === '*') {
      return triggeringSubmissionId;
    }

    // Non-numeric URN submission ids match no feature; the repository's URN predicate still excludes them.
    const urnSubmissionId = Number(urn.urn_submission_id);
    if (Number.isInteger(urnSubmissionId)) {
      return urnSubmissionId;
    }

    return triggeringSubmissionId;
  }

  /**
   * Delete one keyset-paginated batch of stale anchors for a security scope.
   *
   * Removes anchors for features that no longer meet candidate criteria
   * (unsecured, unapproved, soft-deleted, or URN mismatch). Also handles
   * orphaned scopes — all anchors are stale when no policy statement validates them.
   *
   * @param securityScopeId UUID of the security scope
   * @param afterId Keyset cursor — pass 0 to start from the beginning
   * @param submissionId Submission whose anchors are checked, or null to check every anchor of the scope
   * @returns Next cursor position, or null when no more anchors exist
   */
  async deleteStaleAnchorBatch(
    securityScopeId: string,
    afterId: number,
    submissionId: number | null
  ): Promise<AnchorBatchResult | null> {
    return this.securityScopeRepository.deleteStaleAnchorBatch(securityScopeId, afterId, submissionId);
  }

  /**
   * Resolve the URN pattern for a security scope.
   *
   * @param securityScopeId UUID of the security scope
   * @returns URN components, or null if no active policy statements reference this scope
   */
  async resolveUrnForScope(securityScopeId: string): Promise<SecurityScopeUrn | null> {
    return this.securityScopeRepository.resolveUrnForScope(securityScopeId);
  }

  /**
   * Insert one keyset-paginated batch of anchor rows.
   *
   * ON CONFLICT DO NOTHING skips features that are already anchored, making each
   * batch idempotent and safe for partial completion + retry.
   *
   * @param securityScopeId UUID of the security scope
   * @param urn URN components resolved via `resolveUrnForScope`
   * @param afterId Keyset cursor — pass 0 to start from the beginning
   * @param submissionId Submission whose features are candidates, or null to consider every submission
   * @returns Next cursor position, or null when no more candidates exist
   */
  async computeAnchorBatch(
    securityScopeId: string,
    urn: SecurityScopeUrn,
    afterId: number,
    submissionId: number | null
  ): Promise<AnchorBatchResult | null> {
    return this.securityScopeRepository.computeAnchorBatch(securityScopeId, urn, afterId, submissionId);
  }

  /**
   * Lock a security scope's row for a write to its feature bitmap, until the transaction ends.
   *
   * The bitmap job takes this lock before it resolves the scope's URN. A request that gives the
   * scope to a team holds the same lock from the moment it clears the bitmap until it commits, so
   * the job waits for that commit and then resolves the URN from committed data. Resolved the other
   * way round, a job that started inside a policy's approval would see the policy as not yet
   * approved and skip the build, leaving the cleared bitmap NULL with no build queued.
   *
   * @param securityScopeId UUID of the security scope
   */
  async lockScopeFeatureBitmap(securityScopeId: string): Promise<void> {
    await this.securityScopeRepository.lockSecurityScopeForFeatureIdsUpdate(securityScopeId);
  }

  /**
   * Start a full build of a security scope's feature bitmap: give the scope an empty bitmap if it has
   * none. The build then runs {@link buildScopeFeatureBitmapBatch} until it returns null.
   *
   * The caller holds the scope's row lock ({@link lockScopeFeatureBitmap}).
   *
   * @param securityScopeId UUID of the security scope
   */
  async startScopeFeatureBitmapBuild(securityScopeId: string): Promise<void> {
    await this.securityScopeRepository.updateSecurityScopeFeatureIdsToEmptyIfNull(securityScopeId);
  }

  /**
   * Build one keyset batch of a security scope's feature bitmap: replace the next batch of submissions'
   * part of it with what the scope grants in them.
   *
   * A scope URN naming one submission has one batch, that submission; a wildcard scope pages through
   * every submission. The scope's row is locked for this batch only, so the batch waits for any other
   * writer of the bitmap (a refresh, a rule removal) and then works from what it committed, and a
   * request waits behind one batch at most. A batch on unchanged data writes nothing, so a retry is safe.
   *
   * @param securityScopeId UUID of the security scope
   * @param urn URN components resolved via `resolveUrnForScope`
   * @param afterSubmissionId Keyset cursor — pass 0 to start from the beginning
   * @returns The last submission id of the batch, or null when no submissions remain
   */
  async buildScopeFeatureBitmapBatch(
    securityScopeId: string,
    urn: SecurityScopeUrn,
    afterSubmissionId: number
  ): Promise<number | null> {
    const urnSubmissionId = SecurityScopeService.getAnchorSubmissionId(urn, null);
    let submissionIds: number[];

    if (urnSubmissionId === null) {
      const submissions = await this.securityScopeRepository.findSubmissionIdsForFeatureIdsBuild(afterSubmissionId);
      submissionIds = submissions.map((submission) => submission.submission_id);
    } else {
      submissionIds = afterSubmissionId < urnSubmissionId ? [urnSubmissionId] : [];
    }

    if (submissionIds.length === 0) {
      return null;
    }

    await this.securityScopeRepository.lockSecurityScopeForFeatureIdsUpdate(securityScopeId);
    await this.securityScopeRepository.updateSecurityScopeFeatureIdsForSubmissions(securityScopeId, urn, submissionIds);

    return submissionIds[submissionIds.length - 1];
  }

  /**
   * Refresh one submission's part of a security scope's feature bitmap, leaving the ids of every
   * other submission as they are.
   *
   * The scope's row is locked first, so the refresh waits for any other writer of the bitmap (a full
   * build's batch, another refresh) and then works from what it committed. A bitmap that was never
   * built stays NULL, and an unchanged bitmap is not rewritten, so a retry is safe.
   *
   * @param securityScopeId UUID of the security scope
   * @param urn URN components resolved via `resolveUrnForScope`
   * @param submissionId Submission whose ids are replaced in the bitmap
   */
  async refreshScopeFeatureBitmapForSubmission(
    securityScopeId: string,
    urn: SecurityScopeUrn,
    submissionId: number
  ): Promise<void> {
    await this.securityScopeRepository.lockSecurityScopeForFeatureIdsUpdate(securityScopeId);
    await this.securityScopeRepository.updateSecurityScopeFeatureIdsForSubmissions(securityScopeId, urn, [
      submissionId
    ]);
  }

  /**
   * Remove a submission's ids from the feature bitmap of every security scope whose URN matches it,
   * then queue the recomputation that adds back what each scope still grants.
   *
   * Called in the transaction that removes rule assignments, after the rows are deleted, so no bitmap
   * keeps granting a feature that was covered only through a removed rule once the removal commits.
   * Every matching scope is cleared, with or without a linked team.
   *
   * The matching rows are locked first, so the clear waits for any other writer of those bitmaps (a
   * full build's batch, a refresh) and then works from what it committed. A scope committed while a lock
   * pass was waiting is not seen by that pass, so the pass is repeated until it locks nothing new.
   *
   * @param submissionId The submission whose rule assignments were removed
   */
  async revokeSubmissionFromScopeFeatureBitmaps(submissionId: number): Promise<void> {
    const lockedScopeIds = new Set<string>();
    let lockedNewScope = true;

    // The request waits a bounded time for the rows: a bitmap writer holds a scope's row for one batch.
    await this.securityScopeRepository.setScopeLockTimeout();

    while (lockedNewScope) {
      const scopes = await this.securityScopeRepository.lockSecurityScopesForSubmissionFeatureIdsUpdate(submissionId);

      lockedNewScope = scopes.some((scope) => !lockedScopeIds.has(scope.security_scope_id));

      for (const scope of scopes) {
        lockedScopeIds.add(scope.security_scope_id);
      }
    }

    // No matching scope means no bitmap to clear, so the scan of the submission's features is skipped.
    if (lockedScopeIds.size > 0) {
      await this.securityScopeRepository.updateSecurityScopeFeatureIdsWithoutSubmission(submissionId);
    }

    await this.triggerAnchorComputationForSubmission(submissionId);
  }
}

/**
 * The largest id a URN part can name: the maximum of the `integer` columns `submission_id` and
 * `submission_feature_id`, which the `security_scope` URN validation trigger casts each part to.
 */
const MAX_URN_ID = 2147483647;

/**
 * Whether a URN's submission or feature part is `*` or an id in its plain form: digits with no leading zero, no
 * larger than {@link MAX_URN_ID}.
 *
 * @param {string} urnIdPart - The submission or feature part of a URN.
 * @return {boolean} True for `*` and for a plain id.
 */
function isUrnIdPart(urnIdPart: string): boolean {
  return urnIdPart === '*' || (/^[1-9]\d*$/.test(urnIdPart) && Number(urnIdPart) <= MAX_URN_ID);
}

/**
 * What the `security_scope` URN validation trigger raises, before its reason.
 */
const URN_VALIDATION_MESSAGE_PREFIX = 'Invalid security_scope URN: ';

/**
 * Read why the database refused a URN from the error a scope insert failed with.
 *
 * The trigger raises its own message for a part that names nothing. A part that is not a plain id in the
 * `integer` range never reaches it (`isUrnIdPart`).
 *
 * @param {unknown} error - The error thrown by the scope insert.
 * @return {string | null} The reason, with no closing full stop, or null when the error is not a URN refusal.
 */
function getUrnRefusalReason(error: unknown): string | null {
  if (!(error instanceof ApiExecuteSQLError)) {
    return null;
  }

  const [cause] = error.errors;
  const message = typeof cause === 'object' && 'message' in cause ? String(cause.message) : '';

  if (message.startsWith(URN_VALIDATION_MESSAGE_PREFIX)) {
    return message.slice(URN_VALIDATION_MESSAGE_PREFIX.length);
  }

  return null;
}
