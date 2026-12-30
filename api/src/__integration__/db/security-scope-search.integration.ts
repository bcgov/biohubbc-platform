// Integration test for security scope pipeline — verifies scope creation, scope feature bitmap
// builds, team scope grants, scope reuse, and search access filtering against the real database.
//
// Tests use repository methods directly for scope setup. Service methods that internally
// publish pg-boss jobs (e.g. materializePolicyStatementScopes → publishComputeScopeFeatureBitmapJob)
// are called directly, but the publisher is stubbed in beforeEach because pg-boss is not
// running in the make test-db environment. The bitmap job is simulated by running a full build
// on the test's connection via buildScopeFeatureBitmap.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { MAX_INTEGER_ID } from '../../constants/database';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { SearchFeatureFilters, SearchFeatureSecurityContext } from '../../models/search';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { TeamAuthorizationRepository } from '../../repositories/authorization/team-authorization-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SearchFeatureService } from '../../services/search-feature-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { computeScopeHash } from '../../utils/scope-hash';
import { allOf, predicate } from '../helpers/test-expression-helpers';
import {
  addPropertyValue,
  createAssignedFeatureProperty,
  createTestUpload
} from '../helpers/test-feature-property-helpers';
import {
  addTeamMember,
  buildScopeFeatureBitmap,
  createPolicy,
  createPolicyStatement,
  createTeam,
  createTeamPolicy,
  secureFeature,
  setupFullAccess,
  setupScopeChain
} from '../helpers/test-rbac-helpers';
import {
  assignTestSubmissionToSeries,
  createTestSeries,
  endTestSeries,
  getTestSubmissionContributorId
} from '../helpers/test-series-helpers';
import { createTestFeature, createTestSubmission } from '../helpers/test-submission-helpers';

/** A submission with one open `survey` feature. */
interface SurveySubmission {
  submissionId: number;
  featureId: number;
}

/** A series with a subseries, and an unrelated series, each holding one submission. */
interface SeriesScopeFixture {
  rootSeriesId: number;
  childSeriesId: number;
  unrelatedSeriesId: number;
  /** The submission filed in the root series. */
  root: SurveySubmission;
  /** The submission filed in the subseries of the root series. */
  child: SurveySubmission;
  /** The submission filed in the unrelated series. */
  unrelated: SurveySubmission;
}

/**
 * Create a submission holding one current `survey` feature that is not secured.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @return {Promise<SurveySubmission>} The submission and its feature.
 */
async function createSurveySubmission(connection: IDBConnection): Promise<SurveySubmission> {
  const submissionId = await createTestSubmission(connection);
  const featureId = await createTestFeature(connection, submissionId, 'survey', { name: 'Series survey' });
  await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);

  return { submissionId, featureId };
}

/**
 * Create a series with a subseries, an unrelated series, one submission filed in each, and one filed in no series.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @return {Promise<SeriesScopeFixture>} The series and the submissions filed in them.
 */
async function seedSeriesScope(connection: IDBConnection): Promise<SeriesScopeFixture> {
  const root = await createSurveySubmission(connection);
  const child = await createSurveySubmission(connection);
  const unrelated = await createSurveySubmission(connection);
  await createSurveySubmission(connection);

  const contributorId = await getTestSubmissionContributorId(connection, root.submissionId);
  const rootSeries = await createTestSeries(connection, { contributorId });
  const childSeries = await createTestSeries(connection, { contributorId, parentSeriesId: rootSeries.series_id });
  const unrelatedSeries = await createTestSeries(connection, { contributorId });

  await assignTestSubmissionToSeries(connection, root.submissionId, rootSeries.series_id);
  await assignTestSubmissionToSeries(connection, child.submissionId, childSeries.series_id);
  await assignTestSubmissionToSeries(connection, unrelated.submissionId, unrelatedSeries.series_id);

  return {
    rootSeriesId: rootSeries.series_id,
    childSeriesId: childSeries.series_id,
    unrelatedSeriesId: unrelatedSeries.series_id,
    root,
    child,
    unrelated
  };
}

describe('Security scope search (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let scopeRepo: SecurityScopeRepository;
  let scopeService: SecurityScopeService;
  let searchRepo: SearchFeatureRepository;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    scopeRepo = new SecurityScopeRepository(connection);
    scopeService = new SecurityScopeService(connection);
    searchRepo = new SearchFeatureRepository(connection);

    // pg-boss is not running in the make test-db environment; stub the publisher so
    // service methods that enqueue scope bitmap jobs can proceed. The bitmap job is simulated
    // by running a full build directly via buildScopeFeatureBitmap.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
    sinon.restore();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  async function markFeatureFutureDate(submissionFeatureId: number): Promise<void> {
    await connection.sql(SQL`
      UPDATE submission_feature
      SET record_effective_date = now() + INTERVAL '7 days'
      WHERE submission_feature_id = ${submissionFeatureId};
    `);
  }

  async function markFeatureUnapproved(submissionFeatureId: number): Promise<void> {
    await connection.sql(SQL`
      UPDATE submission_feature
      SET record_effective_date = NULL
      WHERE submission_feature_id = ${submissionFeatureId};
    `);
  }

  async function unsecureFeature(submissionFeatureId: number): Promise<void> {
    await connection.sql(SQL`
      UPDATE submission_feature_security
      SET record_end_date = now()
      WHERE submission_feature_id = ${submissionFeatureId}
        AND record_end_date IS NULL;
    `);
  }

  /**
   * Insert ONE submission_feature bound to a SPECIFIC upload, resolving feature_type_id by name.
   *
   * Read-path security is now resolved via the precomputed `submission_feature_closure`, which is
   * UPLOAD-SCOPED and only links a parent and child when both share one submission_upload_id (both
   * endpoints must be current features of the same upload). `createTestFeature` mints its OWN upload
   * per call and cannot place a parent + child under one upload, so the closure-driven search-security
   * fixtures insert features directly here under a shared upload. Mirrors the insertFeatureRow helper in
   * expression-evaluation.integration.ts.
   *
   * @returns The new submission_feature_id.
   */
  async function insertFeatureRow(params: {
    submissionId: number;
    submissionUploadId: string;
    featureTypeName: string;
    parentFeatureId?: number;
  }): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (
        submission_id,
        submission_upload_id,
        feature_type_id,
        parent_submission_feature_id,
        data,
        data_byte_size,
        record_effective_date
      )
      VALUES (
        ${params.submissionId},
        ${params.submissionUploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = ${params.featureTypeName} LIMIT 1),
        ${params.parentFeatureId ?? null},
        '{}'::jsonb,
        500,
        now()
      )
      RETURNING submission_feature_id;
    `);

    return result.rows[0].submission_feature_id;
  }

  /**
   * Recompute the upload-scoped closure (self-loops + parent ancestry + property edges) for the given
   * upload. Read-path search security (isEffectivelySecured / isAccessibleToUser) reads this
   * closure, so it MUST be rebuilt AFTER seeding + securing and BEFORE the first search — otherwise the
   * fragment finds nothing and every feature reads as unsecured.
   */
  async function rebuildClosure(uploadId: string): Promise<void> {
    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
  }

  /**
   * Rebuild the closure for every upload that holds a current feature of the submission.
   *
   * The scope bitmap build reads `isEffectivelySecured`, so a feature only reads as effectively secured
   * when its closure rows exist. `createTestFeature` mints a fresh upload per call, so a submission's
   * features can span several uploads; the closure recompute is submission-scoped, so each rebuild here
   * covers the whole submission, its cross-upload parent ancestry included.
   *
   * @param {number} submissionId The submission whose closure is rebuilt.
   * @return {*}  {Promise<void>}
   */
  async function rebuildClosureForSubmission(submissionId: number): Promise<void> {
    const uploads = await connection.sql(SQL`
      SELECT DISTINCT submission_upload_id
      FROM submission_feature
      WHERE submission_id = ${submissionId}
        AND record_end_date IS NULL;
    `);
    for (const row of uploads.rows) {
      await rebuildClosure(row.submission_upload_id);
    }
  }

  /**
   * Read the feature ids a scope's bitmap (`security_scope.feature_ids`) grants, ascending. A bitmap that
   * was never built reads as null, so a test can tell it apart from a built bitmap that grants nothing.
   *
   * @param {string} securityScopeId The scope to read.
   * @return {*}  {Promise<number[] | null>} The granted submission_feature_ids, or null when the bitmap
   * was never built.
   */
  async function getGrantedIds(securityScopeId: string): Promise<number[] | null> {
    const result = await connection.sql(SQL`
      SELECT rb_to_array(feature_ids) AS ids
      FROM security_scope
      WHERE security_scope_id = ${securityScopeId};
    `);
    const ids: number[] | null = result.rows[0].ids;
    return ids === null ? null : [...ids].sort((a, b) => a - b);
  }

  /**
   * Create a submission with a single secured feature and a scope chain for it.
   * Covers the common "one feature, one policy, one scope" setup pattern.
   *
   * The feature is seeded under a shared upload and the closure is rebuilt so both the read path
   * (searchInSubmission) and the scope bitmap build resolve the feature's "directly secured"
   * check via its closure self-loop — both read `isEffectivelySecured`.
   *
   * @param {string} _featureName Unused.
   * @param {string} policyName Name of the policy that holds the scope's statement.
   * @return {*}  {Promise<{ submissionId: number; featureId: number; scopeId: string; policyId: string; stmtId: string }>}
   */
  async function setupSecuredScope(
    _featureName: string,
    policyName: string
  ): Promise<{ submissionId: number; featureId: number; scopeId: string; policyId: string; stmtId: string }> {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const featureId = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'survey'
    });
    await secureFeature(connection, featureId);

    await rebuildClosure(uploadId);

    const urn = `urn:${submissionId}:*:*`;
    const policyId = await createPolicy(connection, policyName);
    const stmtId = await createPolicyStatement(connection, policyId, urn);
    const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

    return { submissionId, featureId, scopeId, policyId, stmtId };
  }

  /**
   * Create a secured survey with a child feature that inherits security,
   * then wire a type-scoped URN and scope chain. Covers the common
   * "parent secured, child inherits, URN targets child type" pattern.
   */
  async function setupInheritedSecurityScope(
    childType: string,
    policyName: string,
    urnOverride?: (submissionId: number, childId: number) => string
  ): Promise<{ submissionId: number; surveyId: number; childId: number; scopeId: string; policyId: string }> {
    const submissionId = await createTestSubmission(connection);
    // Parent + child must share ONE upload so the closure stores the child -> survey ancestor edge;
    // securing the survey then makes the child read as effectively secured (inherited) on the read path.
    const uploadId = await createTestUpload(connection, submissionId);
    const surveyId = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'survey'
    });
    const childId = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: childType,
      parentFeatureId: surveyId
    });

    await secureFeature(connection, surveyId);

    await rebuildClosure(uploadId);

    const urn = urnOverride ? urnOverride(submissionId, childId) : `urn:${submissionId}:${childType}:*`;
    const policyId = await createPolicy(connection, policyName);
    const stmtId = await createPolicyStatement(connection, policyId, urn);
    const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

    return { submissionId, surveyId, childId, scopeId, policyId };
  }

  /**
   * Seed one secured `survey` feature under its own shared upload, closure rebuilt — the common
   * "one submission, one secured feature, ready for a scope chain or search" fixture.
   */
  async function seedSecuredSurvey(): Promise<{ submissionId: number; uploadId: string; featureId: number }> {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const featureId = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'survey'
    });
    await secureFeature(connection, featureId);
    await rebuildClosure(uploadId);
    return { submissionId, uploadId, featureId };
  }

  /**
   * Seed a 3-level hierarchy (survey → sample_site → species_observation) under ONE upload with only the
   * grandparent (survey) secured, closure rebuilt. Descendants inherit security via the closure ancestry.
   */
  async function seedSecuredGrandparentHierarchy(): Promise<{
    submissionId: number;
    grandparent: number;
    parent: number;
    child: number;
  }> {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const grandparent = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'survey'
    });
    const parent = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'sample_site',
      parentFeatureId: grandparent
    });
    const child = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'species_observation',
      parentFeatureId: parent
    });
    await secureFeature(connection, grandparent);
    await rebuildClosure(uploadId);
    return { submissionId, grandparent, parent, child };
  }

  /**
   * Create a historical child feature and a terminal current successor.
   *
   * The historical parent edge is intentionally not copied to the successor. Rebuilding closure after the
   * transition removes the historical feature as a closure source while retaining its durable parent FK.
   */
  async function seedHistoricalFeature(options: {
    historicalSecured: boolean;
    currentSecured: boolean;
    rebuildCurrentClosure?: boolean;
  }): Promise<{
    submissionId: number;
    historicalParentId: number;
    historicalFeatureId: number;
    currentFeatureId: number;
  }> {
    const submissionId = await createTestSubmission(connection);
    const historicalUploadId = await createTestUpload(connection, submissionId);
    const historicalParentId = await insertFeatureRow({
      submissionId,
      submissionUploadId: historicalUploadId,
      featureTypeName: 'survey'
    });
    const historicalFeatureId = await insertFeatureRow({
      submissionId,
      submissionUploadId: historicalUploadId,
      featureTypeName: 'sample_site',
      parentFeatureId: historicalParentId
    });

    if (options.historicalSecured) {
      await secureFeature(connection, historicalParentId);
    }
    await rebuildClosure(historicalUploadId);

    const currentUploadId = await createTestUpload(connection, submissionId);
    const currentFeatureId = await insertFeatureRow({
      submissionId,
      submissionUploadId: currentUploadId,
      featureTypeName: 'sample_site'
    });
    if (options.currentSecured) {
      await secureFeature(connection, currentFeatureId);
    }

    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${currentFeatureId},
          record_end_date = clock_timestamp()
      WHERE submission_feature_id = ${historicalFeatureId};
    `);

    if (options.rebuildCurrentClosure !== false) {
      await rebuildClosure(currentUploadId);
    }

    return { submissionId, historicalParentId, historicalFeatureId, currentFeatureId };
  }

  async function countTeamScopes(teamId: string): Promise<number> {
    const result = await connection.sql(SQL`
      SELECT count(*)::integer as count FROM team_security_scope
      WHERE team_id = ${teamId};
    `);
    return result.rows[0].count;
  }

  async function getTeamScopeIds(teamId: string): Promise<string[]> {
    const result = await connection.sql(SQL`
      SELECT security_scope_id FROM team_security_scope
      WHERE team_id = ${teamId}
      ORDER BY security_scope_id;
    `);
    return result.rows.map((r: { security_scope_id: string }) => r.security_scope_id);
  }

  /**
   * Search features by type, filtered to a specific submission.
   * systemUserId: undefined = no filter, null = anonymous, number = authenticated.
   */
  async function searchInSubmission(
    submissionId: number,
    featureTypes: string[],
    systemUserId?: number | null
  ): Promise<{ submission_feature_id: number; is_secured: boolean }[]> {
    const all: { submission_id: number; submission_feature_id: number; is_secured: boolean }[] = [];
    for (const featureType of featureTypes) {
      const results = await searchRepo.searchFeaturesByExpressionTree(
        featureType,
        null,
        undefined,
        systemUserId == null ? { type: 'anonymous' } : { type: 'user', systemUserId: systemUserId }
      );
      all.push(...results);
    }
    return all
      .filter((r) => r.submission_id === submissionId)
      .map((r) => ({
        submission_feature_id: r.submission_feature_id,
        is_secured: r.is_secured
      }));
  }

  /**
   * Run the three queries of a feature search for `survey` features: the list, the count and the hidden-secured probe.
   *
   * @param {SearchFeatureSecurityContext} securityContext - The caller.
   * @param {SearchFeatureFilters} filters - The scope of the search.
   * @return {Promise<{ featureIds: number[]; count: number; hasInaccessible: boolean }>} The listed feature ids in
   * ascending order, the count, and whether the search hides secured features from the caller.
   */
  async function searchSurveys(
    securityContext: SearchFeatureSecurityContext,
    filters: SearchFeatureFilters
  ): Promise<{ featureIds: number[]; count: number; hasInaccessible: boolean }> {
    const rows = await searchRepo.searchFeaturesByExpressionTree('survey', null, undefined, securityContext, filters);
    const count = await searchRepo.countFeaturesByExpressionTree('survey', null, securityContext, filters);
    const hasInaccessible = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree(
      'survey',
      null,
      securityContext,
      filters
    );

    return { featureIds: rows.map((row) => row.submission_feature_id).sort((a, b) => a - b), count, hasInaccessible };
  }

  let _userSeq = 0;
  async function createOtherUser(): Promise<number> {
    const apiUserId = connection.systemUserId();
    const guid = `test-scope-${Date.now()}-${++_userSeq}`;
    const result = await connection.sql(SQL`
      INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, record_effective_date, create_user)
      SELECT user_identity_source_id, ${guid}, ${guid}, now(), ${apiUserId}
      FROM user_identity_source
      WHERE record_end_date IS NULL
      LIMIT 1
      RETURNING system_user_id;
    `);
    return result.rows[0].system_user_id;
  }

  /**
   * Soft-delete a policy statement (sets record_end_date = now()).
   */
  async function softDeleteStatement(policyStatementId: string): Promise<void> {
    await connection.sql(SQL`
      UPDATE policy_statement SET record_end_date = now()
      WHERE policy_statement_id = ${policyStatementId};
    `);
  }

  /**
   * Soft-delete a team policy (sets record_end_date = now()).
   */
  async function softDeleteTeamPolicy(teamPolicyId: string): Promise<void> {
    await connection.sql(SQL`
      UPDATE team_policy SET record_end_date = now()
      WHERE team_policy_id = ${teamPolicyId};
    `);
  }

  /**
   * Create a secured feature, optionally mark it as not-yet-approved, then build the scope's bitmap.
   *
   * @param {string} featureName Name stored in the feature's data.
   * @param {string} policyName Name of the policy that holds the scope's statement.
   * @param {{ approved: boolean }} [options] `approved: false` clears the feature's effective date.
   * @return {*}  {Promise<string>} The security_scope_id.
   */
  async function setupApprovalTest(
    featureName: string,
    policyName: string,
    options?: { approved: boolean }
  ): Promise<string> {
    const submissionId = await createTestSubmission(connection);
    const survey = await createTestFeature(connection, submissionId, 'survey', { name: featureName });

    await secureFeature(connection, survey);
    if (options?.approved === false) {
      await markFeatureUnapproved(survey);
    }

    await rebuildClosureForSubmission(submissionId);

    const urn = `urn:${submissionId}:*:*`;
    const policyId = await createPolicy(connection, policyName);
    const stmtId = await createPolicyStatement(connection, policyId, urn);
    return setupScopeChain(scopeRepo, stmtId, urn);
  }

  /**
   * Create a 3-level hierarchy (survey → observation → telemetry), secure
   * the specified features, wire a scope chain, and return all IDs.
   */
  async function setupDeepHierarchyScope(
    securedFeatures: ('survey' | 'observation' | 'telemetry')[],
    urn: (ids: { submissionId: number; survey: number; observation: number; telemetry: number }) => string,
    policyName: string
  ) {
    const submissionId = await createTestSubmission(connection);
    const survey = await createTestFeature(connection, submissionId, 'survey', { name: 'Survey' });
    const observation = await createTestFeature(
      connection,
      submissionId,
      'species_observation',
      { name: 'Obs' },
      survey
    );
    const telemetry = await createTestFeature(connection, submissionId, 'telemetry', { name: 'Telem' }, observation);

    const ids = { submissionId, survey, observation, telemetry };
    const featureMap = { survey, observation, telemetry };
    for (const f of securedFeatures) {
      await secureFeature(connection, featureMap[f]);
    }

    await rebuildClosureForSubmission(submissionId);

    const urnStr = urn(ids);
    const policyId = await createPolicy(connection, policyName);
    const stmtId = await createPolicyStatement(connection, policyId, urnStr);
    const scopeId = await setupScopeChain(scopeRepo, stmtId, urnStr);

    return { ...ids, scopeId };
  }

  // ── Policy create → scope creation ───────────────────────────────────

  describe('Policy create → scope creation', () => {
    it('should create security_scope and attach it to the policy statement', async () => {
      const policyId = await createPolicy(connection, 'scope-creation-test');
      const stmtId = await createPolicyStatement(connection, policyId, 'urn:1:survey:*');

      const scopeId = await setupScopeChain(scopeRepo, stmtId, 'urn:1:survey:*');

      // Verify scope exists with correct hash
      const scope = await scopeRepo.getSecurityScopeByScopeHash(computeScopeHash('urn:1:survey:*'));
      expect(scope.security_scope_id).to.equal(scopeId);

      // Verify policy_statement.security_scope_id mapping
      const statementScopeResult = await connection.sql(SQL`
        SELECT count(*)::integer as count
        FROM policy_statement
        WHERE policy_statement_id = ${stmtId}
          AND security_scope_id = ${scopeId};
      `);
      expect(statementScopeResult.rows[0].count).to.equal(1);
    });

    it('should reuse the same scope for two policies with the same URN (dedup)', async () => {
      const urn = 'urn:1:telemetry:*';

      const policyA = await createPolicy(connection, 'dedup-A');
      const stmtA = await createPolicyStatement(connection, policyA, urn);
      const scopeIdA = await setupScopeChain(scopeRepo, stmtA, urn);

      const policyB = await createPolicy(connection, 'dedup-B');
      const stmtB = await createPolicyStatement(connection, policyB, urn);
      const scopeIdB = await setupScopeChain(scopeRepo, stmtB, urn);

      expect(scopeIdA).to.equal(scopeIdB);

      // Only one security_scope row for this hash
      const scopeCount = await connection.sql(SQL`
        SELECT count(*)::integer as count FROM security_scope
        WHERE scope_hash = ${computeScopeHash(urn)};
      `);
      expect(scopeCount.rows[0].count).to.equal(1);
    });

    it('should grant matching secured features in the scope bitmap', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, 'survey', { name: 'Granted Target' });
      await secureFeature(connection, featureId);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:survey:*`;
      const policyId = await createPolicy(connection, 'bitmap-grant-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId)).to.deep.equal([featureId]);
    });

    it('should build an empty bitmap when no matching secured features exist', async () => {
      const submissionId = await createTestSubmission(connection);
      await createTestFeature(connection, submissionId, 'survey', { name: 'Unsecured' });
      // Build the self-loop so the unsecured feature reads as effectively unsecured rather than
      // hidden-by-default — isEffectivelySecured fails closed when a feature has no closure rows.
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:survey:*`;
      const policyId = await createPolicy(connection, 'no-grant-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId)).to.be.empty;
    });
  });

  // ── Team-policy create → team scope grants ───────────────────────────

  describe('Team-policy create → team scope grants', () => {
    it('should create team_security_scope rows when team-policy is assigned', async () => {
      const policyId = await createPolicy(connection, 'team-grant-test');
      const stmtId = await createPolicyStatement(connection, policyId, 'urn:*:*:*');
      await setupScopeChain(scopeRepo, stmtId, 'urn:*:*:*');

      const teamId = await createTeam(connection, 'Grant Test Team');
      await createTeamPolicy(connection, teamId, policyId);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyId);

      expect(await countTeamScopes(teamId)).to.equal(1);
    });

    it('should grant the same scope_id to two teams with the same policy', async () => {
      const policyId = await createPolicy(connection, 'shared-policy');
      const stmtId = await createPolicyStatement(connection, policyId, 'urn:*:telemetry:*');
      await setupScopeChain(scopeRepo, stmtId, 'urn:*:telemetry:*');

      const teamA = await createTeam(connection, 'Team A');
      await createTeamPolicy(connection, teamA, policyId);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamA, policyId);

      const teamB = await createTeam(connection, 'Team B');
      await createTeamPolicy(connection, teamB, policyId);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamB, policyId);

      const scopeIdsA = await getTeamScopeIds(teamA);
      const scopeIdsB = await getTeamScopeIds(teamB);
      expect(scopeIdsA).to.deep.equal(scopeIdsB);
    });

    it('should accumulate scopes when a second policy is assigned to the same team', async () => {
      const policyA = await createPolicy(connection, 'multi-policy-A');
      const stmtA = await createPolicyStatement(connection, policyA, 'urn:1:survey:*');
      await setupScopeChain(scopeRepo, stmtA, 'urn:1:survey:*');

      const policyB = await createPolicy(connection, 'multi-policy-B');
      const stmtB = await createPolicyStatement(connection, policyB, 'urn:2:survey:*');
      await setupScopeChain(scopeRepo, stmtB, 'urn:2:survey:*');

      const teamId = await createTeam(connection, 'Multi-Policy Team');
      await createTeamPolicy(connection, teamId, policyA);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyA);
      await createTeamPolicy(connection, teamId, policyB);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyB);

      expect(await countTeamScopes(teamId)).to.equal(2);
    });

    it('should not create duplicate team_security_scope for the same scope via another policy', async () => {
      const urn = 'urn:*:species_observation:*';

      const policyA = await createPolicy(connection, 'overlap-A');
      const stmtA = await createPolicyStatement(connection, policyA, urn);
      await setupScopeChain(scopeRepo, stmtA, urn);

      const policyB = await createPolicy(connection, 'overlap-B');
      const stmtB = await createPolicyStatement(connection, policyB, urn);
      await setupScopeChain(scopeRepo, stmtB, urn);

      const teamId = await createTeam(connection, 'Overlap Team');
      await createTeamPolicy(connection, teamId, policyA);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyA);
      await createTeamPolicy(connection, teamId, policyB);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyB);

      // Same scope via two policies → one row (ON CONFLICT DO NOTHING)
      expect(await countTeamScopes(teamId)).to.equal(1);
    });
  });

  // ── Search with security scopes ──────────────────────────────────────

  describe('Search with security scopes', () => {
    // Read-path security is resolved via the precomputed submission_feature_closure
    // (isEffectivelySecured / isAccessibleToUser), not a live recursive parent walk. The
    // closure is UPLOAD-SCOPED, so every fixture here seeds its features under a SHARED upload
    // (createTestUpload + insertFeatureRow) and rebuilds the closure AFTER seeding + securing and BEFORE
    // the first search — otherwise the fragment finds nothing and every feature reads as unsecured.
    it('should show authorized secured features to authenticated user with matching scope', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const openFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const securedFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedFeature);

      await rebuildClosure(uploadId);

      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, `urn:${submissionId}:*:*`, userId, 'Auth Team');

      const results = await searchInSubmission(submissionId, ['survey'], userId);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.include(openFeature);
      expect(featureIds).to.include(securedFeature);

      const secured = results.find((r) => r.submission_feature_id === securedFeature);
      expect(secured?.is_secured).to.be.true;
    });

    it('should hide secured features from anonymous user', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const openFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const securedFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedFeature);

      await rebuildClosure(uploadId);

      const results = await searchInSubmission(submissionId, ['survey'], null);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.include(openFeature);
      expect(featureIds).to.not.include(securedFeature);
    });

    it('should hide secured features from authenticated user without matching scope', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const openFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const securedFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedFeature);

      await rebuildClosure(uploadId);

      // User exists but has no team/policy/scope
      const userId = await createOtherUser();

      const results = await searchInSubmission(submissionId, ['survey'], userId);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.include(openFeature);
      expect(featureIds).to.not.include(securedFeature);
    });

    it('should hide descendant from anonymous when only the grandparent is secured (deep hierarchy)', async () => {
      // Hierarchy: survey(secured) → sample_site(open) → species_observation(open), all under ONE upload
      // so the closure stores each descendant's ancestry up to the secured grandparent.
      // isEffectivelySecured resolves grandparent's security two levels up and hides the subtree.
      const { submissionId, grandparent, parent, child } = await seedSecuredGrandparentHierarchy();

      const results = await searchInSubmission(submissionId, ['survey', 'sample_site', 'species_observation'], null);
      const featureIds = results.map((r) => r.submission_feature_id);

      // All three should be hidden — grandparent is secured, and the closure ancestry
      // makes its descendants invisible to anonymous users
      expect(featureIds).to.not.include(grandparent);
      expect(featureIds).to.not.include(parent);
      expect(featureIds).to.not.include(child);
    });

    it('should grant authenticated user access to deep descendants via a scope matching the grandparent', async () => {
      // Hierarchy: survey(secured) → sample_site(open) → species_observation(open), all under ONE upload.
      // The scope matches survey, so its bitmap holds survey and its closure descendants, and the
      // authenticated user sees all three.
      const { submissionId, grandparent, parent, child } = await seedSecuredGrandparentHierarchy();

      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, `urn:${submissionId}:*:*`, userId, 'Deep Access Team');

      const results = await searchInSubmission(submissionId, ['survey', 'sample_site', 'species_observation'], userId);
      const featureIds = results.map((r) => r.submission_feature_id);

      // All three visible — the grandparent's grant covers the entire subtree
      expect(featureIds).to.include(grandparent);
      expect(featureIds).to.include(parent);
      expect(featureIds).to.include(child);
    });

    it('should hide deep descendants from authenticated user without matching scope (deep hierarchy)', async () => {
      // Same hierarchy, but user has no scope — should behave like anonymous for secured subtree
      const { submissionId, grandparent, parent, child } = await seedSecuredGrandparentHierarchy();

      const userId = await createOtherUser();

      const results = await searchInSubmission(submissionId, ['survey', 'sample_site', 'species_observation'], userId);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.not.include(grandparent);
      expect(featureIds).to.not.include(parent);
      expect(featureIds).to.not.include(child);
    });

    it('should grant access to all secured features via wildcard scope', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const feat1 = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const feat2 = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      await secureFeature(connection, feat1);
      await secureFeature(connection, feat2);

      await rebuildClosure(uploadId);

      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, 'urn:*:*:*', userId, 'Wildcard Team');

      const results = await searchInSubmission(submissionId, ['survey'], userId);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.include(feat1);
      expect(featureIds).to.include(feat2);
    });
  });

  // ── has_inaccessible_secured_features (hidden-secured-match signal) ───────────
  //
  // Drives the "Request Data" banner. True when the search matched secured features the caller
  // cannot access, as decided by the caller's scope bitmaps.
  describe('hasInaccessibleSecuredFeaturesByExpressionTree', () => {
    it('is FALSE for a wildcard (urn:*:*:*) caller even when secured matches exist (AC3)', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const feat1 = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const feat2 = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      await secureFeature(connection, feat1);
      await secureFeature(connection, feat2);

      await rebuildClosure(uploadId);

      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, 'urn:*:*:*', userId, 'Wildcard Team');

      const hasHidden = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree('survey', null, {
        type: 'user',
        systemUserId: userId
      });

      // The caller can access every secured match via the wildcard grant — nothing left to request.
      expect(hasHidden).to.be.false;
    });

    it('is TRUE for a wildcard caller when a secured match is not in the bitmap yet (bitmap lag — banner shows transiently)', async () => {
      // A feature secured AFTER the wildcard scope's bitmap was built is not in that bitmap until the
      // refresh runs, so isAccessibleToUser reports it inaccessible to everyone — the wildcard caller
      // included. The banner probe reads the same bitmaps as the visible-results access filter, so it
      // raises the flag during this short refresh window until the bitmap catches up.
      // Accepted tradeoff: a brief false-positive banner rather than a more permissive probe that would
      // hide the banner while the rows themselves stay filtered out.
      const submissionId = await createTestSubmission(connection);
      const feature = await createTestFeature(connection, submissionId, 'survey', { name: 'Lagged Secured' });
      await rebuildClosureForSubmission(submissionId);

      const wildcardUser = connection.systemUserId();
      // Grant wildcard access BEFORE the feature is secured, so the bitmap build does not cover it.
      await setupFullAccess(connection, scopeRepo, 'urn:*:*:*', wildcardUser, 'Wildcard Team');

      // Now secure it — effectively secured on the read path, but not in the scope's bitmap.
      await secureFeature(connection, feature);

      const hasHidden = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree('survey', null, {
        type: 'user',
        systemUserId: wildcardUser
      });

      expect(hasHidden).to.be.true;
    });

    it('is TRUE when a secured match is grantable to another team but not the caller (AC2)', async () => {
      const submissionId = await createTestSubmission(connection);
      const feature = await createTestFeature(connection, submissionId, 'survey', { name: 'Other Team Secured' });
      await secureFeature(connection, feature);
      await rebuildClosureForSubmission(submissionId);

      // Grant access to a DIFFERENT user's team — the feature is now in a held scope's bitmap,
      // so it is requestable, just not by our caller.
      const otherUser = await createOtherUser();
      await setupFullAccess(connection, scopeRepo, `urn:${submissionId}:*:*`, otherUser, 'Other Team');

      const caller = await createOtherUser(); // authenticated, but in no team
      const hasHidden = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree('survey', null, {
        type: 'user',
        systemUserId: caller
      });

      expect(hasHidden).to.be.true;
    });

    it('is TRUE for an anonymous caller when secured matches exist (AC4)', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const feature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, feature);
      await rebuildClosure(uploadId);

      const hasHidden = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree('survey', null, {
        type: 'anonymous'
      });

      expect(hasHidden).to.be.true;
    });

    it('is TRUE for an authenticated caller with no covering policy (AC2 — banner shows)', async () => {
      const submissionId = await createTestSubmission(connection);
      const feature = await createTestFeature(connection, submissionId, 'survey', { name: 'Ungranted Secured' });
      await secureFeature(connection, feature);
      await rebuildClosureForSubmission(submissionId);

      // Authenticated, but holds no team/policy/scope at all.
      const caller = await createOtherUser();
      const hasHidden = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree('survey', null, {
        type: 'user',
        systemUserId: caller
      });

      expect(hasHidden).to.be.true;
    });
  });

  describe('Search limited to a series', () => {
    const anonymous: SearchFeatureSecurityContext = { type: 'anonymous' };
    let fixture: SeriesScopeFixture;

    beforeEach(async () => {
      fixture = await seedSeriesScope(connection);
    });

    it('returns and counts the features of the series and of the series under it', async () => {
      expect(await searchSurveys(anonymous, { seriesId: fixture.rootSeriesId })).to.deep.equal({
        featureIds: [fixture.root.featureId, fixture.child.featureId],
        count: 2,
        hasInaccessible: false
      });
      expect(await searchSurveys(anonymous, { seriesId: fixture.childSeriesId })).to.deep.equal({
        featureIds: [fixture.child.featureId],
        count: 1,
        hasInaccessible: false
      });
    });

    it('limits a series scope to the named submissions', async () => {
      const result = await searchSurveys(anonymous, {
        seriesId: fixture.rootSeriesId,
        submissionIds: [fixture.child.submissionId, fixture.unrelated.submissionId]
      });

      expect(result).to.deep.equal({ featureIds: [fixture.child.featureId], count: 1, hasInaccessible: false });
    });

    it('shows a secured feature of the series only to a caller with access, in the list, the count and the hidden-secured probe', async () => {
      const { rootSeriesId, root, child } = fixture;
      await secureFeature(connection, child.featureId);
      await rebuildClosureForSubmission(child.submissionId);
      const member = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, `urn:${child.submissionId}:*:*`, member, 'Series Access Team');
      const outsider = await createOtherUser();

      const withoutAccess = { featureIds: [root.featureId], count: 1, hasInaccessible: true };
      expect(await searchSurveys(anonymous, { seriesId: rootSeriesId })).to.deep.equal(withoutAccess);
      expect(await searchSurveys({ type: 'user', systemUserId: outsider }, { seriesId: rootSeriesId })).to.deep.equal(
        withoutAccess
      );
      expect(await searchSurveys({ type: 'user', systemUserId: member }, { seriesId: rootSeriesId })).to.deep.equal({
        featureIds: [root.featureId, child.featureId],
        count: 2,
        hasInaccessible: false
      });
    });

    it('answers for a series holding only secured features as it does for an id no series has', async () => {
      const { rootSeriesId, root, child } = fixture;
      const property = await createAssignedFeatureProperty(connection, 'number', ['survey']);
      for (const { submissionId, featureId } of [root, child]) {
        await addPropertyValue(connection, 'number', featureId, property.assignments.survey, 8);
        await secureFeature(connection, featureId);
        await rebuildClosureForSubmission(submissionId);
      }
      const service = new SearchFeatureService(connection);
      const outsider: SearchFeatureSecurityContext = { type: 'user', systemUserId: await createOtherUser() };
      const submissionIds = [root.submissionId, child.submissionId];
      const expression = allOf(predicate(property.featurePropertyId, 'Equals', 8));

      for (const caller of [anonymous, outsider]) {
        for (const criteria of [null, expression]) {
          // The submissions hold hidden matches, so only the series scope can clear the flag.
          const bySubmission = await service.searchFeaturesByExpressionTreeWithMetadata(
            'survey',
            criteria,
            undefined,
            caller,
            { submissionIds }
          );
          expect(bySubmission.has_inaccessible_secured_features).to.be.true;

          for (const scope of [{}, { submissionIds }]) {
            const [secured, unknown] = await Promise.all(
              [rootSeriesId, MAX_INTEGER_ID].map(async (seriesId) => ({
                search: await service.searchFeaturesByExpressionTreeWithMetadata(
                  'survey',
                  criteria,
                  undefined,
                  caller,
                  { ...scope, seriesId }
                ),
                total: await service.countSearchFeaturesByExpressionTree('survey', criteria, caller, {
                  ...scope,
                  seriesId
                })
              }))
            );

            expect(secured).to.deep.equal(unknown);
            expect(secured.search.features).to.be.empty;
            expect(secured.search.has_inaccessible_secured_features).to.be.false;
            expect(secured.total).to.equal(0);
          }
        }
      }
    });

    it('reports the hidden matches of a public series, and not those of a private series under it', async () => {
      const { rootSeriesId, childSeriesId, child } = fixture;
      await secureFeature(connection, child.featureId);
      await rebuildClosureForSubmission(child.submissionId);
      const hidden = { featureIds: [], count: 0 };

      expect(
        await searchSurveys(anonymous, { seriesId: rootSeriesId, submissionIds: [child.submissionId] })
      ).to.deep.equal({ ...hidden, hasInaccessible: true });
      expect(await searchSurveys(anonymous, { seriesId: childSeriesId })).to.deep.equal({
        ...hidden,
        hasInaccessible: false
      });
    });

    it('keeps the hidden-secured probe inside the series', async () => {
      await secureFeature(connection, fixture.child.featureId);
      await rebuildClosureForSubmission(fixture.child.submissionId);

      expect(await searchSurveys(anonymous, { seriesId: fixture.unrelatedSeriesId })).to.deep.equal({
        featureIds: [fixture.unrelated.featureId],
        count: 1,
        hasInaccessible: false
      });
    });

    it('finds nothing for an id no series has', async () => {
      expect(await searchSurveys(anonymous, { seriesId: MAX_INTEGER_ID })).to.deep.equal({
        featureIds: [],
        count: 0,
        hasInaccessible: false
      });
    });

    it('finds nothing for an ended series, and still searches an active series under it', async () => {
      await endTestSeries(connection, fixture.rootSeriesId);

      expect(await searchSurveys(anonymous, { seriesId: fixture.rootSeriesId })).to.deep.equal({
        featureIds: [],
        count: 0,
        hasInaccessible: false
      });
      expect(await searchSurveys(anonymous, { seriesId: fixture.childSeriesId })).to.deep.equal({
        featureIds: [fixture.child.featureId],
        count: 1,
        hasInaccessible: false
      });
    });

    it('leaves out the features of an ended submission in the series', async () => {
      await connection.sql(
        SQL`UPDATE submission SET record_end_date = now() WHERE submission_id = ${fixture.child.submissionId};`
      );

      expect(await searchSurveys(anonymous, { seriesId: fixture.rootSeriesId })).to.deep.equal({
        featureIds: [fixture.root.featureId],
        count: 1,
        hasInaccessible: false
      });
    });
  });

  // ── Policy deletion → scope cleanup ──────────────────────────────────

  describe('Policy deletion → scope cleanup', () => {
    it('should remove team_security_scope entries when policy statements are deleted', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, 'survey', { name: 'Test' });
      await secureFeature(connection, featureId);

      const userId = connection.systemUserId();
      const { stmtId, teamId } = await setupFullAccess(
        connection,
        scopeRepo,
        `urn:${submissionId}:*:*`,
        userId,
        'Delete Scope Team'
      );

      expect(await countTeamScopes(teamId)).to.be.greaterThan(0);

      await softDeleteStatement(stmtId);
      await scopeService.rebuildTeamSecurityScopesForTeams([teamId]);

      expect(await countTeamScopes(teamId)).to.equal(0);
    });

    it('should block search access after policy deletion makes scope orphaned', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const securedFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedFeature);

      await rebuildClosure(uploadId);

      const userId = connection.systemUserId();
      const { stmtId, teamId } = await setupFullAccess(
        connection,
        scopeRepo,
        `urn:${submissionId}:*:*`,
        userId,
        'Block Team'
      );

      // Before: user can see the secured feature
      const before = await searchInSubmission(submissionId, ['survey'], userId);
      expect(before.map((r) => r.submission_feature_id)).to.include(securedFeature);

      await softDeleteStatement(stmtId);
      await scopeService.rebuildTeamSecurityScopesForTeams([teamId]);

      // After: user can no longer see the secured feature
      const after = await searchInSubmission(submissionId, ['survey'], userId);
      expect(after.map((r) => r.submission_feature_id)).to.not.include(securedFeature);
    });
  });

  // ── Policy update → scope replacement ────────────────────────────────

  describe('Policy update → scope replacement', () => {
    it('should replace team access when statements are updated', async () => {
      // Two submissions, each with a secured feature under its own upload (closure rebuilt per upload)
      const { submissionId: sub1, featureId: feat1 } = await seedSecuredSurvey();
      const { submissionId: sub2, featureId: feat2 } = await seedSecuredSurvey();

      // Policy initially targets sub1
      const policyId = await createPolicy(connection, 'update-test');
      const oldStmtId = await createPolicyStatement(connection, policyId, `urn:${sub1}:*:*`);
      await setupScopeChain(scopeRepo, oldStmtId, `urn:${sub1}:*:*`);

      const userId = connection.systemUserId();
      const teamId = await createTeam(connection, 'Update Team');
      await addTeamMember(connection, teamId, userId);
      await createTeamPolicy(connection, teamId, policyId);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyId);

      // Before: sub1 accessible, sub2 not
      expect((await searchInSubmission(sub1, ['survey'], userId)).map((r) => r.submission_feature_id)).to.include(
        feat1
      );
      expect((await searchInSubmission(sub2, ['survey'], userId)).map((r) => r.submission_feature_id)).to.not.include(
        feat2
      );

      // Simulate update: soft-delete old statement, cleanup, create new for sub2
      await softDeleteStatement(oldStmtId);
      await scopeService.rebuildTeamSecurityScopesForTeams([teamId]);

      // Create new statement and scope chain for sub2
      const newStmtId = await createPolicyStatement(connection, policyId, `urn:${sub2}:*:*`);
      await setupScopeChain(scopeRepo, newStmtId, `urn:${sub2}:*:*`);
      await scopeRepo.deleteTeamSecurityScopes(teamId);
      await scopeRepo.insertTeamSecurityScopesFromPolicyChain(teamId);

      // After: sub2 accessible, sub1 not
      expect((await searchInSubmission(sub1, ['survey'], userId)).map((r) => r.submission_feature_id)).to.not.include(
        feat1
      );
      expect((await searchInSubmission(sub2, ['survey'], userId)).map((r) => r.submission_feature_id)).to.include(
        feat2
      );
    });
  });

  // ── Team-policy deletion → access removal ────────────────────────────

  describe('Team-policy deletion → access removal', () => {
    it('should remove team access and block search when team-policy is deleted', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const securedFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedFeature);

      await rebuildClosure(uploadId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'team-delete-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      await setupScopeChain(scopeRepo, stmtId, urn);

      const userId = connection.systemUserId();
      const teamId = await createTeam(connection, 'Team Delete');
      await addTeamMember(connection, teamId, userId);
      const teamPolicyId = await createTeamPolicy(connection, teamId, policyId);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyId);

      // Before: user can see secured feature
      const before = await searchInSubmission(submissionId, ['survey'], userId);
      expect(before.map((r) => r.submission_feature_id)).to.include(securedFeature);

      // Soft-delete team-policy, rebuild team scopes
      await softDeleteTeamPolicy(teamPolicyId);
      await scopeRepo.deleteTeamSecurityScopes(teamId);
      await scopeRepo.insertTeamSecurityScopesFromPolicyChain(teamId);

      // team_security_scope rows removed
      expect(await countTeamScopes(teamId)).to.equal(0);

      // After: user can no longer see secured feature
      const after = await searchInSubmission(submissionId, ['survey'], userId);
      expect(after.map((r) => r.submission_feature_id)).to.not.include(securedFeature);
    });

    it('should preserve scopes from remaining policies when one team-policy is deleted', async () => {
      // Team has Policy A (sub1 scope) and Policy B (sub2 scope).
      // Deleting team-policy A should leave sub2's scope intact.
      const { submissionId: sub1, featureId: feat1 } = await seedSecuredSurvey();
      const { submissionId: sub2, featureId: feat2 } = await seedSecuredSurvey();

      // Policy A covers sub1, Policy B covers sub2
      const policyA = await createPolicy(connection, 'multi-tp-A');
      const stmtA = await createPolicyStatement(connection, policyA, `urn:${sub1}:*:*`);
      await setupScopeChain(scopeRepo, stmtA, `urn:${sub1}:*:*`);

      const policyB = await createPolicy(connection, 'multi-tp-B');
      const stmtB = await createPolicyStatement(connection, policyB, `urn:${sub2}:*:*`);
      await setupScopeChain(scopeRepo, stmtB, `urn:${sub2}:*:*`);

      const userId = connection.systemUserId();
      const teamId = await createTeam(connection, 'Multi-Policy Team');
      await addTeamMember(connection, teamId, userId);

      const tpA = await createTeamPolicy(connection, teamId, policyA);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyA);
      await createTeamPolicy(connection, teamId, policyB);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyB);

      // Before: user sees both secured features, team has 2 scopes
      expect(await countTeamScopes(teamId)).to.equal(2);
      expect((await searchInSubmission(sub1, ['survey'], userId)).map((r) => r.submission_feature_id)).to.include(
        feat1
      );
      expect((await searchInSubmission(sub2, ['survey'], userId)).map((r) => r.submission_feature_id)).to.include(
        feat2
      );

      // Delete team-policy A, rebuild
      await softDeleteTeamPolicy(tpA);
      await scopeRepo.deleteTeamSecurityScopes(teamId);
      await scopeRepo.insertTeamSecurityScopesFromPolicyChain(teamId);

      // After: team has 1 scope, sub2 still accessible, sub1 blocked
      expect(await countTeamScopes(teamId)).to.equal(1);
      expect((await searchInSubmission(sub2, ['survey'], userId)).map((r) => r.submission_feature_id)).to.include(
        feat2
      );
      expect((await searchInSubmission(sub1, ['survey'], userId)).map((r) => r.submission_feature_id)).to.not.include(
        feat1
      );
    });

    it('should preserve overlapping scope when one of two team-policies sharing it is deleted', async () => {
      // Policy A and Policy B both use same URN → same shared scope.
      // Deleting team-policy A should leave the scope intact via Policy B.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const securedFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedFeature);

      await rebuildClosure(uploadId);

      const urn = `urn:${submissionId}:*:*`;

      const policyA = await createPolicy(connection, 'overlap-tp-A');
      const stmtA = await createPolicyStatement(connection, policyA, urn);
      await setupScopeChain(scopeRepo, stmtA, urn);

      const policyB = await createPolicy(connection, 'overlap-tp-B');
      const stmtB = await createPolicyStatement(connection, policyB, urn);
      await setupScopeChain(scopeRepo, stmtB, urn); // Same scope reused

      const userId = connection.systemUserId();
      const teamId = await createTeam(connection, 'Overlap TP Team');
      await addTeamMember(connection, teamId, userId);

      const tpA = await createTeamPolicy(connection, teamId, policyA);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyA);
      await createTeamPolicy(connection, teamId, policyB);
      await scopeRepo.insertTeamSecurityScopesForPolicy(teamId, policyB);

      // Before: 1 scope (deduped), user sees secured feature
      expect(await countTeamScopes(teamId)).to.equal(1);
      expect(
        (await searchInSubmission(submissionId, ['survey'], userId)).map((r) => r.submission_feature_id)
      ).to.include(securedFeature);

      // Delete team-policy A, rebuild
      await softDeleteTeamPolicy(tpA);
      await scopeRepo.deleteTeamSecurityScopes(teamId);
      await scopeRepo.insertTeamSecurityScopesFromPolicyChain(teamId);

      // After: still 1 scope (via Policy B), user still sees feature
      expect(await countTeamScopes(teamId)).to.equal(1);
      expect(
        (await searchInSubmission(submissionId, ['survey'], userId)).map((r) => r.submission_feature_id)
      ).to.include(securedFeature);
    });
  });

  // ── Security rule mutations → bitmap updates ─────────────────────────

  describe('Security rule mutations → bitmap updates', () => {
    it('should grant a newly secured feature matching an existing scope once the scope bitmap is rebuilt', async () => {
      const submissionId = await createTestSubmission(connection);
      const feat1 = await createTestFeature(connection, submissionId, 'survey', { name: 'Already Secured' });
      await secureFeature(connection, feat1);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'new-grant-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId), 'granted before the new feature is secured').to.deep.equal([feat1]);

      // Secure a NEW feature in the same submission
      const feat2 = await createTestFeature(connection, submissionId, 'survey', { name: 'Newly Secured' });
      await secureFeature(connection, feat2);
      await rebuildClosureForSubmission(submissionId);

      await buildScopeFeatureBitmap(scopeRepo, scopeId);

      expect(await getGrantedIds(scopeId), 'granted after the rebuild').to.deep.equal(
        [feat1, feat2].sort((a, b) => a - b)
      );
    });

    it('should grant the whole subtree of a secured grandparent when an unsecured middle separates a secured child from it', async () => {
      // Hierarchy: grandparent → parent → child
      // Secured:   YES            NO        YES
      //
      // The grandparent is the topmost secured match, so the bitmap holds it and every closure
      // descendant two levels down, the separately secured child included.
      const submissionId = await createTestSubmission(connection);
      const grandparent = await createTestFeature(connection, submissionId, 'survey', { name: 'Grandparent' });
      const parent = await createTestFeature(connection, submissionId, 'sample_site', { name: 'Parent' }, grandparent);
      const child = await createTestFeature(connection, submissionId, 'species_observation', { name: 'Child' }, parent);

      // Secure grandparent and child, but NOT parent — gap in the chain
      await secureFeature(connection, grandparent);
      await secureFeature(connection, child);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'gap-hierarchy-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId)).to.deep.equal([grandparent, parent, child].sort((a, b) => a - b));
    });

    it('should grant only a secured leaf when no ancestor is secured', async () => {
      // Hierarchy: grandparent → parent → child
      // Secured:   NO             NO       YES
      const submissionId = await createTestSubmission(connection);
      const grandparent = await createTestFeature(connection, submissionId, 'survey', { name: 'Grandparent' });
      const parent = await createTestFeature(connection, submissionId, 'sample_site', { name: 'Parent' }, grandparent);
      const child = await createTestFeature(connection, submissionId, 'species_observation', { name: 'Child' }, parent);

      // Only the leaf is secured
      await secureFeature(connection, child);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'leaf-only-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      // Child has no secured ancestors or descendants, so it is the only feature granted
      expect(await getGrantedIds(scopeId)).to.deep.equal([child]);
    });

    it('should grant the mid-level feature and its descendant, not its ancestor, when it alone is secured', async () => {
      // Hierarchy: grandparent → parent → child
      // Secured:   NO             YES      NO
      const submissionId = await createTestSubmission(connection);
      const grandparent = await createTestFeature(connection, submissionId, 'survey', { name: 'Grandparent' });
      const parent = await createTestFeature(connection, submissionId, 'sample_site', { name: 'Parent' }, grandparent);
      const child = await createTestFeature(connection, submissionId, 'species_observation', { name: 'Child' }, parent);

      // Only the middle level is secured
      await secureFeature(connection, parent);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'mid-only-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      // Parent is the topmost secured match; the unsecured grandparent is not granted
      expect(await getGrantedIds(scopeId)).to.deep.equal([parent, child].sort((a, b) => a - b));
    });

    it('should drop features from the bitmap and make them publicly visible when security rules are removed', async () => {
      const { submissionId, featureId, scopeId } = await setupSecuredScope('Going Public', 'unsecure-test');

      expect(await getGrantedIds(scopeId)).to.deep.equal([featureId]);

      // Anonymous cannot see the secured feature
      const beforeAnon = await searchInSubmission(submissionId, ['survey'], null);
      expect(beforeAnon.map((r) => r.submission_feature_id)).to.not.include(featureId);

      // Remove security + rebuild the bitmap
      await unsecureFeature(featureId);
      await buildScopeFeatureBitmap(scopeRepo, scopeId);

      expect(await getGrantedIds(scopeId)).to.be.empty;

      // Now anonymous CAN see the feature (no longer secured)
      const afterAnon = await searchInSubmission(submissionId, ['survey'], null);
      const feature = afterAnon.find((r) => r.submission_feature_id === featureId);
      expect(feature).to.not.be.undefined;
      expect(feature?.is_secured).to.be.false;
    });

    it('should grant child feature via inherited security from parent (type-scoped URN)', async () => {
      const { childId, scopeId } = await setupInheritedSecurityScope('telemetry', 'inherited-security-test');

      // The secured survey is not of the URN's type, so only the child is granted
      expect(await getGrantedIds(scopeId)).to.deep.equal([childId]);
    });

    it('should grant specific child feature via inherited security (feature-scoped URN)', async () => {
      // Two telemetry children inherit security from the survey — only the one named in the URN
      // is granted. The hierarchy is seeded under ONE upload so the closure stores each child's
      // ancestor edge to the secured survey (inherited security needs closure ancestry, not just
      // self-loops).
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const survey = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const telemetry1 = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'telemetry',
        parentFeatureId: survey
      });
      // A second telemetry inherits security from the same survey but is not named in the URN.
      await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'telemetry',
        parentFeatureId: survey
      });
      await secureFeature(connection, survey);
      await rebuildClosure(uploadId);

      const urn = `urn:${submissionId}:telemetry:${telemetry1}`;
      const policyId = await createPolicy(connection, 'feature-scoped-inherited-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId)).to.deep.equal([telemetry1]);
    });

    it('should not grant child when parent is unsecured (no inherited security)', async () => {
      // Neither feature is secured — the bitmap should be empty
      const submissionId = await createTestSubmission(connection);
      const survey = await createTestFeature(connection, submissionId, 'survey', { name: 'Public Survey' });
      await createTestFeature(connection, submissionId, 'telemetry', { name: 'Public Telemetry' }, survey);
      // Build the self-loops so both unsecured features read as effectively unsecured rather than
      // hidden-by-default — isEffectivelySecured fails closed when a feature has no closure rows.
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:telemetry:*`;
      const policyId = await createPolicy(connection, 'no-security-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId)).to.be.empty;
    });

    it('should drop an inherited grant when parent is unsecured and the bitmap is rebuilt', async () => {
      const { surveyId, childId, scopeId } = await setupInheritedSecurityScope('telemetry', 'stale-inherited-test');

      expect(await getGrantedIds(scopeId)).to.deep.equal([childId]);

      // Unsecure the parent — child loses inherited security
      await unsecureFeature(surveyId);
      await buildScopeFeatureBitmap(scopeRepo, scopeId);

      expect(await getGrantedIds(scopeId)).to.be.empty;
    });

    it('should grant deep descendant via multi-level inherited security', async () => {
      // survey → sample_site → telemetry (2 levels deep), all under ONE upload so the closure
      // stores telemetry's ancestry up to the secured survey (inherited security needs closure
      // ancestry).
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const survey = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const sampleSite = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: survey
      });
      const telemetry = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'telemetry',
        parentFeatureId: sampleSite
      });
      await secureFeature(connection, survey);
      await rebuildClosure(uploadId);

      const urn = `urn:${submissionId}:telemetry:*`;
      const policyId = await createPolicy(connection, 'deep-inherited-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId)).to.deep.equal([telemetry]);
    });

    it('should grant search access to child feature via inherited security (end-to-end)', async () => {
      const { submissionId, childId: telemetry } = await setupInheritedSecurityScope('telemetry', 'e2e-inherited-test');

      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, `urn:${submissionId}:telemetry:*`, userId, 'Inherited Access Team');

      // Anonymous: telemetry should be hidden (parent is secured)
      const anonResults = await searchInSubmission(submissionId, ['telemetry'], null);
      expect(anonResults.map((r) => r.submission_feature_id)).to.not.include(telemetry);

      // Authenticated with scope: telemetry should be visible
      const authResults = await searchInSubmission(submissionId, ['telemetry'], userId);
      expect(authResults.map((r) => r.submission_feature_id)).to.include(telemetry);
    });

    it('should drop only unsecured features from the bitmap, keeping still-secured features', async () => {
      // 3 secured features are granted. Unsecure 2 and rebuild the bitmap.
      // The remaining feature stays granted.
      const submissionId = await createTestSubmission(connection);
      const feat1 = await createTestFeature(connection, submissionId, 'survey', { name: 'Stay Secured' });
      const feat2 = await createTestFeature(connection, submissionId, 'survey', { name: 'Going Public 1' });
      const feat3 = await createTestFeature(connection, submissionId, 'survey', { name: 'Going Public 2' });
      await secureFeature(connection, feat1);
      await secureFeature(connection, feat2);
      await secureFeature(connection, feat3);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'selective-grant-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      // All 3 features are granted
      expect(await getGrantedIds(scopeId)).to.deep.equal([feat1, feat2, feat3].sort((a, b) => a - b));

      // Unsecure feat2 and feat3, rebuild the bitmap
      await unsecureFeature(feat2);
      await unsecureFeature(feat3);
      await buildScopeFeatureBitmap(scopeRepo, scopeId);

      // feat1 remains granted, feat2 and feat3 are gone
      expect(await getGrantedIds(scopeId)).to.deep.equal([feat1]);
    });

    it('should keep granting secured children after their secured root is unsecured and the bitmap is rebuilt', async () => {
      // Hierarchy: root → childA, root → childB, all secured. The root is the topmost secured match,
      // so the bitmap holds it and both children. Once the root is unsecured, each child is the
      // topmost secured match of its own subtree and stays granted.
      const submissionId = await createTestSubmission(connection);
      const root = await createTestFeature(connection, submissionId, 'survey', { name: 'Root' });
      const childA = await createTestFeature(connection, submissionId, 'sample_site', { name: 'Child A' }, root);
      const childB = await createTestFeature(connection, submissionId, 'sample_site', { name: 'Child B' }, root);

      await secureFeature(connection, root);
      await secureFeature(connection, childA);
      await secureFeature(connection, childB);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'child-promotion-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId), 'granted while the root is secured').to.deep.equal(
        [root, childA, childB].sort((a, b) => a - b)
      );

      await unsecureFeature(root);
      await buildScopeFeatureBitmap(scopeRepo, scopeId);

      expect(await getGrantedIds(scopeId), 'granted once the root is unsecured').to.deep.equal(
        [childA, childB].sort((a, b) => a - b)
      );
    });
  });

  // ── record_effective_date → search visibility ───────────────────────

  describe('record_effective_date → search visibility', () => {
    // Read-path security consumes closure ancestry as a materialized graph snapshot. Candidate search
    // results still require a current feature, while ancestor targets are evaluated only through
    // the lifecycle of their security assignments. Each fixture seeds under a shared upload and rebuilds
    // the closure before searching.
    //
    // Per SIMSBIOHUB-1080 (#499), search results are filtered to current features
    // (isSubmissionFeatureCurrent: record_effective_date <= now(), not end-dated, no successor). A draft (NULL) or
    // not-yet-effective (future) feature is therefore never a search result, regardless of any security
    // rule on it — the effective-date exclusion applies before security is even considered.
    // Matrix: an unpublished feature (draft NULL date, or not-yet-effective future date) is never a search
    // result, for anonymous and authenticated-without-scope callers alike — the active-feature filter
    // applies before security is even considered.
    const inactiveCallers: { caller: string; getUserId: () => Promise<number | null> }[] = [
      { caller: 'anonymous', getUserId: async () => null },
      { caller: 'an authenticated user without scope', getUserId: () => createOtherUser() }
    ];
    for (const { caller, getUserId } of inactiveCallers) {
      for (const { label, markFn } of [
        { label: 'NULL', markFn: markFeatureUnapproved },
        { label: 'in the future', markFn: markFeatureFutureDate }
      ] as const) {
        it(`excludes an unpublished feature (record_effective_date ${label}) from search for ${caller}, even with a security rule`, async () => {
          const submissionId = await createTestSubmission(connection);
          const uploadId = await createTestUpload(connection, submissionId);
          const featureId = await insertFeatureRow({
            submissionId,
            submissionUploadId: uploadId,
            featureTypeName: 'survey'
          });
          await secureFeature(connection, featureId);
          await markFn(featureId);

          await rebuildClosure(uploadId);

          const results = await searchInSubmission(submissionId, ['survey'], await getUserId());
          const featureIds = results.map((r) => r.submission_feature_id);

          expect(featureIds).to.not.include(featureId);
        });
      }
    }

    it('should hide feature from anonymous when security rule exists and record_effective_date is approved', async () => {
      // Baseline: insertFeatureRow sets record_effective_date = now(), so feature
      // with a security rule IS effectively secured. Anonymous should NOT see it.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const featureId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, featureId);

      await rebuildClosure(uploadId);

      const results = await searchInSubmission(submissionId, ['survey'], null);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.not.include(featureId);
    });

    it('hides an active child while its closure snapshot references a secured historical parent', async () => {
      // The closure is built while the parent is current, then the parent is ended without rebuilding it.
      // The historical parent is not itself a search result, but its enforcing security assignment still
      // protects the child because the materialized snapshot establishes it as the child's ancestor.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const parent = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const child = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: parent
      });
      await secureFeature(connection, parent);
      await rebuildClosure(uploadId);
      await connection.sql(SQL`
        UPDATE submission_feature
        SET record_end_date = now()
        WHERE submission_feature_id = ${parent};
      `);

      const results = await searchInSubmission(submissionId, ['survey', 'sample_site'], null);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.not.include(parent); // historical → not a search result
      expect(featureIds).to.not.include(child); // closure ancestor has enforcing security → hidden
    });

    it('does not enforce an ended security assignment from a historical closure target', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const parent = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const child = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: parent
      });
      await secureFeature(connection, parent);
      await rebuildClosure(uploadId);
      await connection.sql(SQL`
        UPDATE submission_feature
        SET record_end_date = now()
        WHERE submission_feature_id = ${parent};
      `);
      // A stale self-loop must not make the ended parent a current search result or banner match.
      const hiddenParent = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree(
        'survey',
        null,
        { type: 'anonymous' },
        { submissionIds: [submissionId] }
      );
      expect(hiddenParent).to.be.false;
      await unsecureFeature(parent);

      const paginatedParents = await searchRepo.searchFeaturesByExpressionTree(
        'survey',
        null,
        { limit: 25, sort: 'submission_feature_id', order: 'desc' },
        { type: 'anonymous' },
        { submissionIds: [submissionId] }
      );
      expect(paginatedParents).to.be.empty;

      const results = await searchInSubmission(submissionId, ['survey', 'sample_site'], null);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.not.include(parent);
      expect(featureIds).to.include(child);
    });

    it('should hide child from anonymous when parent is secured and approved', async () => {
      // Parent has a security rule AND record_effective_date = now(). The parent IS
      // effectively secured, so its child inherits security via closure ancestry and is hidden.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const parent = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const child = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: parent
      });
      await secureFeature(connection, parent);

      await rebuildClosure(uploadId);

      const results = await searchInSubmission(submissionId, ['survey', 'sample_site'], null);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.not.include(parent);
      expect(featureIds).to.not.include(child);
    });

    it('should hide feature from authenticated user (no scope) when record_effective_date is approved', async () => {
      // Approved security rule + no scope grant → feature is hidden, same as anonymous.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const featureId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, featureId);

      await rebuildClosure(uploadId);

      const userId = await createOtherUser();
      const results = await searchInSubmission(submissionId, ['survey'], userId);
      const featureIds = results.map((r) => r.submission_feature_id);

      expect(featureIds).to.not.include(featureId);
    });
  });

  describe('Upload status → bitmap eligibility', () => {
    it('should exclude features from denied uploads when building the bitmap', async () => {
      const scopeId = await setupApprovalTest('Denied Survey', 'denied-upload-test', { approved: false });
      expect(await getGrantedIds(scopeId)).to.be.empty;
    });

    it('should exclude features from unreviewed uploads when building the bitmap', async () => {
      const scopeId = await setupApprovalTest('Unreviewed Survey', 'unreviewed-upload-test', { approved: false });
      expect(await getGrantedIds(scopeId)).to.be.empty;
    });

    it('should include features from approved uploads when building the bitmap', async () => {
      // createTestFeature defaults record_effective_date = now(), simulating an approved upload
      const scopeId = await setupApprovalTest('Approved Survey', 'approved-upload-test');

      expect(await getGrantedIds(scopeId)).to.have.lengthOf(1);
    });

    it('should exclude features with future record_effective_date when building the bitmap', async () => {
      // A feature whose upload is approved but with a future effective date is not current,
      // so the bitmap does not grant it.
      const submissionId = await createTestSubmission(connection);
      const survey = await createTestFeature(connection, submissionId, 'survey', { name: 'Future Survey' });
      await secureFeature(connection, survey);

      await markFeatureFutureDate(survey);
      await rebuildClosureForSubmission(submissionId);

      const urn = `urn:${submissionId}:*:*`;
      const policyId = await createPolicy(connection, 'future-date-grant-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      expect(await getGrantedIds(scopeId)).to.be.empty;
    });

    it('should drop a feature from the bitmap when record_effective_date is set to NULL after the first build', async () => {
      // Build the bitmap for an approved+secured feature, then de-approve it and rebuild.
      const { featureId: survey, scopeId } = await setupSecuredScope('De-approved Survey', 'de-approve-grant-test');

      // The approved+secured feature is granted
      expect(await getGrantedIds(scopeId)).to.deep.equal([survey]);

      // De-approve: set record_effective_date to NULL
      await markFeatureUnapproved(survey);

      await buildScopeFeatureBitmap(scopeRepo, scopeId);

      expect(await getGrantedIds(scopeId)).to.be.empty;
    });
  });

  describe('Narrowed URN bitmap builds', () => {
    it('should grant a specific feature by ID even when its ancestor is secured', async () => {
      const { telemetry, scopeId } = await setupDeepHierarchyScope(
        ['survey', 'telemetry'],
        (ids) => `urn:${ids.submissionId}:*:${ids.telemetry}`,
        'specific-feature-urn-test'
      );

      expect(await getGrantedIds(scopeId)).to.deep.equal([telemetry]);
    });

    it('should grant type-scoped features even when a different-type ancestor is secured', async () => {
      const { telemetry, scopeId } = await setupDeepHierarchyScope(
        ['survey', 'observation', 'telemetry'],
        (ids) => `urn:${ids.submissionId}:telemetry:*`,
        'type-scoped-urn-test'
      );

      expect(await getGrantedIds(scopeId)).to.deep.equal([telemetry]);
    });

    it('should grant a specific feature by ID with wildcard submission', async () => {
      const { telemetry, scopeId } = await setupDeepHierarchyScope(
        ['survey', 'telemetry'],
        (ids) => `urn:*:*:${ids.telemetry}`,
        'wildcard-sub-specific-feature-test'
      );

      expect(await getGrantedIds(scopeId)).to.deep.equal([telemetry]);
    });

    it('should grant all matching features for wildcard-submission type-scoped URN (urn:*:telemetry:*)', async () => {
      // Two submissions, each with a secured telemetry feature.
      // URN: urn:*:telemetry:* — wildcard submission, type = telemetry.
      // Both telemetry features should be granted.
      // Note: seed data may contain additional secured telemetry features that are also
      // granted — assert on inclusion of test features, not exact count.
      const sub1 = await createTestSubmission(connection);
      const telem1 = await createTestFeature(connection, sub1, 'telemetry', { name: 'Telem 1' });
      await secureFeature(connection, telem1);

      const sub2 = await createTestSubmission(connection);
      const telem2 = await createTestFeature(connection, sub2, 'telemetry', { name: 'Telem 2' });
      await secureFeature(connection, telem2);

      // Also create a secured survey feature — it should NOT match the telemetry scope
      const survey = await createTestFeature(connection, sub1, 'survey', { name: 'Survey' });
      await secureFeature(connection, survey);

      await rebuildClosureForSubmission(sub1);
      await rebuildClosureForSubmission(sub2);

      const urn = 'urn:*:telemetry:*';
      const policyId = await createPolicy(connection, 'wildcard-sub-type-test');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      const grantedIds = await getGrantedIds(scopeId);
      const testFeatureIds = [telem1, telem2, survey];
      // Both telemetry features are granted (cross-submission wildcard match), and the survey feature is not:
      // it has the wrong feature type for this scope.
      expect(grantedIds?.filter((id) => testFeatureIds.includes(id))).to.eql([telem1, telem2].sort((a, b) => a - b));
    });
  });

  // ── findScopeIdsMatchingSubmission → URN pattern matching ───────────

  describe('findScopeIdsMatchingSubmission → URN pattern matching', () => {
    // Seed data may include security scopes with wildcard URNs (urn_submission_id = '*')
    // that match any submission. Tests use a baseline snapshot to isolate assertions
    // to scopes created within the test.
    //
    // A live team_policy link is required for the gate (SIMSBIOHUB-985 invariant) —
    // each test wires one so the URN-matching predicates are what's actually being
    // exercised. Tests that target the gate itself live in the next describe block.

    it('should match a submission-scoped URN (urn:{subId}:*:*)', async () => {
      const submissionId = await createTestSubmission(connection);
      const baseline = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);

      const policyId = await createPolicy(connection, 'sub-scope-match');
      const stmtId = await createPolicyStatement(connection, policyId, `urn:${submissionId}:*:*`);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, `urn:${submissionId}:*:*`);
      const teamId = await createTeam(connection, 'sub-scope-team');
      await createTeamPolicy(connection, teamId, policyId);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      const scopeIds = result.map((r) => r.security_scope_id);

      expect(scopeIds).to.include(scopeId);
      expect(result).to.have.lengthOf(baseline.length + 1);
    });

    it('should match a wildcard URN (urn:*:*:*) for any submission', async () => {
      const submissionId = await createTestSubmission(connection);
      const baseline = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);

      const policyId = await createPolicy(connection, 'wildcard-match');
      const stmtId = await createPolicyStatement(connection, policyId, 'urn:*:*:*');
      const scopeId = await setupScopeChain(scopeRepo, stmtId, 'urn:*:*:*');
      const teamId = await createTeam(connection, 'wildcard-team');
      await createTeamPolicy(connection, teamId, policyId);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      const scopeIds = result.map((r) => r.security_scope_id);

      expect(scopeIds).to.include(scopeId);
      expect(result).to.have.lengthOf(baseline.length + 1);
    });

    it('should match a type-scoped wildcard URN (urn:*:telemetry:*) for any submission', async () => {
      const submissionId = await createTestSubmission(connection);

      const policyId = await createPolicy(connection, 'type-wildcard-match');
      const stmtId = await createPolicyStatement(connection, policyId, 'urn:*:telemetry:*');
      const scopeId = await setupScopeChain(scopeRepo, stmtId, 'urn:*:telemetry:*');
      const teamId = await createTeam(connection, 'type-wildcard-team');
      await createTeamPolicy(connection, teamId, policyId);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      const scopeIds = result.map((r) => r.security_scope_id);

      // urn_submission_id = '*' matches any submission
      expect(scopeIds).to.include(scopeId);
    });

    it('should not match a submission-scoped URN for a different submission', async () => {
      const sub1 = await createTestSubmission(connection);
      const sub2 = await createTestSubmission(connection);
      const baseline = await scopeRepo.findScopeIdsMatchingSubmission(sub2);

      const policyId = await createPolicy(connection, 'no-match');
      const stmtId = await createPolicyStatement(connection, policyId, `urn:${sub1}:*:*`);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, `urn:${sub1}:*:*`);
      const teamId = await createTeam(connection, 'no-match-team');
      await createTeamPolicy(connection, teamId, policyId);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(sub2);
      const scopeIds = result.map((r) => r.security_scope_id);

      // sub1-scoped scope should NOT appear in sub2's results
      expect(scopeIds).to.not.include(scopeId);
      expect(result).to.have.lengthOf(baseline.length);
    });

    it('should return both specific and wildcard scopes for same submission', async () => {
      const submissionId = await createTestSubmission(connection);
      const baseline = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);

      // Submission-scoped scope
      const policyA = await createPolicy(connection, 'specific-match');
      const stmtA = await createPolicyStatement(connection, policyA, `urn:${submissionId}:*:*`);
      const scopeIdA = await setupScopeChain(scopeRepo, stmtA, `urn:${submissionId}:*:*`);
      const teamA = await createTeam(connection, 'specific-team');
      await createTeamPolicy(connection, teamA, policyA);

      // Wildcard scope (different hash → different scope row)
      const policyB = await createPolicy(connection, 'wildcard-also-match');
      const stmtB = await createPolicyStatement(connection, policyB, 'urn:*:*:*');
      const scopeIdB = await setupScopeChain(scopeRepo, stmtB, 'urn:*:*:*');
      const teamB = await createTeam(connection, 'wildcard-also-team');
      await createTeamPolicy(connection, teamB, policyB);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      const scopeIds = result.map((r) => r.security_scope_id);

      expect(scopeIds).to.include(scopeIdA);
      expect(scopeIds).to.include(scopeIdB);
      expect(result).to.have.lengthOf(baseline.length + 2);
    });

    it('should not match soft-deleted policy statements', async () => {
      const submissionId = await createTestSubmission(connection);
      const baseline = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);

      const policyId = await createPolicy(connection, 'soft-deleted-match');
      const stmtId = await createPolicyStatement(connection, policyId, `urn:${submissionId}:*:*`);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, `urn:${submissionId}:*:*`);
      const teamId = await createTeam(connection, 'soft-deleted-team');
      await createTeamPolicy(connection, teamId, policyId);

      await softDeleteStatement(stmtId);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      const scopeIds = result.map((r) => r.security_scope_id);

      // Scope exists but its statement is soft-deleted — should not match
      expect(scopeIds).to.not.include(scopeId);
      expect(result).to.have.lengthOf(baseline.length);
    });

    it('should deduplicate when two statements share the same scope', async () => {
      const submissionId = await createTestSubmission(connection);
      const baseline = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      const urn = `urn:${submissionId}:*:*`;

      // Two policies with the same URN → same scope (shared by hash)
      const policyA = await createPolicy(connection, 'dedup-A');
      const stmtA = await createPolicyStatement(connection, policyA, urn);
      const scopeIdA = await setupScopeChain(scopeRepo, stmtA, urn);
      const teamA = await createTeam(connection, 'dedup-team-A');
      await createTeamPolicy(connection, teamA, policyA);

      const policyB = await createPolicy(connection, 'dedup-B');
      const stmtB = await createPolicyStatement(connection, policyB, urn);
      const scopeIdB = await setupScopeChain(scopeRepo, stmtB, urn);
      const teamB = await createTeam(connection, 'dedup-team-B');
      await createTeamPolicy(connection, teamB, policyB);

      // Same scope_hash → same scope row
      expect(scopeIdA).to.equal(scopeIdB);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);

      // DISTINCT in the query → only 1 new scope despite 2 statements
      expect(result).to.have.lengthOf(baseline.length + 1);
    });
  });

  // ── findScopeIdsMatchingSubmission → team_policy gate (SIMSBIOHUB-985) ──

  describe('findScopeIdsMatchingSubmission → team_policy gate', () => {
    // Edge case #9 from spec.md: scope bitmap refreshes must not fire for scopes
    // outside the team-link set. The repository gates on a live team_policy so
    // orphaned scopes (no team granted) don't drive wasted bitmap refresh jobs.

    it('should not return scopes for an approved policy with no team_policy', async () => {
      const submissionId = await createTestSubmission(connection);
      const baseline = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);

      const policyId = await createPolicy(connection, 'no-team-policy');
      const stmtId = await createPolicyStatement(connection, policyId, `urn:${submissionId}:*:*`);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, `urn:${submissionId}:*:*`);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      const scopeIds = result.map((r) => r.security_scope_id);

      expect(scopeIds).to.not.include(scopeId);
      expect(result).to.have.lengthOf(baseline.length);
    });

    it('should drop a scope from the result after its last team_policy is soft-deleted', async () => {
      const submissionId = await createTestSubmission(connection);

      const policyId = await createPolicy(connection, 'orphan-on-delete');
      const stmtId = await createPolicyStatement(connection, policyId, `urn:${submissionId}:*:*`);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, `urn:${submissionId}:*:*`);
      const teamId = await createTeam(connection, 'orphan-on-delete-team');
      const teamPolicyId = await createTeamPolicy(connection, teamId, policyId);

      // While the team_policy is live, the scope appears
      const before = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      expect(before.map((r) => r.security_scope_id)).to.include(scopeId);

      // After the only team_policy is soft-deleted, the scope is gated out
      await softDeleteTeamPolicy(teamPolicyId);
      const after = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      expect(after.map((r) => r.security_scope_id)).to.not.include(scopeId);
    });

    it('should keep a shared scope while any team_policy still references its policy', async () => {
      const submissionId = await createTestSubmission(connection);
      const urn = `urn:${submissionId}:*:*`;

      const policyId = await createPolicy(connection, 'shared-team-policies');
      const stmtId = await createPolicyStatement(connection, policyId, urn);
      const scopeId = await setupScopeChain(scopeRepo, stmtId, urn);

      const teamA = await createTeam(connection, 'shared-A');
      const teamB = await createTeam(connection, 'shared-B');
      const tpA = await createTeamPolicy(connection, teamA, policyId);
      await createTeamPolicy(connection, teamB, policyId);

      // Drop only one of the two links — the other still justifies the scope
      await softDeleteTeamPolicy(tpA);

      const result = await scopeRepo.findScopeIdsMatchingSubmission(submissionId);
      expect(result.map((r) => r.security_scope_id)).to.include(scopeId);
    });
  });

  // ── Detail/properties route gate (TeamAuthorizationRepository) ────────
  //
  // The feature detail + properties routes authorize via isSubmissionFeatureAccessibleToUser,
  // which reuses the same ancestry-aware isAccessibleToUser fragment as the search read path.
  // These cases prove the gate agrees with search — in particular that a descendant secured
  // only via an ancestor is now accessible (the old own-URN gate denied it).
  describe('isSubmissionFeatureAccessibleToUser', () => {
    it('grants a team member access to a descendant secured only via an ancestor', async () => {
      // survey(secured) → sample_site → species_observation, one upload. Scope matches ONLY the
      // survey's own type, so the descendants are reachable solely through the closure ancestry —
      // exactly the case the previous own-URN gate denied.
      const { submissionId, grandparent, parent, child } = await seedSecuredGrandparentHierarchy();
      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, `urn:${submissionId}:survey:*`, userId, 'Ancestry Gate Team');

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, grandparent)).to.be.true;
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, parent)).to.be.true;
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, child)).to.be.true;
    });

    it('denies a user with no matching scope access to the secured subtree', async () => {
      const { grandparent, parent, child } = await seedSecuredGrandparentHierarchy();
      const userId = await createOtherUser();

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, grandparent)).to.be.false;
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, parent)).to.be.false;
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, child)).to.be.false;
    });

    it('grants any user access to an unsecured feature', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const openFeature = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await rebuildClosure(uploadId);
      const userId = await createOtherUser();

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, openFeature)).to.be.true;
    });

    it('reconstructs historical inherited security after closure drops the historical source', async () => {
      const { historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: true,
        currentSecured: false
      });
      const closureRows = await connection.sql(SQL`
        SELECT 1
        FROM submission_feature_closure
        WHERE source_submission_feature_id = ${historicalFeatureId};
      `);
      expect(closureRows.rowCount).to.equal(0);

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;
    });

    it('evaluates security on stored historical ancestry as it exists now', async () => {
      const { historicalParentId, historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: true,
        currentSecured: false
      });
      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;

      await connection.sql(SQL`
        UPDATE submission_feature_security
        SET record_end_date = now() - interval '1 second'
        WHERE submission_feature_id = ${historicalParentId};
      `);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.true;
    });

    it('denies historical open content when its terminal current feature is secured', async () => {
      const { historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: false,
        currentSecured: true
      });

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;
    });

    it('does not revoke direct-ID access solely because a feature is superseded', async () => {
      const { historicalFeatureId, currentFeatureId } = await seedHistoricalFeature({
        historicalSecured: false,
        currentSecured: false
      });
      const repo = new TeamAuthorizationRepository(connection);

      // The caller still passes both the historical and terminal-current access checks.
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.true;

      // A later security change on the terminal current feature may legitimately revoke that access.
      await secureFeature(connection, currentFeatureId);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;
    });

    it('reflects removal and reapplication of current security on historical ancestry', async () => {
      const { historicalParentId, historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: true,
        currentSecured: false
      });
      const repo = new TeamAuthorizationRepository(connection);

      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;

      await connection.sql(
        SQL`DELETE FROM submission_feature_security WHERE submission_feature_id = ${historicalParentId} AND security_rule_id = 1`
      );
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.true;

      await secureFeature(connection, historicalParentId);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;
    });

    it('allows a superseded feature only when the caller passes historical and current access checks', async () => {
      const { submissionId, historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: true,
        currentSecured: true
      });
      const userId = connection.systemUserId();
      await setupFullAccess(
        connection,
        scopeRepo,
        `urn:${submissionId}:sample_site:*`,
        userId,
        'Historical dual-context team'
      );

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, historicalFeatureId)).to.be.true;
    });

    it('evaluates historical entitlement against current team membership', async () => {
      const { submissionId, historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: true,
        currentSecured: false
      });
      const userId = await createOtherUser();
      const { teamId } = await setupFullAccess(
        connection,
        scopeRepo,
        `urn:${submissionId}:sample_site:*`,
        userId,
        'Historical current-membership team'
      );
      const repo = new TeamAuthorizationRepository(connection);

      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, historicalFeatureId)).to.be.true;

      await connection.sql(SQL`
        UPDATE team_member
        SET record_end_date = clock_timestamp()
        WHERE team_id = ${teamId}::uuid
          AND system_user_id = ${userId}
          AND record_end_date IS NULL;
      `);

      expect(await repo.isSubmissionFeatureAccessibleToUser(userId, historicalFeatureId)).to.be.false;
    });

    it('walks a cyclic stored parent chain safely without leaving the submission', async () => {
      const { historicalParentId, historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: false,
        currentSecured: false
      });
      await connection.sql(SQL`
        UPDATE submission_feature
        SET parent_submission_feature_id = ${historicalFeatureId}
        WHERE submission_feature_id = ${historicalParentId};
      `);

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.true;
    });

    it('fails closed for a cross-submission successor', async () => {
      const { historicalFeatureId } = await seedHistoricalFeature({
        historicalSecured: false,
        currentSecured: false
      });
      const otherSubmissionId = await createTestSubmission(connection);
      const otherUploadId = await createTestUpload(connection, otherSubmissionId);
      const crossSubmissionFeatureId = await insertFeatureRow({
        submissionId: otherSubmissionId,
        submissionUploadId: otherUploadId,
        featureTypeName: 'survey'
      });
      await rebuildClosure(otherUploadId);
      const repo = new TeamAuthorizationRepository(connection);

      await connection.sql(SQL`
        UPDATE submission_feature
        SET successor_submission_feature_id = ${crossSubmissionFeatureId}
        WHERE submission_feature_id = ${historicalFeatureId};
      `);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;
    });

    it('uses lifecycle state for the authorization branch and fails closed while successor closure is missing', async () => {
      const { submissionId, historicalFeatureId, currentFeatureId } = await seedHistoricalFeature({
        historicalSecured: false,
        currentSecured: false,
        rebuildCurrentClosure: false
      });
      const closureState = await connection.sql(SQL`
        SELECT
          EXISTS (
            SELECT 1
            FROM submission_feature_closure
            WHERE source_submission_feature_id = ${historicalFeatureId}
              AND target_submission_feature_id = ${historicalFeatureId}
          ) AS historical_self_loop,
          EXISTS (
            SELECT 1
            FROM submission_feature_closure
            WHERE source_submission_feature_id = ${currentFeatureId}
              AND target_submission_feature_id = ${currentFeatureId}
          ) AS current_self_loop;
      `);
      const lifecycleState = await connection.sql(SQL`
        SELECT
          submission_feature_id,
          record_effective_date <= now()
            AND (record_end_date IS NULL OR now() < record_end_date)
            AND successor_submission_feature_id IS NULL AS current
        FROM submission_feature
        WHERE submission_feature_id IN (${historicalFeatureId}, ${currentFeatureId})
        ORDER BY submission_feature_id;
      `);

      expect(closureState.rows[0]).to.deep.equal({ historical_self_loop: true, current_self_loop: false });
      expect(lifecycleState.rows).to.deep.include({ submission_feature_id: historicalFeatureId, current: false });
      expect(lifecycleState.rows).to.deep.include({ submission_feature_id: currentFeatureId, current: true });

      const repo = new TeamAuthorizationRepository(connection);
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, currentFeatureId)).to.be.false;
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.false;

      await rebuildClosureForSubmission(submissionId);

      expect(await repo.isSubmissionFeatureAccessibleToUser(null, currentFeatureId)).to.be.true;
      expect(await repo.isSubmissionFeatureAccessibleToUser(null, historicalFeatureId)).to.be.true;
    });
  });
});
