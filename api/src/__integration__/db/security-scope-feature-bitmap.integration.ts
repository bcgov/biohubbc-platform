// Integration test for the security scope feature bitmap — verifies the schema contract
// (the feature_ids roaringbitmap column on security_scope) and the bitmap build
// (SecurityScopeService.startScopeFeatureBitmapBuild and buildScopeFeatureBitmapBatch) against the real database.
//
// Closure rows for the fixtures are written by hand rather than through the closure recompute, so
// the spec can hold shapes the recompute never produces together: a non-current feature that still
// has closure rows, and a current feature with ancestry rows but no self-loop.
//
// Each test's rows are written in a transaction that is ROLLED BACK, so no test data is persisted.
// The "policy change publishes the scope jobs" block COMMITS pg-boss queue definitions: it creates
// the scope anchor queue and, when no worker has, the bitmap queue. It deletes the bitmap queue it
// created; the anchor queue definition stays. Job rows are sent through the test's connection and
// roll back with it.
//
// Run: make test-db
// Requires: make web (database must be running, migrations applied)

import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { JobQueues } from '../../queue/jobs';
import { initPgBoss, stopPgBoss } from '../../queue/pg-boss-service';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  buildFullScopeFeatureBitmap,
  computeAnchors,
  createPolicy,
  createPolicyStatement,
  createTeam,
  createTeamPolicy,
  secureFeature
} from '../helpers/test-rbac-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

describe('Security scope feature bitmap (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let scopeRepo: SecurityScopeRepository;
  let scopeService: SecurityScopeService;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    scopeRepo = new SecurityScopeRepository(connection);
    scopeService = new SecurityScopeService(connection);
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * Insert one submission_feature under the given upload. `ended` makes the feature non-current
   * (published, then ended a day ago).
   */
  async function insertFeatureRow(params: {
    submissionId: number;
    submissionUploadId: string;
    featureTypeName: string;
    parentFeatureId?: number;
    ended?: boolean;
  }): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (
        submission_id,
        submission_upload_id,
        feature_type_id,
        parent_submission_feature_id,
        data,
        data_byte_size,
        record_effective_date,
        record_end_date
      )
      VALUES (
        ${params.submissionId},
        ${params.submissionUploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = ${params.featureTypeName} LIMIT 1),
        ${params.parentFeatureId ?? null},
        '{}'::jsonb,
        500,
        now() - INTERVAL '2 days',
        CASE WHEN ${params.ended ?? false}::boolean THEN now() - INTERVAL '1 day' END
      )
      RETURNING submission_feature_id;
    `);

    return result.rows[0].submission_feature_id;
  }

  /**
   * Insert one closure row: `descendantId` (source) reaches `ancestorId` (target) through parent
   * ancestry. Pass the same id twice for a self-loop.
   */
  async function insertClosureRow(descendantId: number, ancestorId: number): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
      VALUES (${descendantId}, ${ancestorId}, true);
    `);
  }

  /**
   * Create a scope for the URN, referenced by an active ALLOW statement of an approved policy, so
   * `resolveUrnForScope` resolves it.
   */
  async function createResolvableScope(urn: string): Promise<string> {
    const policyId = await createPolicy(connection, `Bitmap policy ${urn}`);
    const statementId = await createPolicyStatement(connection, policyId, urn);
    const result = await connection.sql(SQL`
      SELECT security_scope_id
      FROM policy_statement
      WHERE policy_statement_id = ${statementId};
    `);

    return result.rows[0].security_scope_id;
  }

  /**
   * One submission holding a secured survey with a subtree, plus features outside what a
   * `urn:<submission>:survey:*` scope grants.
   *
   *   survey (secured, anchor)
   *   ├── sampleSite              other type, current, self-loop
   *   │   └── samplePeriod        other type, current, self-loop
   *   ├── observation             other type, current, self-loop
   *   ├── endedChild              NOT current (ended), has self-loop and ancestry rows
   *   └── noSelfLoopChild         current, ancestry row only, NO self-loop
   *   report (secured)            other type, outside the subtree
   *   dataset (not secured)       other type, outside the subtree
   */
  async function seedSurveySubtree(): Promise<{
    submissionId: number;
    surveyId: number;
    grantedIds: number[];
    endedChildId: number;
    noSelfLoopChildId: number;
    unrelatedSecuredId: number;
    unsecuredDatasetId: number;
  }> {
    const submissionId = await createTestSubmission(connection);
    const submissionUploadId = await createTestUpload(connection, submissionId);
    const base = { submissionId, submissionUploadId };

    const surveyId = await insertFeatureRow({ ...base, featureTypeName: 'survey' });
    const sampleSiteId = await insertFeatureRow({ ...base, featureTypeName: 'sample_site', parentFeatureId: surveyId });
    const samplePeriodId = await insertFeatureRow({
      ...base,
      featureTypeName: 'sample_period',
      parentFeatureId: sampleSiteId
    });
    const observationId = await insertFeatureRow({
      ...base,
      featureTypeName: 'species_observation',
      parentFeatureId: surveyId
    });
    const endedChildId = await insertFeatureRow({
      ...base,
      featureTypeName: 'sample_site',
      parentFeatureId: surveyId,
      ended: true
    });
    const noSelfLoopChildId = await insertFeatureRow({
      ...base,
      featureTypeName: 'sample_site',
      parentFeatureId: surveyId
    });
    const unrelatedSecuredId = await insertFeatureRow({ ...base, featureTypeName: 'report' });
    const unsecuredDatasetId = await insertFeatureRow({ ...base, featureTypeName: 'dataset' });

    await secureFeature(connection, surveyId);
    await secureFeature(connection, unrelatedSecuredId);

    // Self-loops: every feature except noSelfLoopChild. The ended child keeps its rows so that only
    // its lifecycle state, not a missing closure row, can keep it out of the bitmap.
    for (const featureId of [
      surveyId,
      sampleSiteId,
      samplePeriodId,
      observationId,
      endedChildId,
      unrelatedSecuredId,
      unsecuredDatasetId
    ]) {
      await insertClosureRow(featureId, featureId);
    }

    // Ancestry: descendant (source) → ancestor (target).
    await insertClosureRow(sampleSiteId, surveyId);
    await insertClosureRow(samplePeriodId, sampleSiteId);
    await insertClosureRow(samplePeriodId, surveyId);
    await insertClosureRow(observationId, surveyId);
    await insertClosureRow(endedChildId, surveyId);
    await insertClosureRow(noSelfLoopChildId, surveyId);

    return {
      submissionId,
      surveyId,
      grantedIds: [surveyId, sampleSiteId, samplePeriodId, observationId].sort((a, b) => a - b),
      endedChildId,
      noSelfLoopChildId,
      unrelatedSecuredId,
      unsecuredDatasetId
    };
  }

  async function getAnchorIds(securityScopeId: string): Promise<number[]> {
    const result = await connection.sql(SQL`
      SELECT anchor_submission_feature_id
      FROM security_scope_anchor
      WHERE security_scope_id = ${securityScopeId}
      ORDER BY anchor_submission_feature_id;
    `);

    return result.rows.map((row) => row.anchor_submission_feature_id);
  }

  /**
   * Resolve the scope's URN, compute its anchors, then build its bitmap — the order the anchor and
   * bitmap jobs run in. Returns false, building nothing, when the URN does not resolve.
   */
  async function computeAnchorsAndBuildBitmap(securityScopeId: string): Promise<boolean> {
    const urn = await scopeService.resolveUrnForScope(securityScopeId);

    if (!urn) {
      return false;
    }

    await computeAnchors(scopeRepo, securityScopeId);
    await buildFullScopeFeatureBitmap(scopeService, securityScopeId, urn);

    return true;
  }

  async function getBitmap(securityScopeId: string): Promise<{
    ids: number[] | null;
    cardinality: number | null;
    bytes: Buffer | null;
    isRunOptimised: boolean | null;
  }> {
    const result = await connection.sql(SQL`
      SELECT
        rb_to_array(feature_ids) AS ids,
        rb_cardinality(feature_ids)::integer AS cardinality,
        feature_ids::bytea AS bytes,
        feature_ids::bytea = rb_runoptimize(feature_ids)::bytea AS is_run_optimised
      FROM security_scope
      WHERE security_scope_id = ${securityScopeId};
    `);
    const row = result.rows[0];

    return {
      ids: row.ids === null ? null : [...row.ids].sort((a: number, b: number) => a - b),
      cardinality: row.cardinality,
      bytes: row.bytes,
      isRunOptimised: row.is_run_optimised
    };
  }

  /**
   * What the scope's stored anchors grant: each anchor and its descendants (closure rows with
   * `is_ancestor = true`, descendant on the source side), restricted to current features that have
   * a closure self-loop.
   */
  async function getIdsGrantedByAnchors(securityScopeId: string): Promise<number[]> {
    const result = await connection.sql(SQL`
      SELECT DISTINCT closure.source_submission_feature_id AS submission_feature_id
      FROM security_scope_anchor anchor
      JOIN submission_feature_closure closure
        ON closure.target_submission_feature_id = anchor.anchor_submission_feature_id
       AND closure.is_ancestor = true
      JOIN submission_feature feature
        ON feature.submission_feature_id = closure.source_submission_feature_id
      WHERE anchor.security_scope_id = ${securityScopeId}
        AND feature.record_effective_date <= now()
        AND (feature.record_end_date IS NULL OR now() < feature.record_end_date)
        AND feature.successor_submission_feature_id IS NULL
        AND EXISTS (
          SELECT 1
          FROM submission_feature_closure self_loop
          WHERE self_loop.source_submission_feature_id = closure.source_submission_feature_id
            AND self_loop.target_submission_feature_id = closure.source_submission_feature_id
        )
      ORDER BY 1;
    `);

    return result.rows.map((row) => row.submission_feature_id);
  }

  // ── Tests ────────────────────────────────────────────────────────────

  it('security_scope has a nullable feature_ids roaringbitmap column and the extension is installed', async () => {
    const columns = await connection.sql(SQL`
      SELECT is_nullable, udt_name
      FROM information_schema.columns
      WHERE table_schema = 'biohub'
        AND table_name = 'security_scope'
        AND column_name = 'feature_ids'
    `);

    expect(columns.rows, 'biohub.security_scope.feature_ids column').to.have.length(1);
    expect(columns.rows[0].is_nullable).to.equal('YES');
    expect(columns.rows[0].udt_name).to.equal('roaringbitmap');

    const extensions = await connection.sql(SQL`
      SELECT extname
      FROM pg_extension
      WHERE extname = 'roaringbitmap'
    `);

    expect(extensions.rows, 'roaringbitmap extension').to.have.length(1);
  });

  it('the bitmap holds exactly the anchor and its current, self-looped descendants, run-optimised, and is empty rather than NULL for a scope that matches no secured feature', async () => {
    const fixture = await seedSurveySubtree();
    const scopeId = await createResolvableScope(`urn:${fixture.submissionId}:survey:*`);
    // The dataset exists in the submission but is not secured, so this scope matches no secured feature.
    const emptyScopeId = await createResolvableScope(`urn:${fixture.submissionId}:dataset:*`);

    expect(await computeAnchorsAndBuildBitmap(scopeId), 'survey scope resolves').to.be.true;
    expect(await computeAnchorsAndBuildBitmap(emptyScopeId), 'dataset scope resolves').to.be.true;

    // Fixture check: the survey is the scope's only anchor, and the empty scope has none.
    expect(await getAnchorIds(scopeId)).to.eql([fixture.surveyId]);
    expect(await getAnchorIds(emptyScopeId)).to.eql([]);

    const bitmap = await getBitmap(scopeId);

    expect(bitmap.ids).to.eql(fixture.grantedIds);
    expect(bitmap.ids, 'non-current descendant').to.not.include(fixture.endedChildId);
    expect(bitmap.ids, 'descendant with no closure self-loop').to.not.include(fixture.noSelfLoopChildId);
    expect(bitmap.ids, 'secured feature of another type outside the subtree').to.not.include(
      fixture.unrelatedSecuredId
    );
    expect(bitmap.ids, 'unsecured feature outside the subtree').to.not.include(fixture.unsecuredDatasetId);
    expect(bitmap.isRunOptimised, 'feature_ids::bytea = rb_runoptimize(feature_ids)::bytea').to.be.true;

    const emptyBitmap = await getBitmap(emptyScopeId);

    expect(emptyBitmap.bytes, 'empty scope feature_ids is not NULL').to.not.be.null;
    expect(emptyBitmap.cardinality).to.equal(0);
    expect(emptyBitmap.ids).to.eql([]);
    expect(emptyBitmap.isRunOptimised).to.be.true;
  });

  it('building a scope bitmap twice on unchanged data stores the same bytes', async () => {
    const fixture = await seedSurveySubtree();
    const scopeId = await createResolvableScope(`urn:${fixture.submissionId}:survey:*`);

    expect(await computeAnchorsAndBuildBitmap(scopeId), 'scope resolves').to.be.true;
    const first = await getBitmap(scopeId);

    expect(await computeAnchorsAndBuildBitmap(scopeId), 'scope resolves').to.be.true;
    const second = await getBitmap(scopeId);

    expect(first.bytes, 'feature_ids after the first build').to.not.be.null;
    expect(first.ids).to.eql(fixture.grantedIds);
    expect(second.bytes?.toString('hex')).to.equal(first.bytes?.toString('hex'));
  });

  it('every resolvable scope bitmap equals the features its stored anchors grant', async function () {
    this.timeout(120000);

    // Test-created scopes with anchors, so the comparison is never limited to whatever is seeded.
    const fixture = await seedSurveySubtree();
    const surveyScopeId = await createResolvableScope(`urn:${fixture.submissionId}:survey:*`);
    const submissionScopeId = await createResolvableScope(`urn:${fixture.submissionId}:*:*`);

    const scopes = await connection.sql(SQL`
      SELECT security_scope_id
      FROM security_scope
      ORDER BY security_scope_id;
    `);

    const comparedScopeIds: string[] = [];
    let comparedScopesWithAnchors = 0;

    for (const scope of scopes.rows) {
      const scopeId: string = scope.security_scope_id;

      if (!(await computeAnchorsAndBuildBitmap(scopeId))) {
        continue;
      }

      // Compare right after the build: bitmaps are not refreshed on uploads or rule changes yet.
      const expectedIds = await getIdsGrantedByAnchors(scopeId);
      const bitmap = await getBitmap(scopeId);

      expect(bitmap.ids, `feature_ids of scope ${scopeId}`).to.eql(expectedIds);

      comparedScopeIds.push(scopeId);
      comparedScopesWithAnchors += expectedIds.length > 0 ? 1 : 0;
    }

    expect(comparedScopeIds).to.include.members([surveyScopeId, submissionScopeId]);
    expect(comparedScopesWithAnchors, 'compared scopes that grant at least one feature').to.be.greaterThan(0);
    expect(await getIdsGrantedByAnchors(surveyScopeId)).to.eql(fixture.grantedIds);
  });

  // Publishes through the real pg-boss publishers: `SecurityScopeService.dependencies` is not stubbed.
  // The publishers insert the job rows through the test's connection, so the rows are visible to
  // the test and rolled back with it.
  describe('policy change publishes the scope jobs', () => {
    let createdBitmapQueue = false;

    before(async () => {
      const boss = await initPgBoss();
      // The worker creates the anchor queue with the `short` policy.
      await boss.createQueue(JobQueues.COMPUTE_SCOPE_ANCHORS, { policy: 'short' });

      // A queue must exist before a job can be sent to it. Create the bitmap queue only when no
      // worker has, and remove it again afterwards, so the spec leaves no queue definition behind.
      if (!(await boss.getQueue(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP))) {
        await boss.createQueue(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, { policy: 'short' });
        createdBitmapQueue = true;
      }
    });

    after(async () => {
      if (createdBitmapQueue) {
        const boss = await initPgBoss();
        await boss.deleteQueue(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP);
      }

      await stopPgBoss();
    });

    /**
     * Create a policy with one ALLOW statement on a URN no other scope uses, so the statement's
     * scope has no queued job from anywhere else.
     */
    async function createPolicyWithAllowStatement(
      status: 'approved' | 'requested'
    ): Promise<{ policyId: string; statementId: string; securityScopeId: string }> {
      const submissionId = await createTestSubmission(connection);
      const policyId = await createPolicy(connection, `Bitmap job policy ${submissionId}`, status);
      const statementId = await createPolicyStatement(connection, policyId, `urn:${submissionId}:survey:*`);
      const result = await connection.sql(SQL`
        SELECT security_scope_id
        FROM policy_statement
        WHERE policy_statement_id = ${statementId};
      `);

      return { policyId, statementId, securityScopeId: result.rows[0].security_scope_id };
    }

    /**
     * Read the scope ids of the jobs queued under `queueName` for the given scope.
     */
    async function getQueuedScopeIds(queueName: string, securityScopeId: string): Promise<string[]> {
      const result = await connection.sql(SQL`
        SELECT data->>'securityScopeId' AS security_scope_id
        FROM pgboss.job
        WHERE name = ${queueName}
          AND data->>'securityScopeId' = ${securityScopeId};
      `);

      return result.rows.map((row) => row.security_scope_id);
    }

    it('an approved policy with an active ALLOW statement publishes one anchor job and one bitmap job for the statement scope', async () => {
      const { policyId, securityScopeId } = await createPolicyWithAllowStatement('approved');

      const materialized = await scopeService.materializePolicyStatementScopes(policyId);

      expect(materialized).to.be.true;
      expect(
        await getQueuedScopeIds(JobQueues.COMPUTE_SCOPE_ANCHORS, securityScopeId),
        `${JobQueues.COMPUTE_SCOPE_ANCHORS} jobs for the scope`
      ).to.eql([securityScopeId]);
      expect(
        await getQueuedScopeIds(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, securityScopeId),
        `${JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP} jobs for the scope`
      ).to.eql([securityScopeId]);
    });

    /**
     * Store a bitmap on the scope, standing in for one built while a team held it.
     */
    async function storeBitmap(securityScopeId: string): Promise<void> {
      await connection.sql(SQL`
        UPDATE security_scope
        SET feature_ids = rb_build(ARRAY[1, 2, 3])
        WHERE security_scope_id = ${securityScopeId};
      `);
    }

    async function getBitmapIds(securityScopeId: string): Promise<number[] | null> {
      const result = await connection.sql(SQL`
        SELECT rb_to_array(feature_ids) AS ids
        FROM security_scope
        WHERE security_scope_id = ${securityScopeId};
      `);

      return result.rows[0].ids;
    }

    it('a statement scope that no team holds has its bitmap set to NULL, so it grants nothing until its build runs', async () => {
      const { policyId, securityScopeId } = await createPolicyWithAllowStatement('approved');
      await storeBitmap(securityScopeId);

      await scopeService.materializePolicyStatementScopes(policyId);

      expect(await getBitmapIds(securityScopeId)).to.equal(null);
    });

    it('a statement scope that a team holds keeps its bitmap', async () => {
      const { policyId, securityScopeId } = await createPolicyWithAllowStatement('approved');
      const teamId = await createTeam(connection, `Bitmap holder ${securityScopeId}`);
      await createTeamPolicy(connection, teamId, policyId);
      await scopeService.grantTeamAccessForPolicy(teamId, policyId);
      await storeBitmap(securityScopeId);

      await scopeService.materializePolicyStatementScopes(policyId);

      expect(await getBitmapIds(securityScopeId)).to.eql([1, 2, 3]);
    });

    it('an unapproved policy with an active ALLOW statement publishes neither job', async () => {
      const { policyId, securityScopeId } = await createPolicyWithAllowStatement('requested');

      const materialized = await scopeService.materializePolicyStatementScopes(policyId);

      expect(materialized).to.be.false;
      expect(await getQueuedScopeIds(JobQueues.COMPUTE_SCOPE_ANCHORS, securityScopeId)).to.eql([]);
      expect(await getQueuedScopeIds(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, securityScopeId)).to.eql([]);
    });

    it('an approved policy whose only ALLOW statement is ended publishes neither job', async () => {
      const { policyId, statementId, securityScopeId } = await createPolicyWithAllowStatement('approved');
      await connection.sql(SQL`
        UPDATE policy_statement
        SET record_end_date = now()
        WHERE policy_statement_id = ${statementId};
      `);

      const materialized = await scopeService.materializePolicyStatementScopes(policyId);

      expect(materialized).to.be.false;
      expect(await getQueuedScopeIds(JobQueues.COMPUTE_SCOPE_ANCHORS, securityScopeId)).to.eql([]);
      expect(await getQueuedScopeIds(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, securityScopeId)).to.eql([]);
    });

    /**
     * Create a team-linked scope for the URN: an active ALLOW statement on an approved policy that a
     * team is linked to through a live `team_policy` row.
     */
    async function createTeamLinkedScope(urn: string, label: string): Promise<string> {
      const policyId = await createPolicy(connection, `Bitmap refresh policy ${label}`);
      const statementId = await createPolicyStatement(connection, policyId, urn);
      const teamId = await createTeam(connection, `Bitmap refresh team ${label}`);
      await createTeamPolicy(connection, teamId, policyId);
      const result = await connection.sql(SQL`
        SELECT security_scope_id
        FROM policy_statement
        WHERE policy_statement_id = ${statementId};
      `);

      return result.rows[0].security_scope_id;
    }

    /**
     * Read the scope and submission carried by the jobs queued under `queueName` for the submission.
     */
    async function getQueuedSubmissionJobs(
      queueName: string,
      submissionId: number
    ): Promise<{ securityScopeId: string; submissionId: number }[]> {
      const result = await connection.sql(SQL`
        SELECT
          data->>'securityScopeId' AS security_scope_id,
          (data->>'submissionId')::int AS submission_id
        FROM pgboss.job
        WHERE name = ${queueName}
          AND (data->>'submissionId')::int = ${submissionId};
      `);

      return result.rows.map((row) => ({ securityScopeId: row.security_scope_id, submissionId: row.submission_id }));
    }

    // AC1 (a)
    it('the submission trigger publishes one bitmap refresh job and one anchor job, each carrying the submission, for every team-linked scope matching it', async () => {
      const submissionId = await createTestSubmission(connection);
      const submissionScopeId = await createTeamLinkedScope(`urn:${submissionId}:*:*`, `submission ${submissionId}`);
      const wildcardScopeId = await createTeamLinkedScope('urn:*:*:*', `wildcard ${submissionId}`);

      await scopeService.triggerAnchorComputationForSubmission(submissionId);

      const bitmapJobs = await getQueuedSubmissionJobs(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, submissionId);
      const anchorJobs = await getQueuedSubmissionJobs(JobQueues.COMPUTE_SCOPE_ANCHORS, submissionId);

      for (const securityScopeId of [submissionScopeId, wildcardScopeId]) {
        expect(
          anchorJobs.filter((job) => job.securityScopeId === securityScopeId),
          `${JobQueues.COMPUTE_SCOPE_ANCHORS} jobs for scope ${securityScopeId}`
        ).to.eql([{ securityScopeId, submissionId }]);
        expect(
          bitmapJobs.filter((job) => job.securityScopeId === securityScopeId),
          `${JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP} jobs for scope ${securityScopeId}`
        ).to.eql([{ securityScopeId, submissionId }]);
      }
    });

    // AC1 (b)
    it('the submission trigger publishes neither job for a submission that no team-linked scope matches', async () => {
      // Team-linked wildcard scopes already in the database match every submission. End every live
      // team link (rolled back with the test) so that nothing matches this one.
      await connection.sql(SQL`
        UPDATE team_policy
        SET record_end_date = now()
        WHERE record_end_date IS NULL;
      `);
      const submissionId = await createTestSubmission(connection);
      // A team-linked scope that names a different submission must not match.
      const otherSubmissionId = await createTestSubmission(connection);
      await createTeamLinkedScope(`urn:${otherSubmissionId}:*:*`, `submission ${otherSubmissionId}`);

      // Fixture check: no scope matches the submission.
      expect(await scopeRepo.findScopeIdsMatchingSubmission(submissionId)).to.eql([]);

      await scopeService.triggerAnchorComputationForSubmission(submissionId);

      expect(await getQueuedSubmissionJobs(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, submissionId)).to.eql([]);
      expect(await getQueuedSubmissionJobs(JobQueues.COMPUTE_SCOPE_ANCHORS, submissionId)).to.eql([]);
    });
  });
});
