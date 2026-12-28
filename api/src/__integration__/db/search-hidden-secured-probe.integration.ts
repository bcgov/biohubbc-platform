// Integration test for the hidden-secured notice of a search with an expression
// (SearchFeatureRepository.hasInaccessibleSecuredFeaturesByExpressionTree).
//
// The notice tells a caller that the search matched secured features they cannot see. With an expression the probe
// starts from the expression's matches and tests each against the bitmap of ids the caller is denied; with none it
// starts from the denied ids. Both must report the same thing: true exactly when a feature the search would have
// returned is hidden from the caller for security.
//
// Each case is checked twice: against the answer stated in the test, and against the search itself — the notice
// is true exactly when the unrestricted search of the same expression returns a feature the caller's search does
// not.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { NormalizedExpressionTree } from '../../models/expression-tree-internal';
import { FEATURE_PROPERTY_TYPE } from '../../models/feature-property';
import { SearchFeatureFilters, SearchFeatureSecurityContext } from '../../models/search';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import {
  addPropertyValue,
  createAssignedFeatureProperty,
  createTestUpload
} from '../helpers/test-feature-property-helpers';
import { computeClosureAndSecurityCoverage, secureFeature, setupFullAccess } from '../helpers/test-rbac-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** The searched type. */
const FEATURE_TYPE = 'survey';

/** The type of a parent that secures its `survey` child by inheritance. */
const PARENT_FEATURE_TYPE = 'dataset';

/** The string value the expression matches. */
const MATCH_VALUE = 'hidden-probe-match';

/** A value the expression does not match. */
const OTHER_VALUE = 'hidden-probe-other';

describe('Hidden-secured notice of an expression search (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let searchRepo: SearchFeatureRepository;
  /** The `survey` assignment of the fixture's string property. */
  let assignmentId: number;
  /** Matches every `survey` that carries {@link MATCH_VALUE}. */
  let expression: NormalizedExpressionTree;
  let userSequence = 0;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    searchRepo = new SearchFeatureRepository(connection);

    // pg-boss is not running under make test-db; scope bitmaps are built directly by the rbac helpers.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'string', [
      FEATURE_TYPE
    ]);
    assignmentId = assignments[FEATURE_TYPE];
    const propertyType = await connection.sql(SQL`
      SELECT feature_property_type_id FROM feature_property_type WHERE name = 'string';
    `);
    expression = {
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: featurePropertyId,
          blueprint_feature_type_property_id: assignmentId,
          feature_property_type_id: propertyType.rows[0].feature_property_type_id,
          feature_property_type_name: FEATURE_PROPERTY_TYPE.STRING,
          operator: 'Equals',
          value: MATCH_VALUE,
          internal_predicate: { type: 'string', operator: 'Equals', value: MATCH_VALUE }
        }
      ]
    };
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
    sinon.restore();
  });

  // ── Fixture helpers ──────────────────────────────────────────────────

  /**
   * Insert one current feature under an upload, carrying a value of the fixture's property when it is a survey.
   *
   * @param {string} featureTypeName The feature's type.
   * @param {number} submissionId The submission that owns the upload.
   * @param {string} uploadId The upload that holds the feature.
   * @param {{ value?: string; parentFeatureId?: number }} [options] The property value and the parent.
   * @returns {Promise<number>} The feature's id.
   */
  async function insertFeature(
    featureTypeName: string,
    submissionId: number,
    uploadId: string,
    options?: { value?: string; parentFeatureId?: number }
  ): Promise<number> {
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
        ${submissionId},
        ${uploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = ${featureTypeName} LIMIT 1),
        ${options?.parentFeatureId ?? null},
        '{}'::jsonb,
        2,
        now()
      )
      RETURNING submission_feature_id;
    `);
    const featureId: number = result.rows[0].submission_feature_id;

    if (options?.value !== undefined) {
      await addPropertyValue(connection, 'string', featureId, assignmentId, options.value);
    }

    return featureId;
  }

  /**
   * One submission and upload holding an unsecured survey that matches the expression.
   *
   * @returns {Promise<{ submissionId: number; uploadId: string; unsecuredMatch: number }>} The fixture's ids.
   */
  async function seedSubmission(): Promise<{ submissionId: number; uploadId: string; unsecuredMatch: number }> {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const unsecuredMatch = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: MATCH_VALUE });

    return { submissionId, uploadId, unsecuredMatch };
  }

  /**
   * Create a signed-in user who belongs to no team, and so holds no grant.
   *
   * @returns {Promise<number>} The user's id.
   */
  async function createUserWithoutGrant(): Promise<number> {
    const apiUserId = connection.systemUserId();
    const guid = `test-hidden-probe-${Date.now()}-${++userSequence}`;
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
   * Create a signed-in user holding a scope over a whole submission. The scope's bitmap is built here, so call this
   * after the fixture is secured and its closure built.
   *
   * @param {number} submissionId The submission the scope grants.
   * @returns {Promise<number>} The user's id.
   */
  async function createUserWithGrant(submissionId: number): Promise<number> {
    const userId = await createUserWithoutGrant();
    await setupFullAccess(
      connection,
      new SecurityScopeRepository(connection),
      `urn:${submissionId}:*:*`,
      userId,
      `hidden-probe-${randomUUID()}`
    );

    return userId;
  }

  // ── Readers ──────────────────────────────────────────────────────────

  /**
   * The ids the expression search returns to a caller.
   *
   * @param {SearchFeatureSecurityContext} securityContext The caller.
   * @param {SearchFeatureFilters} filters The submission scope.
   * @returns {Promise<number[]>} The ids, ascending.
   */
  async function searchIds(
    securityContext: SearchFeatureSecurityContext,
    filters: SearchFeatureFilters
  ): Promise<number[]> {
    const rows = await searchRepo.searchFeaturesByExpressionTree(
      FEATURE_TYPE,
      expression,
      undefined,
      securityContext,
      filters
    );

    return rows.map((row) => row.submission_feature_id).sort((a, b) => a - b);
  }

  /**
   * Read the notice for a caller and check it against the search itself: it is true exactly when the unrestricted
   * search returns a feature the caller's search does not.
   *
   * @param {SearchFeatureSecurityContext} securityContext The caller.
   * @param {SearchFeatureFilters} filters The submission scope.
   * @returns {Promise<boolean>} The notice.
   */
  async function readNotice(
    securityContext: SearchFeatureSecurityContext,
    filters: SearchFeatureFilters
  ): Promise<boolean> {
    const notice = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree(
      FEATURE_TYPE,
      expression,
      securityContext,
      filters
    );

    const visible = await searchIds(securityContext, filters);
    const all = await searchIds({ type: 'unrestricted' }, filters);
    expect(notice, 'the notice agrees with the search: some match is hidden from the caller').to.equal(
      all.some((featureId) => !visible.includes(featureId))
    );

    return notice;
  }

  // ── Tests ────────────────────────────────────────────────────────────

  it('is true for an anonymous caller and a user with no grant when the expression matches a secured feature', async () => {
    const { submissionId, uploadId } = await seedSubmission();
    const securedMatch = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: MATCH_VALUE });
    await secureFeature(connection, securedMatch);
    await computeClosureAndSecurityCoverage(connection, uploadId);
    const userId = await createUserWithoutGrant();
    const filters = { submissionIds: [submissionId] };

    expect(await readNotice({ type: 'anonymous' }, filters)).to.equal(true);
    expect(await readNotice({ type: 'user', systemUserId: userId }, filters)).to.equal(true);
  });

  it('is false when the only secured feature of the type does not match the expression, though the notice with no expression is true', async () => {
    const { submissionId, uploadId } = await seedSubmission();
    const securedOther = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: OTHER_VALUE });
    await secureFeature(connection, securedOther);
    await computeClosureAndSecurityCoverage(connection, uploadId);
    const userId = await createUserWithoutGrant();
    const filters = { submissionIds: [submissionId] };

    expect(await readNotice({ type: 'anonymous' }, filters)).to.equal(false);
    expect(await readNotice({ type: 'user', systemUserId: userId }, filters)).to.equal(false);
    expect(
      await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree(
        FEATURE_TYPE,
        null,
        { type: 'anonymous' },
        filters
      ),
      'with no expression the secured feature is a hidden match'
    ).to.equal(true);
  });

  it('is false for a user whose scope grants every secured match, and true for a user granted another submission only', async () => {
    const { submissionId, uploadId } = await seedSubmission();
    const securedMatch = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: MATCH_VALUE });
    await secureFeature(connection, securedMatch);
    await computeClosureAndSecurityCoverage(connection, uploadId);
    const other = await seedSubmission();
    await computeClosureAndSecurityCoverage(connection, other.uploadId);
    const grantedUser = await createUserWithGrant(submissionId);
    const otherUser = await createUserWithGrant(other.submissionId);
    const filters = { submissionIds: [submissionId] };

    expect(await readNotice({ type: 'user', systemUserId: grantedUser }, filters)).to.equal(false);
    expect(await readNotice({ type: 'user', systemUserId: otherUser }, filters)).to.equal(true);
    expect(await readNotice({ type: 'unrestricted' }, filters)).to.equal(false);
  });

  it('is true for a user granted one secured match and not another', async () => {
    const granted = await seedSubmission();
    const grantedMatch = await insertFeature(FEATURE_TYPE, granted.submissionId, granted.uploadId, {
      value: MATCH_VALUE
    });
    await secureFeature(connection, grantedMatch);
    await computeClosureAndSecurityCoverage(connection, granted.uploadId);
    const denied = await seedSubmission();
    const deniedMatch = await insertFeature(FEATURE_TYPE, denied.submissionId, denied.uploadId, {
      value: MATCH_VALUE
    });
    await secureFeature(connection, deniedMatch);
    await computeClosureAndSecurityCoverage(connection, denied.uploadId);
    const userId = await createUserWithGrant(granted.submissionId);
    const caller: SearchFeatureSecurityContext = { type: 'user', systemUserId: userId };

    expect(await readNotice(caller, { submissionIds: [granted.submissionId, denied.submissionId] })).to.equal(true);
    // The submission filter narrows the matches: within the granted submission nothing is hidden.
    expect(await readNotice(caller, { submissionIds: [granted.submissionId] })).to.equal(false);
    expect(await readNotice(caller, { submissionIds: [denied.submissionId] })).to.equal(true);
  });

  it('is true when the only match is secured by inheritance from a parent of another type', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const parent = await insertFeature(PARENT_FEATURE_TYPE, submissionId, uploadId);
    await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: MATCH_VALUE, parentFeatureId: parent });
    await secureFeature(connection, parent);
    await computeClosureAndSecurityCoverage(connection, uploadId);
    const filters = { submissionIds: [submissionId] };

    expect(await readNotice({ type: 'anonymous' }, filters)).to.equal(true);
  });

  it('is false when the secured match is superseded, has lost its closure self-loop, or its assignment has ended', async () => {
    const { submissionId, uploadId } = await seedSubmission();
    const superseded = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: MATCH_VALUE });
    const noSelfLoop = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: MATCH_VALUE });
    const endedAssignment = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: MATCH_VALUE });
    await secureFeature(connection, superseded);
    await secureFeature(connection, noSelfLoop);
    await computeClosureAndSecurityCoverage(connection, uploadId);
    const filters = { submissionIds: [submissionId] };
    expect(await readNotice({ type: 'anonymous' }, filters), 'fixture: the secured matches are hidden').to.equal(true);

    // Coverage still holds both ids; neither is a search candidate any more.
    const successor = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: OTHER_VALUE });
    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${successor}, record_end_date = clock_timestamp()
      WHERE submission_feature_id = ${superseded};
    `);
    await connection.sql(SQL`
      DELETE FROM submission_feature_closure
      WHERE source_submission_feature_id = ${noSelfLoop} OR target_submission_feature_id = ${noSelfLoop};
    `);
    // A rule of its own, so the row can carry its own end date.
    const rule = await connection.sql(SQL`
      INSERT INTO security_rule (name, description, security_category_id, is_active)
      VALUES (
        ${`Hidden probe test ${randomUUID()}`},
        'Hidden probe test rule',
        (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
        true
      )
      RETURNING security_rule_id;
    `);
    await secureFeature(connection, endedAssignment, {
      securityRuleId: rule.rows[0].security_rule_id,
      recordEffectiveDate: '2020-01-01',
      recordEndDate: '2020-12-31'
    });

    const hidden = await searchRepo.hasInaccessibleSecuredFeaturesByExpressionTree(
      FEATURE_TYPE,
      expression,
      { type: 'anonymous' },
      filters
    );
    expect(hidden).to.equal(false);
    // The feature whose assignment ended is an ordinary visible match.
    expect(await searchIds({ type: 'anonymous' }, filters)).to.include(endedAssignment);
  });

  it('is false when the expression matches nothing', async () => {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const securedOther = await insertFeature(FEATURE_TYPE, submissionId, uploadId, { value: OTHER_VALUE });
    await secureFeature(connection, securedOther);
    await computeClosureAndSecurityCoverage(connection, uploadId);

    expect(await readNotice({ type: 'anonymous' }, { submissionIds: [submissionId] })).to.equal(false);
  });
});
