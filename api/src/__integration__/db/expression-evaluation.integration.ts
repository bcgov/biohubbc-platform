// Integration tests for expression-evaluation — verifies that the emitted SQL returns the expected
// submission_feature_id sets against a real schema, including the security filter applied for an
// authenticated user.
//
// SEMANTICS UNDER TEST — anchor-first closure projection:
// The evaluator resolves a predicate's direct evidence features (security-filtered on the evidence side)
// and then tests candidate anchors of the requested feature type against that evidence:
//
//   evidence       = active features that directly carry a typed property row matching the predicate
//   same-type      = evidence.feature_type == anchor.feature_type AND evidence.id == anchor.id
//   different-type = evidence.feature_type != anchor.feature_type AND closure connects anchor and evidence
//                    in either direction
//   result         = active anchors of anchorFeatureType that satisfy one of the above and pass target security
//
// The closure (submission_feature_closure) is UPLOAD-SCOPED and precomputes parent-ancestry and
// property-reference reach. A parent edge stores (source=child, target=parent); a property edge stores
// (source=feature, target=referenced). It is built by SubmissionFeatureClosureService.computeClosureForUpload
// AFTER seeding and BEFORE running the subquery. Closure relatedness therefore REQUIRES a shared upload.
// Content edges are excluded from the closure and are no longer walked at read time.
//
// Key consequences pinned by these tests:
//   1. Reflexive same-type matches return only the evidence row itself, not siblings connected through a
//      shared parent or upload.
//   2. Ancestor / descendant / property reach REQUIRES a shared upload + computeClosureForUpload.
//   3. Content edges, including multi-hop content chains and content->closure chains, do not produce matches.
//   4. Target security is applied after projection so related secured anchors do not leak.
//
// UO#5 / API-shape acceptance rows are exercised at the route layer and are out of scope for this
// evaluator suite, which pins the emitted-SQL reachability semantics directly.
//
// Both the search wrapper (POST /api/search/feature) and the download pipeline (POST /api/download)
// consume the same emitted SQL, so a single substrate keeps semantics identical across both consumers.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: docker compose exec api npm run test:mocha -- --no-config --extension ts \
//        'src/__integration__/db/expression-evaluation.integration.ts'
// Requires: database container running with seed data.

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, getKnex, IDBConnection, initDBPool } from '../../database/db';
import { ApiExecuteSQLError } from '../../errors/api-error';
import { NormalizedExpressionTree, NormalizedExpressionTreePredicate } from '../../models/expression-tree-internal';
import { FEATURE_PROPERTY_TYPE } from '../../models/feature-property';
import {
  buildBroadFeatureTypeSubquery,
  buildExpressionTreeCountFeatureIdsSubquery,
  buildExpressionTreeFeatureIdsSubquery
} from '../../repositories/expression-evaluation';
import { applyTaxonExpressionOperator } from '../../repositories/expression-predicate-sql';
import { buildActiveSecurityCoverageQuery } from '../../repositories/sql-fragments';
import { TaxonomyRepository } from '../../repositories/taxonomy-repository';
import { BlueprintVersionService } from '../../services/blueprint-version-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { optimizeExpression } from '../../utils/expression-optimization';
import { createBlueprintFeatureTypeProperty, createTestUpload } from '../helpers/test-feature-property-helpers';
import { computeClosureAndSecurityCoverage, secureFeature } from '../helpers/test-rbac-helpers';
import {
  createTestFeature,
  createTestSubmission,
  getActiveDefaultBlueprintId
} from '../helpers/test-submission-helpers';

// Verified seed id (checked against the live DB): feature_property name = 31. The default Blueprint's
// assignments of it to sample_site and survey are resolved once the pool is up (see `before`).
const FEATURE_PROPERTY_NAME_ID = 31;
let SAMPLE_SITE_NAME_ASSIGNMENT_ID = 0;
let SURVEY_NAME_ASSIGNMENT_ID = 0;

/**
 * Build a normalized predicate clause that targets a string `name` property.
 *
 * `feature_property_id` stays 31 (the shared `name` feature_property); `blueprintFeatureTypePropertyId` selects
 * the assignment to filter on (sample_site.name or survey.name in the default Blueprint). The predicate is intentionally
 * target-feature agnostic — it only identifies EVIDENCE features that carry the matching string row; the
 * evaluator then projects anchor candidates against that evidence.
 */
function namePredicate(
  value: string,
  blueprintFeatureTypePropertyId: number = SAMPLE_SITE_NAME_ASSIGNMENT_ID
): NormalizedExpressionTreePredicate {
  return {
    type: 'predicate',
    feature_property_id: FEATURE_PROPERTY_NAME_ID,
    blueprint_feature_type_property_id: blueprintFeatureTypePropertyId,
    operator: 'Equals',
    value,
    feature_property_type_id: 1,
    feature_property_type_name: 'string',
    internal_predicate: { type: 'string', operator: 'Equals', value }
  } as unknown as NormalizedExpressionTreePredicate;
}

/**
 * Builds a normalized numeric predicate for an isolated integration-test property.
 *
 * @param {{ featurePropertyId: number; blueprintFeatureTypePropertyId: number; featurePropertyTypeId: number }} property -
 * Resolved property identifiers.
 * @param {'Equals' | 'GreaterThan' | 'LessThan'} operator - Numeric predicate operator.
 * @param {number} value - Comparison boundary.
 * @return {NormalizedExpressionTreePredicate} Normalized predicate accepted by SQL generation.
 */
function numberPredicate(
  property: { featurePropertyId: number; blueprintFeatureTypePropertyId: number; featurePropertyTypeId: number },
  operator: 'Equals' | 'GreaterThan' | 'LessThan',
  value: number
): NormalizedExpressionTreePredicate {
  return {
    type: 'predicate',
    feature_property_id: property.featurePropertyId,
    blueprint_feature_type_property_id: property.blueprintFeatureTypePropertyId,
    feature_property_type_id: property.featurePropertyTypeId,
    feature_property_type_name: FEATURE_PROPERTY_TYPE.NUMBER,
    operator,
    value,
    internal_predicate: { type: 'number', operator, value }
  };
}

describe('expression-evaluation (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;

  before(async () => {
    initDBPool(defaultPoolConfig);

    // The default Blueprint's assignments of the shared `name` property to the two fixture feature types.
    const setup = getAPIUserDBConnection();
    await setup.open();
    try {
      const rows = await setup.sql<{ feature_type_name: string; blueprint_feature_type_property_id: number }>(SQL`
        SELECT ft.name AS feature_type_name, bftp.blueprint_feature_type_property_id
        FROM blueprint b
        JOIN blueprint_feature_type bft ON bft.blueprint_id = b.blueprint_id AND bft.record_end_date IS NULL
        JOIN feature_type ft ON ft.feature_type_id = bft.feature_type_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_id = bft.blueprint_feature_type_id AND bftp.record_end_date IS NULL
        WHERE b.is_default = true
          AND b.record_end_date IS NULL
          AND bftp.feature_property_id = ${FEATURE_PROPERTY_NAME_ID}
          AND ft.name IN ('sample_site', 'survey');
      `);
      const byType = new Map(rows.rows.map((row) => [row.feature_type_name, row.blueprint_feature_type_property_id]));
      SAMPLE_SITE_NAME_ASSIGNMENT_ID = byType.get('sample_site') ?? 0;
      SURVEY_NAME_ASSIGNMENT_ID = byType.get('survey') ?? 0;
      expect(SAMPLE_SITE_NAME_ASSIGNMENT_ID, 'default Blueprint assigns name to sample_site').to.be.greaterThan(0);
      expect(SURVEY_NAME_ASSIGNMENT_ID, 'default Blueprint assigns name to survey').to.be.greaterThan(0);
    } finally {
      await setup.rollback();
      setup.release();
    }
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
  });

  // --- local fixture helpers -----------------------------------------------

  /**
   * Insert one submission_feature bound to a SPECIFIC upload, resolving feature_type_id by NAME so the
   * anchor filter can isolate a target type.
   *
   * The closure recompute is upload-scoped and only walks edges whose BOTH endpoints are active features
   * of the same upload, so a parent and its children must share one submission_upload_id. createTestFeature
   * mints its OWN upload per call and cannot place a parent + child under one upload, so the closure-driven
   * fixtures insert features directly here. `recordEndDate` marks a feature inactive (excluded from the
   * active universe and dropped from the closure.
   *
   * @returns The new submission_feature_id.
   */
  async function insertFeatureRow(params: {
    submissionId: number;
    submissionUploadId: string;
    featureTypeName: string;
    parentFeatureId?: number;
    recordEndDate?: boolean;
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
        now(),
        ${params.recordEndDate ? 'now()' : null}
      )
      RETURNING submission_feature_id;
    `);

    return result.rows[0].submission_feature_id;
  }

  /**
   * Rebuild the closure for every upload holding an active feature of the submission.
   *
   * The security filter classifies a feature via `isEffectivelySecured`, which fails closed when the
   * feature has no closure rows. `createTestFeature` mints a fresh upload per call and builds no closure,
   * so its features need their self-loops rebuilt before the authenticated security filter reads them as
   * active + unsecured rather than hidden-by-default.
   */
  async function rebuildClosureForSubmission(submissionId: number): Promise<void> {
    const uploads = await connection.sql(SQL`
      SELECT DISTINCT submission_upload_id
      FROM submission_feature
      WHERE submission_id = ${submissionId}
        AND record_end_date IS NULL;
    `);
    for (const row of uploads.rows) {
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(row.submission_upload_id);
    }
  }

  /**
   * Index a string `name` value on a feature so a predicate can find it as evidence.
   *
   * The evaluator reads from submission_feature_property_string through each row's assignment. The assignment
   * defaults to sample_site.name in the default Blueprint; pass the survey.name assignment for survey features.
   * It MUST match the one in the matching `namePredicate(...)`.
   */
  async function indexNameProperty(
    submissionFeatureId: number,
    value: string,
    blueprintFeatureTypePropertyId: number = SAMPLE_SITE_NAME_ASSIGNMENT_ID
  ): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_string
        (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${submissionFeatureId}, ${blueprintFeatureTypePropertyId}, ${value});
    `);
  }

  /**
   * Creates an isolated multi-valued number property assignment for one feature type.
   *
   * A unique property prevents pre-existing seed rows from influencing exact result-set assertions. It is assigned in
   * the active default Blueprint, which is the Blueprint the fixtures' uploads are pinned to.
   *
   * @param {string} featureTypeName - Feature type that will carry the number property.
   * @return {Promise<{ featurePropertyId: number; blueprintFeatureTypePropertyId: number; featurePropertyTypeId: number }>}
   * Identifiers required to build normalized predicates and insert typed values.
   */
  async function createNumberProperty(featureTypeName: string): Promise<{
    featurePropertyId: number;
    blueprintFeatureTypePropertyId: number;
    featurePropertyTypeId: number;
  }> {
    const propertyName = `test_range_${randomUUID().replaceAll('-', '')}`;
    const result = await connection.sql(SQL`
      WITH inserted_property AS (
        INSERT INTO feature_property (
          feature_property_type_id,
          name,
          display_name,
          record_effective_date,
          create_user
        )
        SELECT
          fpt.feature_property_type_id,
          ${propertyName},
          ${propertyName},
          now(),
          ${connection.systemUserId()}
        FROM feature_property_type fpt
        WHERE fpt.name = 'number'
        RETURNING feature_property_id, feature_property_type_id
      )
      INSERT INTO blueprint_feature_type_property (
        blueprint_feature_type_id,
        feature_property_id,
        required_value,
        allow_multiple,
        create_user
      )
      SELECT
        bft.blueprint_feature_type_id,
        inserted_property.feature_property_id,
        false,
        true,
        ${connection.systemUserId()}
      FROM inserted_property
      JOIN blueprint_feature_type bft ON bft.record_end_date IS NULL
      JOIN blueprint b ON b.blueprint_id = bft.blueprint_id AND b.is_default = true AND b.record_end_date IS NULL
      JOIN feature_type ft ON ft.feature_type_id = bft.feature_type_id AND ft.name = ${featureTypeName}
      RETURNING
        feature_property_id,
        blueprint_feature_type_property_id AS assignment_id,
        (SELECT feature_property_type_id FROM inserted_property) AS property_type_id;
    `);

    return {
      featurePropertyId: result.rows[0].feature_property_id,
      blueprintFeatureTypePropertyId: result.rows[0].assignment_id,
      featurePropertyTypeId: result.rows[0].property_type_id
    };
  }

  /**
   * Inserts one value for a typed number property on a feature.
   *
   * @param {number} submissionFeatureId - Feature receiving the value.
   * @param {number} blueprintFeatureTypePropertyId - Concrete number-property assignment.
   * @param {number} value - Numeric value to store.
   * @return {Promise<void>} Resolves after the typed property row is inserted.
   */
  async function indexNumberProperty(
    submissionFeatureId: number,
    blueprintFeatureTypePropertyId: number,
    value: number
  ): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_number (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${submissionFeatureId}, ${blueprintFeatureTypePropertyId}, ${value});
    `);
  }

  /**
   * Insert a single content edge (submission_feature_feature) source -> target.
   *
   * Content edges are NOT part of the closure and are no longer walked by expression evaluation. The
   * helper drives negative assertions that content-only relatedness does not produce matches. The table has a unique index on
   * (LEAST(source, target), GREATEST(source, target)), so only ONE direction per unordered pair may be
   * inserted.
   */
  async function insertContentEdge(sourceFeatureId: number, targetFeatureId: number): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO submission_feature_feature (source_feature_id, target_feature_id)
      VALUES (${sourceFeatureId}, ${targetFeatureId});
    `);
  }

  /**
   * Insert a property edge (submission_feature_property_feature) source -> referenced, under the supplied
   * assignment (mint one via createBlueprintFeatureTypeProperty on the source type). In the closure
   * this stores (source=feature, target=referenced): closureForward(feature) reaches the referenced
   * feature; closureReverse(referenced) reaches the referencing feature.
   */
  async function insertPropertyEdge(
    sourceFeatureId: number,
    referencedFeatureId: number,
    blueprintFeatureTypePropertyId: number
  ): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_feature (
        submission_feature_id,
        blueprint_feature_type_property_id,
        referenced_submission_feature_id
      )
      VALUES (${sourceFeatureId}, ${blueprintFeatureTypePropertyId}, ${referencedFeatureId});
    `);
  }

  /**
   * Grant the current API user read access to a SECURED feature and its closure descendants by standing up
   * the chain the security filter reads: a security_scope whose feature bitmap holds the feature and its
   * descendants -> team_security_scope -> team -> team_member (for connection.systemUserId()). Without this
   * chain a plain DATABASE-type API user is NOT effectively privileged over an arbitrary secured feature.
   *
   * @param {number} rootSubmissionFeatureId The secured feature to grant, together with its descendants.
   * @return {*}  {Promise<void>}
   */
  async function grantPrivilegedAccess(rootSubmissionFeatureId: number): Promise<void> {
    const systemUserId = connection.systemUserId();

    const scope = await connection.sql(SQL`
      INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id)
      VALUES (${`test-scope-${rootSubmissionFeatureId}`}, '*', '*', '*')
      RETURNING security_scope_id;
    `);
    const securityScopeId = scope.rows[0].security_scope_id;

    // The granted feature and its closure descendants. Written by SQL because the scope has no policy
    // statement, so its URN does not resolve and the service cannot build it.
    await connection.sql(SQL`
      UPDATE security_scope
      SET feature_ids = (
        SELECT rb_build_agg(c.source_submission_feature_id)
        FROM submission_feature_closure c
        WHERE c.target_submission_feature_id = ${rootSubmissionFeatureId}
          AND c.is_ancestor = true
      )
      WHERE security_scope_id = ${securityScopeId};
    `);

    const team = await connection.sql(SQL`
      INSERT INTO team (name, description, create_user)
      VALUES (${`Privileged Test Team ${rootSubmissionFeatureId}`}, 'integration', ${systemUserId})
      RETURNING team_id;
    `);
    const teamId = team.rows[0].team_id;

    await connection.sql(SQL`
      INSERT INTO team_security_scope (team_id, security_scope_id)
      VALUES (${teamId}, ${securityScopeId});
    `);

    await connection.sql(SQL`
      INSERT INTO team_member (system_user_id, team_id, create_user)
      VALUES (${systemUserId}, ${teamId}, ${systemUserId});
    `);
  }

  /**
   * Run an emitted Knex subquery and return the resulting SET of submission_feature_id values. Set
   * equality is what every reachability test asserts on; ordering is irrelevant. NOTE: a Set hides
   * duplicates — use runCount where duplicate suppression matters.
   */
  async function runSubquery(subquery: any): Promise<Set<number>> {
    const { sql, bindings } = subquery.toSQL().toNative();
    const result = await connection.query<{ submission_feature_id: number }>(sql, bindings as any[]);
    return new Set(result.rows.map((r) => r.submission_feature_id));
  }

  /**
   * Count the rows the emitted subquery returns by wrapping it as a derived table. Needed where a Set
   * would collapse duplicates.
   */
  async function runCount(subquery: any): Promise<number> {
    const { sql, bindings } = subquery.toSQL().toNative();
    const result = await connection.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM (${sql}) t`,
      bindings as any[]
    );
    return result.rows[0].count;
  }

  /**
   * Seed a `survey -> animal -> capture` parent chain under ONE upload, index `name` on the survey, and
   * rebuild the closure. The common fixture for closure descendant/ancestor reach tests anchored on the
   * survey name.
   */
  async function seedSurveyAnimalCaptureChain(
    name: string
  ): Promise<{ submissionId: number; uploadId: string; d: number; a: number; c: number }> {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const d = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
    const a = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'animal',
      parentFeatureId: d
    });
    const c = await insertFeatureRow({
      submissionId,
      submissionUploadId: uploadId,
      featureTypeName: 'capture',
      parentFeatureId: a
    });
    await indexNameProperty(d, name, SURVEY_NAME_ASSIGNMENT_ID);
    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
    return { submissionId, uploadId, d, a, c };
  }

  /** Mint a real Blueprint assignment usable as a property-edge label, from source type to target type. */
  async function mintPropertyEdgeLabel(sourceFeatureType: string, targetFeatureType: string): Promise<number> {
    const { blueprintFeatureTypePropertyId } = await createBlueprintFeatureTypeProperty(
      connection,
      sourceFeatureType,
      targetFeatureType
    );
    return blueprintFeatureTypePropertyId;
  }

  type TaxonOperator = Parameters<typeof applyTaxonExpressionOperator>[2];

  /**
   * Seed an A -> B -> C lineage (C is a child of B, B is a child of A) with `parent_itis_tsn` set from
   * the lineage and `parent_taxon_id` resolved — the exact relational shape the search operators walk.
   */
  async function seedLineage(): Promise<{ a: number; b: number; c: number }> {
    const repo = new TaxonomyRepository(connection);
    const aTsn = 900001;
    const bTsn = 900002;
    const cTsn = 900003;

    const [a, b, c] = await repo.insertTaxonRecords([
      {
        itis_tsn: aTsn,
        itis_scientific_name: 'Ancestora testus',
        rank: 'Kingdom',
        common_name: 'A',
        itis_data: {},
        itis_update_date: '2024-01-01'
      },
      {
        itis_tsn: bTsn,
        itis_scientific_name: 'Betwena testus',
        rank: 'Genus',
        common_name: 'B',
        itis_data: {},
        itis_update_date: '2024-01-01'
      },
      {
        itis_tsn: cTsn,
        itis_scientific_name: 'Childa testus',
        rank: 'Species',
        common_name: 'C',
        itis_data: {},
        itis_update_date: '2024-01-01'
      }
    ]);

    await repo.updateTaxonParentLinks([
      { itis_tsn: bTsn, parent_itis_tsn: aTsn },
      { itis_tsn: cTsn, parent_itis_tsn: bTsn }
    ]);

    return { a: a.taxon_id, b: b.taxon_id, c: c.taxon_id };
  }

  /** Apply a taxon operator against the full `taxon` table and return the matching taxon_id set. */
  async function runTaxonOperator(operator: TaxonOperator, targetTaxonId: number): Promise<Set<number>> {
    const knex = getKnex();
    const query = knex.queryBuilder().select('t.taxon_id').from('taxon as t');
    applyTaxonExpressionOperator(query, 't.taxon_id', operator, targetTaxonId, knex);
    const { sql, bindings } = query.toSQL().toNative();
    const result = await connection.query<{ taxon_id: number }>(sql, bindings as any[]);
    return new Set(result.rows.map((r) => r.taxon_id));
  }

  // === broad feature-type projection (closure self-loop required) ===================

  describe('buildBroadFeatureTypeSubquery', () => {
    it('returns every active submission_feature of the given type for an authenticated user', async () => {
      const submissionId = await createTestSubmission(connection);
      const a = await createTestFeature(connection, submissionId, 'sample_site', { name: 'A' });
      const b = await createTestFeature(connection, submissionId, 'sample_site', { name: 'B' });
      // Decoy of a different feature type — must not appear.
      const decoy = await createTestFeature(connection, submissionId, 'capture', { comment: 'cap' });

      // Build the closure self-loops so the authenticated security filter reads these active features as
      // unsecured, not hidden-by-default (isEffectivelySecured fails closed on missing closure rows).
      await rebuildClosureForSubmission(submissionId);

      const subquery = buildBroadFeatureTypeSubquery('sample_site', connection.systemUserId());
      const ids = await runSubquery(subquery);

      expect(ids.has(a)).to.equal(true);
      expect(ids.has(b)).to.equal(true);
      expect(ids.has(decoy)).to.equal(false);
    });

    it('fails, and returns nothing, when it is told the enclosing statement declares active coverage and none does', async () => {
      // The search page declares active_security_coverage once and has this subquery read it ('enclosing'). The
      // filter still reads the CTE, so a caller that passes 'enclosing' without declaring it gets an error, never
      // an unfiltered result.
      const submissionId = await createTestSubmission(connection);
      const feature = await createTestFeature(connection, submissionId, 'sample_site', { name: 'A' });
      await rebuildClosureForSubmission(submissionId);
      const userId = connection.systemUserId();

      // Declared by the enclosing statement: the same ids as when the subquery declares it itself.
      const knex = getKnex();
      const enclosed = knex
        .queryBuilder()
        .withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex))
        .select('ids.submission_feature_id')
        .from(buildBroadFeatureTypeSubquery('sample_site', userId, undefined, 'enclosing').as('ids'));
      const enclosedIds = new Set((await connection.knex(enclosed)).rows.map((row) => row.submission_feature_id));
      expect(enclosedIds.has(feature)).to.equal(true);
      expect(enclosedIds).to.deep.equal(await runSubquery(buildBroadFeatureTypeSubquery('sample_site', userId)));

      // Declared by no one: the statement is refused.
      let thrown: unknown;
      try {
        await runSubquery(buildBroadFeatureTypeSubquery('sample_site', userId, undefined, 'enclosing'));
      } catch (error) {
        thrown = error;
      }
      // The connection wraps the PostgreSQL error: relation "active_security_coverage" does not exist.
      expect(thrown).to.be.instanceOf(ApiExecuteSQLError);
      expect(JSON.stringify(thrown instanceof ApiExecuteSQLError ? thrown.errors : null)).to.include(
        'active_security_coverage'
      );
    });

    it('partial-access export: strips a secured feature the caller cannot read (no error)', async () => {
      // Edge Case #8 from spec.md — a download with N feature types where the policy creator
      // can read some but not others. Per-statement evaluation returns the readable rows for
      // the accessible type and an empty set for the inaccessible type. The pipeline still
      // completes (one Parquet per statement, some empty) — "5 in, 5 files, 1 empty" is a
      // valid, deliberate outcome, not a failure.
      // The broad subquery's security filter resolves "is this feature secured" via the closure
      // (isEffectivelySecured), so the secured `restricted` feature only reads as secured
      // once its closure self-loop exists. Seed it under a shared upload and rebuild the closure
      // BEFORE the subquery; otherwise an empty closure reads it as unsecured and it is NOT stripped.
      const submissionAccessible = await createTestSubmission(connection);
      const uploadAccessible = await createTestUpload(connection, submissionAccessible);
      const accessible = await insertFeatureRow({
        submissionId: submissionAccessible,
        submissionUploadId: uploadAccessible,
        featureTypeName: 'sample_site'
      });

      const submissionRestricted = await createTestSubmission(connection);
      const uploadRestricted = await createTestUpload(connection, submissionRestricted);
      const restricted = await insertFeatureRow({
        submissionId: submissionRestricted,
        submissionUploadId: uploadRestricted,
        featureTypeName: 'capture'
      });

      // Apply a security rule. With systemUserId=null (anonymous), the security filter
      // strips any secured feature — the same mechanism that strips features from a
      // statement whose policy creator lacks the matching team grant.
      await secureFeature(connection, restricted);

      await computeClosureAndSecurityCoverage(connection, uploadAccessible);
      await computeClosureAndSecurityCoverage(connection, uploadRestricted);

      // Per-statement subquery for the type the user CAN see → returns the row.
      const accessibleIds = await runSubquery(buildBroadFeatureTypeSubquery('sample_site', null));
      expect(accessibleIds.has(accessible)).to.equal(true);

      // Per-statement subquery for the type the user CAN'T see → the caller's inaccessible
      // secured feature is stripped, and crucially the subquery does not throw. At pipeline
      // level this is what produces an empty (or reduced) Parquet file rather than a failed
      // download. Other UNSECURED features of this type may exist in seed data and legitimately
      // appear, so the guarantee under test is that the secured, inaccessible feature is absent.
      const restrictedIds = await runSubquery(buildBroadFeatureTypeSubquery('capture', null));
      expect(restrictedIds.has(restricted)).to.equal(false);
    });
  });

  // === self-match: same-type evidence must be the anchor row itself ================================

  describe('buildExpressionTreeFeatureIdsSubquery — same-type self-match', () => {
    it('AND tree returns only features matching every predicate', async () => {
      // Self-match: anchor type == evidence type, so the result is the evidence itself once the closure
      // self-loop marks it as search-eligible. Isolated submissions keep the target and decoy from sharing any reach.
      const submissionTarget = await createTestSubmission(connection);
      const target = await createTestFeature(connection, submissionTarget, 'sample_site', { name: 'AND-target' });
      await indexNameProperty(target, 'AND-target');

      const submissionOther = await createTestSubmission(connection);
      const other = await createTestFeature(connection, submissionOther, 'sample_site', { name: 'AND-other' });
      await indexNameProperty(other, 'AND-other');

      // Self-loops so the authenticated security filter reads these as active + unsecured (fail-closed).
      await rebuildClosureForSubmission(submissionTarget);
      await rebuildClosureForSubmission(submissionOther);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('AND-target')]
      };

      const subquery = buildExpressionTreeFeatureIdsSubquery(
        'sample_site',
        optimizeExpression(tree),
        connection.systemUserId()
      );
      const ids = await runSubquery(subquery);

      expect(ids.has(target)).to.equal(true);
      expect(ids.has(other)).to.equal(false);
    });

    it('OR tree returns the union of predicate matches', async () => {
      // Self-match OR: the UNION combinator over two predicate branches; each candidate is its own
      // evidence. Each in its own submission to keep reach narrow.
      const submissionA = await createTestSubmission(connection);
      const a = await createTestFeature(connection, submissionA, 'sample_site', { name: 'OR-A' });
      await indexNameProperty(a, 'OR-A');

      const submissionB = await createTestSubmission(connection);
      const b = await createTestFeature(connection, submissionB, 'sample_site', { name: 'OR-B' });
      await indexNameProperty(b, 'OR-B');

      const submissionDecoy = await createTestSubmission(connection);
      const decoy = await createTestFeature(connection, submissionDecoy, 'sample_site', { name: 'OR-decoy' });
      await indexNameProperty(decoy, 'OR-decoy');

      // Self-loops so the authenticated security filter reads these as active + unsecured (fail-closed).
      await rebuildClosureForSubmission(submissionA);
      await rebuildClosureForSubmission(submissionB);
      await rebuildClosureForSubmission(submissionDecoy);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'OR',
        clauses: [namePredicate('OR-A'), namePredicate('OR-B')]
      };

      const subquery = buildExpressionTreeFeatureIdsSubquery(
        'sample_site',
        optimizeExpression(tree),
        connection.systemUserId()
      );
      const ids = await runSubquery(subquery);

      expect(ids.has(a)).to.equal(true);
      expect(ids.has(b)).to.equal(true);
      expect(ids.has(decoy)).to.equal(false);
    });

    it('security filter excludes features the user cannot read', async () => {
      // Evidence-side security: a secured candidate is dropped before projection, so it never reaches
      // the result even as its own self-match. The drop is driven by the closure-based security filter
      // (isEffectivelySecured), so each feature is seeded under its OWN upload and its closure
      // self-loop is rebuilt BEFORE the subquery — without the self-loop the secured feature reads as
      // unsecured and would NOT be stripped. Separate uploads keep the OR-tree reach narrow (each
      // feature only self-matches; no shared upload means no incidental closure relatedness between them).
      const submissionOpen = await createTestSubmission(connection);
      const uploadOpen = await createTestUpload(connection, submissionOpen);
      const open = await insertFeatureRow({
        submissionId: submissionOpen,
        submissionUploadId: uploadOpen,
        featureTypeName: 'sample_site'
      });
      await indexNameProperty(open, 'Open-secfilter');

      const submissionSecured = await createTestSubmission(connection);
      const uploadSecured = await createTestUpload(connection, submissionSecured);
      const secured = await insertFeatureRow({
        submissionId: submissionSecured,
        submissionUploadId: uploadSecured,
        featureTypeName: 'sample_site'
      });
      await indexNameProperty(secured, 'Secured-secfilter');

      await secureFeature(connection, secured);

      await computeClosureAndSecurityCoverage(connection, uploadOpen);
      await computeClosureAndSecurityCoverage(connection, uploadSecured);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'OR',
        clauses: [namePredicate('Open-secfilter'), namePredicate('Secured-secfilter')]
      };
      const subquery = buildExpressionTreeFeatureIdsSubquery('sample_site', tree, null);
      const ids = await runSubquery(subquery);

      expect(ids.has(open)).to.equal(true);
      expect(ids.has(secured)).to.equal(false);
    });

    it('same-type evidence does not pull in sibling anchors through a shared parent', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const survey = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const matchingObservation = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: survey
      });
      const siblingObservation = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: survey
      });

      await indexNameProperty(matchingObservation, 'high-elevation-observation', SAMPLE_SITE_NAME_ASSIGNMENT_ID);
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('high-elevation-observation', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('sample_site', tree, connection.systemUserId())
      );

      expect(ids.has(matchingObservation)).to.equal(true);
      expect(ids.has(siblingObservation)).to.equal(false);
    });
  });

  // === closure reachability without recursive content walking =============================

  describe('buildExpressionTreeFeatureIdsSubquery — anchor-first closure reachability', () => {
    /**
     * Descendant reach (load-bearing reverse closure probe). D(survey) <- A(animal) <- C(capture) under one
     * upload; evidence = D (survey.name). closureReverse(D) = D's descendants = {A, C}.
     * Anchor=capture isolates C. A FORWARD-ONLY probe would return EMPTY here — descendant reach exists only
     * because the closure is probed in BOTH directions.
     */
    it('1: descendant reach — anchor below evidence is recovered via closureReverse', async () => {
      const { c } = await seedSurveyAnimalCaptureChain('Caribou Study');

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('Caribou Study', SURVEY_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(buildExpressionTreeFeatureIdsSubquery('capture', tree, connection.systemUserId()));

      expect(ids.has(c)).to.equal(true);
    });

    /**
     * Ancestor reach (forward closure probe). D(survey) <- S(sample_site) under one upload; evidence = S.
     * closureForward(S) = S's ancestors = {D}. Anchor=survey isolates D.
     */
    it('2: ancestor reach — anchor above evidence is recovered via closureForward', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const d = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const s = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: d
      });
      await indexNameProperty(s, 'leaf', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('leaf', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(buildExpressionTreeFeatureIdsSubquery('survey', tree, connection.systemUserId()));

      expect(ids.has(d)).to.equal(true);
    });

    /**
     * Property-reference reach in BOTH directions. F(sample_site) -> G(survey) via a property edge, NO parent
     * link. Forward: evidence=F, closureForward(F)->G, anchor=survey returns G (the referenced feature).
     * Reverse: evidence=G, closureReverse(G)->F, anchor=sample_site returns F (the referencing feature).
     */
    it('3: property-reference reach — referenced (forward) and referencing (reverse) both recovered', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const f = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'sample_site' });
      const g = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const label = await mintPropertyEdgeLabel('sample_site', 'survey');
      await insertPropertyEdge(f, g, label);
      await indexNameProperty(f, 'ref', SAMPLE_SITE_NAME_ASSIGNMENT_ID);
      // Each evidence value must use the assignment owned by its feature type.
      await indexNameProperty(g, 'ref-reverse', SURVEY_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      // (a) forward: filter F (referencing) -> anchor survey returns G (referenced).
      const forwardTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('ref', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const forwardIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('survey', forwardTree, connection.systemUserId())
      );
      expect(forwardIds.has(g)).to.equal(true);

      // (b) reverse: filter G (referenced) -> anchor sample_site returns F (referencing).
      const reverseTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('ref-reverse', SURVEY_NAME_ASSIGNMENT_ID)]
      };
      const reverseIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('sample_site', reverseTree, connection.systemUserId())
      );
      expect(reverseIds.has(f)).to.equal(true);
    });

    /**
     * Defense-in-depth: the security filter is re-applied to PROJECTED targets, not just evidence. evidence
     * (sample_site, unsecured) and securedTarget (animal, parent=evidence) share one upload, so the closure
     * connects them (parent edge securedTarget->evidence => closureReverse(evidence) reaches it). With
     * systemUserId=null the secured target must NOT leak; with a privileged user (scope-granted) it appears.
     */
    it('4: secured projected target is filtered for anonymous and visible to a granted user', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const evidence = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site'
      });
      const securedTarget = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'animal',
        parentFeatureId: evidence
      });
      await indexNameProperty(evidence, 'evidence-row', SAMPLE_SITE_NAME_ASSIGNMENT_ID);
      await secureFeature(connection, securedTarget);

      await computeClosureAndSecurityCoverage(connection, uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('evidence-row', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };

      // Anonymous: evidence (unsecured) is kept; the secured descendant must not leak.
      const anonymousIds = await runSubquery(buildExpressionTreeFeatureIdsSubquery('animal', tree, null));
      expect(anonymousIds.has(securedTarget)).to.equal(false);

      // Granted: stand up the scope-grant chain on the secured target, then the privileged user sees it.
      await grantPrivilegedAccess(securedTarget);
      const grantedIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('animal', tree, connection.systemUserId())
      );
      expect(grantedIds.has(securedTarget)).to.equal(true);
    });

    it('4b: a grant on one secured feature does not expose another secured feature the expression matches', async () => {
      // Each feature sits in its own submission and upload so neither is an ancestor of the other: the
      // grant anchored on the first feature must not reach the second through the closure.
      const grantedSubmissionId = await createTestSubmission(connection);
      const grantedUploadId = await createTestUpload(connection, grantedSubmissionId);
      const grantedFeature = await insertFeatureRow({
        submissionId: grantedSubmissionId,
        submissionUploadId: grantedUploadId,
        featureTypeName: 'sample_site'
      });
      await indexNameProperty(grantedFeature, 'Granted-isolation');
      await secureFeature(connection, grantedFeature);

      const ungrantedSubmissionId = await createTestSubmission(connection);
      const ungrantedUploadId = await createTestUpload(connection, ungrantedSubmissionId);
      const ungrantedFeature = await insertFeatureRow({
        submissionId: ungrantedSubmissionId,
        submissionUploadId: ungrantedUploadId,
        featureTypeName: 'sample_site'
      });
      await indexNameProperty(ungrantedFeature, 'Ungranted-isolation');
      await secureFeature(connection, ungrantedFeature);

      await computeClosureAndSecurityCoverage(connection, grantedUploadId);
      await computeClosureAndSecurityCoverage(connection, ungrantedUploadId);

      await grantPrivilegedAccess(grantedFeature);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'OR',
        clauses: [namePredicate('Granted-isolation'), namePredicate('Ungranted-isolation')]
      };
      const ids = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('sample_site', tree, connection.systemUserId())
      );

      expect(ids.has(grantedFeature)).to.equal(true);
      expect(ids.has(ungrantedFeature)).to.equal(false);
    });

    /**
     * Reflexive reach. A single feature E(sample_site) returns itself because the closure self-loop makes
     * same-type evidence search-eligible and the anchor row is the evidence row.
     */
    it('5: reflexive — evidence returns itself through its closure self-loop', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const e = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'sample_site' });
      await indexNameProperty(e, 'self', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('self', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('sample_site', tree, connection.systemUserId())
      );

      expect(ids.has(e)).to.equal(true);
    });

    /**
     * Duplicate suppression. F is reachable from evidence E both as a referenced feature (closureForward, via a
     * property edge E->F) AND as a descendant (closureReverse, via parent F->E). F must appear EXACTLY ONCE
     * so a downstream count(*) wrap does not double-count.
     */
    it('6: UNION dedup — a multi-path target appears exactly once', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const e = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'sample_site' });
      // F is BOTH a descendant of E (parent edge F->E) and a referenced feature of E (property edge E->F).
      const f = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'animal',
        parentFeatureId: e
      });
      const label = await mintPropertyEdgeLabel('sample_site', 'animal');
      await insertPropertyEdge(e, f, label);
      await indexNameProperty(e, 'dedup', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('dedup', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const subquery = buildExpressionTreeFeatureIdsSubquery('animal', tree, connection.systemUserId());

      expect(await runCount(subquery)).to.equal(1);
      expect((await runSubquery(subquery)).has(f)).to.equal(true);
    });

    /**
     * Content-only reach is intentionally absent. F(sample_site) -content-> G(telemetry); G2(telemetry)
     * has NO edge. The closure adds only self loops, so neither telemetry row is connected through closure.
     */
    it('7: content-only — content neighbour is not reached', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const f = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'sample_site' });
      const g = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'telemetry' });
      const g2 = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'telemetry' });
      await insertContentEdge(f, g);
      await indexNameProperty(f, 'c', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('c', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('telemetry', tree, connection.systemUserId())
      );

      expect(ids.has(g)).to.equal(false);
      expect(ids.has(g2)).to.equal(false);
    });

    /**
     * Survey membership fan-out has been removed. D(survey) with a real descendant Y(animal, parent=D) and an
     * UNCONNECTED same-submission X(animal, no parent). Evidence=D reaches Y via closureReverse (Y is D's
     * descendant) but no longer reaches X — the synthetic survey->every-feature-in-submission membership edge is
     * gone, so an unconnected same-submission feature is unreachable from survey evidence.
     */
    it('8: survey evidence reaches descendants via closure but not unconnected same-submission features', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const d = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'survey' });
      const y = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'animal',
        parentFeatureId: d
      });
      const x = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'animal' });
      await indexNameProperty(d, 'ds', SURVEY_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('ds', SURVEY_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(buildExpressionTreeFeatureIdsSubquery('animal', tree, connection.systemUserId()));

      expect(ids.has(y)).to.equal(true);
      expect(ids.has(x)).to.equal(false);
    });

    /**
     * Empty-closure behaviour, two halves, evaluated on the authenticated path.
     * (a) uploadA gets NO closure: A(sample_site) <- E(sample_site), evidence=E, anchor=sample_site -> A
     *     ABSENT. With no self-loop, E is not closure-eligible evidence; with no ancestry rows, A is
     *     also unreachable from E.
     * (b) submission B's closure is rebuilt to self-loops only (no e2→m ancestor edge). M is reachable
     *     from E2 only through the content edge, and expression evaluation no longer walks content
     *     reachability (SIMSBIOHUB-1085), so M stays ABSENT: E2(sample_site) ─content→ M(animal),
     *     evidence=E2, anchor=animal → M ABSENT. Distinct SUBMISSIONS keep the halves clean: the closure
     *     recompute is submission-scoped, so rebuilding B's closure must not create rows for A's features.
     */
    it('9: empty closure — closure ancestor reach absent, content reach absent', async () => {
      // (a) closure eligibility and ancestor reach both need the closure — do NOT rebuild it.
      const submissionA = await createTestSubmission(connection);
      const uploadA = await createTestUpload(connection, submissionA);
      const ancestorSite = await insertFeatureRow({
        submissionId: submissionA,
        submissionUploadId: uploadA,
        featureTypeName: 'sample_site'
      });
      const e = await insertFeatureRow({
        submissionId: submissionA,
        submissionUploadId: uploadA,
        featureTypeName: 'sample_site',
        parentFeatureId: ancestorSite
      });
      await indexNameProperty(e, 'no-closure-ancestor', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      const ancestorTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('no-closure-ancestor', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ancestorIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('sample_site', ancestorTree, connection.systemUserId())
      );
      expect(ancestorIds.has(ancestorSite)).to.equal(false);

      // (b) m is reachable from e2 ONLY via the content edge, and expression evaluation no longer walks
      // content reachability (SIMSBIOHUB-1085), so m must NOT appear. Rebuild submission B's closure to give
      // e2 and m their self-loops (the security filter fails closed on features with no closure rows). m is
      // NOT e2's child, so no e2→m ancestor edge is created — nothing reaches m.
      const submissionB = await createTestSubmission(connection);
      const uploadB = await createTestUpload(connection, submissionB);
      const e2 = await insertFeatureRow({
        submissionId: submissionB,
        submissionUploadId: uploadB,
        featureTypeName: 'sample_site'
      });
      const m = await insertFeatureRow({
        submissionId: submissionB,
        submissionUploadId: uploadB,
        featureTypeName: 'animal'
      });
      await insertContentEdge(e2, m);
      await indexNameProperty(e2, 'no-closure-content', SAMPLE_SITE_NAME_ASSIGNMENT_ID);
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadB);

      const contentTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('no-closure-content', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const contentIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('animal', contentTree, connection.systemUserId())
      );
      expect(contentIds.has(m)).to.equal(false);
    });

    /**
     * AND/OR compose over closure-related features. Two surveys in separate submissions each have a child
     * sample_site: D1 <- S1, D2 <- S2. An OR of [D1.name, D2.name] anchored at sample_site UNIONs the two
     * descendant reaches (S1 and S2). An AND INTERSECTs them — no sample_site is a descendant of both surveys,
     * so the intersection is empty. The raw combinator is already pinned by the self-match AND/OR tests; this
     * guards that it composes correctly when leaves resolve THROUGH closure relatedness.
     */
    it('10: AND/OR compose over closure-related features (union widens, intersect narrows)', async () => {
      const submissionOne = await createTestSubmission(connection);
      const uploadOne = await createTestUpload(connection, submissionOne);
      const d1 = await insertFeatureRow({
        submissionId: submissionOne,
        submissionUploadId: uploadOne,
        featureTypeName: 'survey'
      });
      const s1 = await insertFeatureRow({
        submissionId: submissionOne,
        submissionUploadId: uploadOne,
        featureTypeName: 'sample_site',
        parentFeatureId: d1
      });
      await indexNameProperty(d1, 'compose-d1', SURVEY_NAME_ASSIGNMENT_ID);

      const submissionTwo = await createTestSubmission(connection);
      const uploadTwo = await createTestUpload(connection, submissionTwo);
      const d2 = await insertFeatureRow({
        submissionId: submissionTwo,
        submissionUploadId: uploadTwo,
        featureTypeName: 'survey'
      });
      const s2 = await insertFeatureRow({
        submissionId: submissionTwo,
        submissionUploadId: uploadTwo,
        featureTypeName: 'sample_site',
        parentFeatureId: d2
      });
      await indexNameProperty(d2, 'compose-d2', SURVEY_NAME_ASSIGNMENT_ID);

      const closure = new SubmissionFeatureClosureService(connection);
      await closure.computeClosureForUpload(uploadOne);
      await closure.computeClosureForUpload(uploadTwo);

      const orTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'OR',
        clauses: [
          namePredicate('compose-d1', SURVEY_NAME_ASSIGNMENT_ID),
          namePredicate('compose-d2', SURVEY_NAME_ASSIGNMENT_ID)
        ]
      };
      const orIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('sample_site', optimizeExpression(orTree), connection.systemUserId())
      );
      expect(orIds.has(s1)).to.equal(true);
      expect(orIds.has(s2)).to.equal(true);

      const andTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          namePredicate('compose-d1', SURVEY_NAME_ASSIGNMENT_ID),
          namePredicate('compose-d2', SURVEY_NAME_ASSIGNMENT_ID)
        ]
      };
      const andIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('sample_site', optimizeExpression(andTree), connection.systemUserId())
      );
      // No sample_site descends from BOTH surveys, so the intersection of the two reaches is empty.
      expect(andIds.has(s1)).to.equal(false);
      expect(andIds.has(s2)).to.equal(false);
    });

    it('10b: coalesced AND equalities can be satisfied by separate related evidence features', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const survey = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const firstSite = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: survey
      });
      const secondSite = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: survey
      });
      await indexNameProperty(firstSite, 'joint-value-a');
      await indexNameProperty(secondSite, 'joint-value-b');
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree = optimizeExpression({
        type: 'expression',
        operator: 'AND',
        clauses: [
          { ...namePredicate('joint-value-a'), blueprint_feature_type_property_id: null },
          { ...namePredicate('joint-value-b'), blueprint_feature_type_property_id: null }
        ]
      });
      const ids = await runSubquery(buildExpressionTreeFeatureIdsSubquery('survey', tree, connection.systemUserId()));
      const countIds = await runSubquery(
        buildExpressionTreeCountFeatureIdsSubquery('survey', tree, connection.systemUserId())
      );

      expect(ids.has(survey)).to.equal(true);
      expect(countIds.has(survey)).to.equal(true);
    });

    it('10c: duplicate range predicates require one property value to satisfy every bound', async () => {
      const featureTypeName = 'species_observation';
      const property = await createNumberProperty(featureTypeName);
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const match = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const splitValues = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const belowRange = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const aboveRange = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const boundaryValues = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });

      await indexNumberProperty(match, property.blueprintFeatureTypePropertyId, 8);
      await indexNumberProperty(splitValues, property.blueprintFeatureTypePropertyId, 4);
      await indexNumberProperty(splitValues, property.blueprintFeatureTypePropertyId, 12);
      await indexNumberProperty(belowRange, property.blueprintFeatureTypePropertyId, 0);
      await indexNumberProperty(aboveRange, property.blueprintFeatureTypePropertyId, 66);
      await indexNumberProperty(aboveRange, property.blueprintFeatureTypePropertyId, 90);
      await indexNumberProperty(aboveRange, property.blueprintFeatureTypePropertyId, 17);
      await indexNumberProperty(boundaryValues, property.blueprintFeatureTypePropertyId, 7);
      await indexNumberProperty(boundaryValues, property.blueprintFeatureTypePropertyId, 9);
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const lowerBound = numberPredicate(property, 'GreaterThan', 7);
      const tree = optimizeExpression({
        type: 'expression',
        operator: 'AND',
        clauses: [numberPredicate(property, 'LessThan', 9), lowerBound, lowerBound]
      });
      const resultIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery(featureTypeName, tree, connection.systemUserId())
      );
      const countIds = await runSubquery(
        buildExpressionTreeCountFeatureIdsSubquery(featureTypeName, tree, connection.systemUserId())
      );

      expect([...resultIds]).to.deep.equal([match]);
      expect([...countIds]).to.deep.equal([match]);
      expect(resultIds.has(splitValues)).to.equal(false);
      expect(resultIds.has(belowRange)).to.equal(false);
      expect(resultIds.has(aboveRange)).to.equal(false);
      expect(resultIds.has(boundaryValues)).to.equal(false);
    });

    it('10d: duplicate AND and OR equalities preserve multi-valued property semantics', async () => {
      const featureTypeName = 'species_observation';
      const property = await createNumberProperty(featureTypeName);
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const bothValues = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const firstValue = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const secondValue = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const otherValue = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });

      await indexNumberProperty(bothValues, property.blueprintFeatureTypePropertyId, 77);
      await indexNumberProperty(bothValues, property.blueprintFeatureTypePropertyId, 100);
      await indexNumberProperty(firstValue, property.blueprintFeatureTypePropertyId, 77);
      await indexNumberProperty(secondValue, property.blueprintFeatureTypePropertyId, 100);
      await indexNumberProperty(otherValue, property.blueprintFeatureTypePropertyId, 50);
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const equals77 = numberPredicate(property, 'Equals', 77);
      const equals100 = numberPredicate(property, 'Equals', 100);
      const andExpression = optimizeExpression({
        type: 'expression',
        operator: 'AND',
        clauses: [equals100, equals77, equals77]
      });
      const orExpression = optimizeExpression({
        type: 'expression',
        operator: 'OR',
        clauses: [equals100, equals77, equals77]
      });
      const andResultIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery(featureTypeName, andExpression, connection.systemUserId())
      );
      const andCountIds = await runSubquery(
        buildExpressionTreeCountFeatureIdsSubquery(featureTypeName, andExpression, connection.systemUserId())
      );
      const orResultIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery(featureTypeName, orExpression, connection.systemUserId())
      );
      const orCountIds = await runSubquery(
        buildExpressionTreeCountFeatureIdsSubquery(featureTypeName, orExpression, connection.systemUserId())
      );

      expect([...andResultIds]).to.deep.equal([bothValues]);
      expect([...andCountIds]).to.deep.equal([bothValues]);
      expect(orResultIds).to.deep.equal(new Set([bothValues, firstValue, secondValue]));
      expect(orCountIds).to.deep.equal(new Set([bothValues, firstValue, secondValue]));
      expect(orResultIds.has(otherValue)).to.equal(false);
    });

    /**
     * A property assigned to the anchor feature type under two Blueprints resolves to two assignment
     * ids. A property-wide predicate (no assignment narrowing) must match values stored under either,
     * in the result subquery and in the count subquery alike.
     */
    it('10e: a property assigned in more than one Blueprint evaluates property-wide in both subqueries', async () => {
      const featureTypeName = 'species_observation';
      const property = await createNumberProperty(featureTypeName);
      // A new Blueprint version copies every active assignment, including the one just created.
      const defaultBlueprintId = await getActiveDefaultBlueprintId(connection);
      const blueprintVersionService = new BlueprintVersionService(connection);
      await blueprintVersionService.createBlueprintVersion(defaultBlueprintId, {});
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const match = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });
      const belowRange = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName });

      await indexNumberProperty(match, property.blueprintFeatureTypePropertyId, 8);
      await indexNumberProperty(belowRange, property.blueprintFeatureTypePropertyId, 1);
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree = optimizeExpression({
        type: 'expression',
        operator: 'AND',
        clauses: [{ ...numberPredicate(property, 'GreaterThan', 7), blueprint_feature_type_property_id: null }]
      });
      const resultIds = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery(featureTypeName, tree, connection.systemUserId())
      );
      const countIds = await runSubquery(
        buildExpressionTreeCountFeatureIdsSubquery(featureTypeName, tree, connection.systemUserId())
      );

      expect([...resultIds]).to.deep.equal([match]);
      expect([...countIds]).to.deep.equal([match]);
    });

    /**
     * Cross-type anchor filter. D(survey) <- A(animal) <- C(capture) under one upload; evidence=D is
     * connected to both descendants through closureReverse. Anchor=animal returns ONLY A, not C (capture)
     * or D (survey).
     */
    it('11: anchor type filters the reachable set to one type', async () => {
      const { d, a, c } = await seedSurveyAnimalCaptureChain('cross-type');

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('cross-type', SURVEY_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(buildExpressionTreeFeatureIdsSubquery('animal', tree, connection.systemUserId()));

      expect(ids.has(a)).to.equal(true);
      expect(ids.has(c)).to.equal(false);
      expect(ids.has(d)).to.equal(false);
    });

    /**
     * Multi-hop content chain. Content edges A->B and B->C only (no A->C). Evidence=A; because expression
     * evaluation no longer walks content edges, anchor=telemetry returns neither C nor the unconnected decoy.
     */
    it('12: multi-hop content chain — target is not reached across content hops', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const a = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'sample_site' });
      const b = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'animal' });
      const c = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'telemetry' });
      const cDecoy = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'telemetry'
      });
      await insertContentEdge(a, b);
      await insertContentEdge(b, c);
      await indexNameProperty(a, 'chain', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('chain', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('telemetry', tree, connection.systemUserId())
      );

      expect(ids.has(c)).to.equal(false);
      expect(ids.has(cDecoy)).to.equal(false);
    });

    /**
     * content->closure chain. E -content-> M, and M's parent is P (closure: M->P ancestor). Evidence=E;
     * because content edges are not walked, M is never used as bridge evidence and anchor=capture returns
     * neither P nor the unconnected Pdecoy.
     */
    it('13: content->closure chain — content neighbour does not contribute its closure ancestor', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const e = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'sample_site' });
      const p = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'capture' });
      const m = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'animal',
        parentFeatureId: p
      });
      const pDecoy = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'capture'
      });
      await insertContentEdge(e, m);
      await indexNameProperty(e, 'cc', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('cc', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(buildExpressionTreeFeatureIdsSubquery('capture', tree, connection.systemUserId()));

      expect(ids.has(p)).to.equal(false);
      expect(ids.has(pDecoy)).to.equal(false);
    });

    /**
     * Closure-then-content remains absent. A(capture) is rootless; E(sample_site, parent=A) so the closure
     * gives E->A ancestor. A -content-> Q (NOT E->Q). Evidence=E; closureForward(E)->A, but A's content
     * neighbour Q is never walked.
     */
    it('14: closure-ancestor then its content edge is not recovered', async () => {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);

      const a = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'capture' });
      const e = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'sample_site',
        parentFeatureId: a
      });
      const q = await insertFeatureRow({ submissionId, submissionUploadId: uploadId, featureTypeName: 'telemetry' });
      await insertContentEdge(a, q);
      await indexNameProperty(e, 'gap', SAMPLE_SITE_NAME_ASSIGNMENT_ID);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const tree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [namePredicate('gap', SAMPLE_SITE_NAME_ASSIGNMENT_ID)]
      };
      const ids = await runSubquery(
        buildExpressionTreeFeatureIdsSubquery('telemetry', tree, connection.systemUserId())
      );

      expect(ids.has(q)).to.equal(false);
    });
  });

  // === taxon parent-child hierarchy operators (walk taxon.parent_taxon_id) ==================

  describe('applyTaxonExpressionOperator — parent-child hierarchy over parent_taxon_id', () => {
    it('ChildOf resolves immediate children via parent_taxon_id', async () => {
      const { a, b, c } = await seedLineage();

      const childrenOfB = await runTaxonOperator('ChildOf', b);
      expect(childrenOfB.has(c)).to.be.true;
      expect(childrenOfB.has(b)).to.be.false;
      expect(childrenOfB.has(a)).to.be.false;

      const childrenOfA = await runTaxonOperator('ChildOf', a);
      expect(childrenOfA.has(b)).to.be.true;
      expect(childrenOfA.has(c)).to.be.false;
    });

    it('ParentOf resolves only the immediate parent (depth 1)', async () => {
      const { a, b, c } = await seedLineage();

      const parentOfC = await runTaxonOperator('ParentOf', c);
      expect(parentOfC.has(b)).to.be.true;
      expect(parentOfC.has(a)).to.be.false;
      expect(parentOfC.has(c)).to.be.false;
    });

    it('AscendsFrom resolves all ancestors of the target', async () => {
      const { a, b, c } = await seedLineage();

      const ancestorsOfC = await runTaxonOperator('AscendsFrom', c);
      expect(ancestorsOfC.has(a)).to.be.true;
      expect(ancestorsOfC.has(b)).to.be.true;
      expect(ancestorsOfC.has(c)).to.be.true;
    });

    it('DescendsFrom resolves all descendants of the target', async () => {
      const { a, b, c } = await seedLineage();

      const descendantsOfA = await runTaxonOperator('DescendsFrom', a);
      expect(descendantsOfA.has(b)).to.be.true;
      expect(descendantsOfA.has(c)).to.be.true;

      // A leaf has no descendants above it.
      const descendantsOfC = await runTaxonOperator('DescendsFrom', c);
      expect(descendantsOfC.has(a)).to.be.false;
      expect(descendantsOfC.has(b)).to.be.false;
    });

    it('resolves a scientific name (case-insensitive) to the taxon_id used by hierarchy operators', async () => {
      const { a, b, c } = await seedLineage();

      // The backend accepts a scientific-name string; it resolves against the local taxon cache to a taxon_id.
      const [ancestor] = await new TaxonomyRepository(connection).findTaxon({
        itis_scientific_name: 'ancestora testus'
      });
      expect(ancestor.taxon_id).to.equal(a);

      const descendantsOfA = await runTaxonOperator('DescendsFrom', ancestor.taxon_id);
      expect(descendantsOfA.has(b)).to.be.true;
      expect(descendantsOfA.has(c)).to.be.true;
    });

    it('resolves a numeric TSN to the taxon_id used by hierarchy operators', async () => {
      const { a } = await seedLineage();

      // A numeric client value is an ITIS TSN (not a taxon_id); it resolves against the local taxon cache. 900001 is
      // the seeded ancestor's TSN. This exercises the real findTaxon SQL for the numeric branch.
      const [byTsn] = await new TaxonomyRepository(connection).findTaxon({ itis_tsn: 900001 });
      expect(byTsn.taxon_id).to.equal(a);
    });
  });
});
