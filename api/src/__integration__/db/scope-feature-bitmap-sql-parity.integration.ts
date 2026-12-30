// Integration test: the scope feature bitmap is built by two implementations of one rule, and they must agree.
//
// - The api builds a scope's bitmap through SecurityScopeRepository.updateSecurityScopeFeatureIdsForSubmissions,
//   which the bitmap job runs one keyset batch of submissions at a time.
// - Seed 10 builds it with one UPDATE per kind of scope, from buildScopeFeatureBitmapUpdateSql in the database
//   package, which cannot import api code.
//
// Each case builds the same fixture both ways and asserts identical bitmaps, plus the bitmap the case expects, so a
// fixture that stops reaching its branch fails rather than comparing two empty results.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { buildScopeFeatureBitmapUpdateSql } from '../../../../database/src/utils/scope-feature-bitmap';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { PolicyStatus } from '../../models/policy';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  computeClosureAndSecurityCoverage,
  createPolicy,
  createPolicyStatement,
  secureFeature,
  setupScopeChain
} from '../helpers/test-rbac-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

describe('Scope feature bitmap SQL parity (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let scopeRepo: SecurityScopeRepository;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    scopeRepo = new SecurityScopeRepository(connection);
  });

  afterEach(async () => {
    await connection.rollback();
    await connection.release();
  });

  /**
   * Insert one current submission feature under the given upload.
   *
   * @param {{ submissionId: number; uploadId: string; featureTypeName: string; parentFeatureId?: number }} params
   * The feature's submission, upload, feature type name and optional parent.
   * @return {*}  {Promise<number>} The new submission_feature_id.
   */
  async function insertFeature(params: {
    submissionId: number;
    uploadId: string;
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
        ${params.uploadId}::uuid,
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
   * Build the upload-scoped closure, which both bitmap builds read for ancestry and availability, and recompute
   * from it the security coverage they read for security, as the closure job does.
   *
   * @param {string} uploadId The upload whose closure is built.
   * @return {*}  {Promise<void>}
   */
  async function buildClosure(uploadId: string): Promise<void> {
    await computeClosureAndSecurityCoverage(connection, uploadId);
  }

  /**
   * Create a scope for the URN behind one statement of a new policy, and build its bitmap through the api's
   * repository the way the bitmap job does.
   *
   * @param {string} urn The scope's URN.
   * @param {PolicyStatus} [status='approved'] The policy's status.
   * @return {*}  {Promise<string>} The security_scope_id.
   */
  async function createScopeBuiltByRepository(urn: string, status: PolicyStatus = 'approved'): Promise<string> {
    const policyId = await createPolicy(connection, `bitmap-parity ${urn}`, status);
    const statementId = await createPolicyStatement(connection, policyId, urn);

    return setupScopeChain(scopeRepo, statementId, urn);
  }

  /**
   * Read each scope's bitmap as ascending feature ids, or null for a bitmap that was never built.
   *
   * @param {string[]} scopeIds The scopes to read.
   * @return {*}  {Promise<Record<string, number[] | null>>} Each scope's feature ids, keyed by scope id.
   */
  async function readFeatureIds(scopeIds: string[]): Promise<Record<string, number[] | null>> {
    const result = await connection.sql(SQL`
      SELECT
        security_scope_id,
        (SELECT array_agg(id ORDER BY id) FROM unnest(rb_to_array(feature_ids)) AS id) AS ids,
        feature_ids IS NULL AS never_built
      FROM security_scope
      WHERE security_scope_id = ANY(${scopeIds}::uuid[]);
    `);

    return Object.fromEntries(
      result.rows.map((row) => [row.security_scope_id, row.never_built ? null : row.ids ?? []])
    );
  }

  /**
   * Clear the scopes' bitmaps and rebuild every unbuilt bitmap with the database package's statements, one for
   * scopes naming a submission and one for scopes covering every submission.
   *
   * @param {string[]} scopeIds The scopes whose bitmaps are cleared first.
   * @return {*}  {Promise<void>}
   */
  async function rebuildWithDatabaseSql(scopeIds: string[]): Promise<void> {
    await connection.sql(SQL`
      UPDATE security_scope SET feature_ids = NULL WHERE security_scope_id = ANY(${scopeIds}::uuid[]);
    `);
    await connection.query(buildScopeFeatureBitmapUpdateSql('scopes-naming-a-submission', { onlyUnbuilt: true }));
    await connection.query(buildScopeFeatureBitmapUpdateSql('scopes-covering-every-submission', { onlyUnbuilt: true }));
  }

  /**
   * Read the scopes' bitmaps as the repository built them, rebuild them with the database package's statements,
   * and assert the two builds are identical.
   *
   * @param {string[]} scopeIds Scopes already built by the repository.
   * @return {*}  {Promise<Record<string, number[] | null>>} The bitmaps both builds produced.
   */
  async function expectBuildsAgree(scopeIds: string[]): Promise<Record<string, number[] | null>> {
    const byRepository = await readFeatureIds(scopeIds);

    await rebuildWithDatabaseSql(scopeIds);
    const byDatabaseSql = await readFeatureIds(scopeIds);

    expect(byDatabaseSql).to.deep.equal(byRepository);

    return byRepository;
  }

  it('grants the secured features of the submission a URN names, with their subtrees', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const securedSurvey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    const telemetryA = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: securedSurvey
    });
    const telemetryB = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: securedSurvey
    });
    const openSurvey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    await insertFeature({ submissionId, uploadId, featureTypeName: 'telemetry', parentFeatureId: openSurvey });
    await secureFeature(connection, securedSurvey);
    await buildClosure(uploadId);

    // A secured feature of another submission is outside the URN.
    const otherSubmissionId = await createTestSubmission(connection);
    const otherUploadId = await createTestUpload(connection, otherSubmissionId);
    const otherSurvey = await insertFeature({
      submissionId: otherSubmissionId,
      uploadId: otherUploadId,
      featureTypeName: 'survey'
    });
    await secureFeature(connection, otherSurvey);
    await buildClosure(otherUploadId);

    const scopeId = await createScopeBuiltByRepository(`urn:${submissionId}:*:*`);

    const bitmaps = await expectBuildsAgree([scopeId]);

    expect(bitmaps[scopeId]).to.deep.equal([securedSurvey, telemetryA, telemetryB]);
  });

  it('grants a covered feature and its subtree, and nothing from a feature outside coverage', async () => {
    // Regression (SIMSBIOHUB-1223): both builds decide "secured" from the active coverage of the assignment
    // bitmaps, so a feature no assignment covers is granted by neither.
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const coveredSurvey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    const coveredTelemetry = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: coveredSurvey
    });
    const openSurvey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    await insertFeature({ submissionId, uploadId, featureTypeName: 'telemetry', parentFeatureId: openSurvey });
    await buildClosure(uploadId);

    await secureFeature(connection, coveredSurvey);

    const scopeId = await createScopeBuiltByRepository(`urn:${submissionId}:*:*`);

    const bitmaps = await expectBuildsAgree([scopeId]);

    expect(bitmaps[scopeId]).to.deep.equal([coveredSurvey, coveredTelemetry]);
  });

  it('builds an empty bitmap for a URN that matches no secured feature', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const survey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    await insertFeature({ submissionId, uploadId, featureTypeName: 'telemetry', parentFeatureId: survey });
    await buildClosure(uploadId);

    const scopeId = await createScopeBuiltByRepository(`urn:${submissionId}:*:*`);

    const bitmaps = await expectBuildsAgree([scopeId]);

    expect(bitmaps[scopeId]).to.deep.equal([]);
  });

  it('grants secured features of every submission for a wildcard submission URN', async () => {
    const firstSubmissionId = await createTestSubmission(connection);
    const firstUploadId = await createTestUpload(connection, firstSubmissionId);
    const firstSurvey = await insertFeature({
      submissionId: firstSubmissionId,
      uploadId: firstUploadId,
      featureTypeName: 'survey'
    });
    const firstTelemetry = await insertFeature({
      submissionId: firstSubmissionId,
      uploadId: firstUploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: firstSurvey
    });
    await secureFeature(connection, firstSurvey);
    await buildClosure(firstUploadId);

    const secondSubmissionId = await createTestSubmission(connection);
    const secondUploadId = await createTestUpload(connection, secondSubmissionId);
    const secondSurvey = await insertFeature({
      submissionId: secondSubmissionId,
      uploadId: secondUploadId,
      featureTypeName: 'survey'
    });
    await secureFeature(connection, secondSurvey);
    await buildClosure(secondUploadId);

    // The seeded database holds secured features of its own, so the bitmap is checked for the fixture's
    // features rather than pinned whole; the two builds are still compared in full.
    const scopeId = await createScopeBuiltByRepository('urn:*:*:*');

    const bitmaps = await expectBuildsAgree([scopeId]);

    expect(bitmaps[scopeId]).to.include.members([firstSurvey, firstTelemetry, secondSurvey]);
  });

  it('narrows anchors to the URN feature type and feature id, keeping their subtrees', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const survey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    const telemetryA = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: survey
    });
    const telemetryB = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: survey
    });
    await secureFeature(connection, survey);
    await buildClosure(uploadId);

    const byTypeScopeId = await createScopeBuiltByRepository(`urn:${submissionId}:telemetry:*`);
    const byIdScopeId = await createScopeBuiltByRepository(`urn:${submissionId}:telemetry:${telemetryA}`);

    const bitmaps = await expectBuildsAgree([byTypeScopeId, byIdScopeId]);

    expect(bitmaps).to.deep.equal({
      [byTypeScopeId]: [telemetryA, telemetryB],
      [byIdScopeId]: [telemetryA]
    });
  });

  it('prunes a match whose ancestor also matches and is secured, even when that ancestor has ended', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const endedSurvey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    await insertFeature({ submissionId, uploadId, featureTypeName: 'telemetry', parentFeatureId: endedSurvey });
    await secureFeature(connection, endedSurvey);
    await buildClosure(uploadId);

    // The survey keeps its closure rows, so its telemetry still has a matching, secured ancestor; the survey
    // itself is no longer current, so it is not an anchor either.
    await connection.sql(SQL`
      UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${endedSurvey};
    `);

    const scopeId = await createScopeBuiltByRepository(`urn:${submissionId}:*:*`);

    const bitmaps = await expectBuildsAgree([scopeId]);

    expect(bitmaps[scopeId]).to.deep.equal([]);
  });

  it('keeps only available members and anchors: current, with a closure self-loop', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const survey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    const currentTelemetry = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: survey
    });
    const endedTelemetry = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: survey
    });
    const futureTelemetry = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: survey
    });
    const unbuiltTelemetry = await insertFeature({
      submissionId,
      uploadId,
      featureTypeName: 'telemetry',
      parentFeatureId: survey
    });
    // A secured survey without its self-loop is not an anchor, and it prunes its telemetry, which matches the
    // URN too: a missing self-loop reads as secured (fail closed).
    const unbuiltSurvey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    await insertFeature({ submissionId, uploadId, featureTypeName: 'telemetry', parentFeatureId: unbuiltSurvey });
    await secureFeature(connection, survey);
    await secureFeature(connection, unbuiltSurvey);
    await buildClosure(uploadId);

    await connection.sql(SQL`
      UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${endedTelemetry};
    `);
    await connection.sql(SQL`
      UPDATE submission_feature
      SET record_effective_date = now() + INTERVAL '7 days'
      WHERE submission_feature_id = ${futureTelemetry};
    `);
    await connection.sql(SQL`
      DELETE FROM submission_feature_closure
      WHERE source_submission_feature_id = target_submission_feature_id
        AND source_submission_feature_id = ANY(${[unbuiltTelemetry, unbuiltSurvey]}::integer[]);
    `);

    const scopeId = await createScopeBuiltByRepository(`urn:${submissionId}:*:*`);

    const bitmaps = await expectBuildsAgree([scopeId]);

    expect(bitmaps[scopeId]).to.deep.equal([survey, currentTelemetry]);
  });

  it('leaves the bitmap of a scope without an approved allow statement unbuilt', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const survey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    await secureFeature(connection, survey);
    await buildClosure(uploadId);

    const scopeId = await createScopeBuiltByRepository(`urn:${submissionId}:*:*`, 'requested');

    const bitmaps = await expectBuildsAgree([scopeId]);

    expect(bitmaps[scopeId]).to.be.null;
  });

  it('rebuilds only unbuilt bitmaps when asked, and every bitmap otherwise', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const survey = await insertFeature({ submissionId, uploadId, featureTypeName: 'survey' });
    await secureFeature(connection, survey);
    await buildClosure(uploadId);

    const builtScopeId = await createScopeBuiltByRepository(`urn:${submissionId}:*:*`);
    const unbuiltScopeId = await createScopeBuiltByRepository(`urn:${submissionId}:survey:*`);
    await connection.sql(SQL`
      UPDATE security_scope SET feature_ids = rb_build('{2147483647}'::integer[])
      WHERE security_scope_id = ${builtScopeId};
    `);
    await connection.sql(SQL`
      UPDATE security_scope SET feature_ids = NULL WHERE security_scope_id = ${unbuiltScopeId};
    `);

    await connection.query(buildScopeFeatureBitmapUpdateSql('scopes-naming-a-submission', { onlyUnbuilt: true }));

    expect(await readFeatureIds([builtScopeId, unbuiltScopeId])).to.deep.equal({
      [builtScopeId]: [2147483647],
      [unbuiltScopeId]: [survey]
    });

    await connection.query(buildScopeFeatureBitmapUpdateSql('scopes-naming-a-submission'));

    expect(await readFeatureIds([builtScopeId, unbuiltScopeId])).to.deep.equal({
      [builtScopeId]: [survey],
      [unbuiltScopeId]: [survey]
    });
  });
});
