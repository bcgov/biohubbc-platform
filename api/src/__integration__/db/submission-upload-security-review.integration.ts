import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError, ApiExecuteSQLError, ApiValidationError } from '../../errors/api-error';
import { ExpressionTree } from '../../models/expression-tree';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';
import { SubmissionUploadSecurityRepository } from '../../repositories/submission-upload-security-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SearchFeatureService } from '../../services/search-feature-service';
import { SecurityRuleService } from '../../services/security-rule-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadSecurityService } from '../../services/submission-upload-security-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { decodeSearchFeatureCursor } from '../../utils/pagination';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  createPolicy,
  createPolicyStatement,
  createTeam,
  createTeamPolicy,
  secureFeature
} from '../helpers/test-rbac-helpers';
import {
  getActiveSecurityAssignments,
  getSecurityAssignmentBitmapRows,
  getSecurityCoverageRows,
  insertSecurityAssignments,
  setSecurityAssignmentDates
} from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

// Every fixture and mutation is rolled back, including review completion and reset.
describe('Submission upload security review (integration)', function () {
  this.timeout(20000);
  let connection: IDBConnection;
  let submissionId: number;
  let submissionUploadId: string;
  let otherUploadId: string;
  let parentId: number;
  let childId: number;
  let otherId: number;
  let reviewA: string;
  let reviewB: string;
  let securityRuleId: number;
  let secondRuleId: number;
  let service: SubmissionUploadReviewSecurityService;
  let reviewService: SubmissionUploadReviewService;
  let repository: SubmissionFeatureSecurityRepository;
  let publishBitmapJobStub: sinon.SinonStubbedMember<
    typeof SecurityScopeService.dependencies.publishComputeScopeFeatureBitmapJob
  >;
  const pagination = { page: 1, limit: 50 };
  /** Stored as a row's coverage to mark it as not recomputed. No feature has this id. */
  const NOT_RECOMPUTED_ID = 2147483647;

  /**
   * Seed explicit assignments independently of the review mutation API.
   * @param {object} input Fixture feature IDs, rules, and optional review provenance.
   * @returns {Promise<void>} Resolves after creating the fixture assignments.
   */
  async function insertSecurityFixture(input: {
    submissionId: number;
    submissionFeatureIds: number[];
    securityRuleIds: number[];
    submissionUploadReviewId?: string;
  }): Promise<void> {
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: input.submissionFeatureIds,
      securityRuleIds: input.securityRuleIds,
      submissionUploadReviewId: input.submissionUploadReviewId
    });
  }

  before(() => initDBPool(defaultPoolConfig));
  beforeEach(async () => {
    // Security assignment changes queue scope bitmap refreshes; no queue runs in these tests.
    publishBitmapJobStub = sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    connection = getAPIUserDBConnection();
    await connection.open();
    service = new SubmissionUploadReviewSecurityService(connection);
    reviewService = new SubmissionUploadReviewService(connection);
    repository = new SubmissionFeatureSecurityRepository(connection);
    submissionId = await createTestSubmission(connection);
    submissionUploadId = await createTestUpload(connection, submissionId);
    otherUploadId = await createTestUpload(connection, submissionId);
    const rules = await connection.sql(
      SQL`SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL ORDER BY security_rule_id LIMIT 2`
    );
    [securityRuleId, secondRuleId] = rules.rows.map((row) => row.security_rule_id);
    parentId = await insertFeature(submissionUploadId);
    childId = await insertFeature(submissionUploadId, parentId);
    otherId = await insertFeature(otherUploadId);
    for (const name of ['A', 'B']) {
      const review = await reviewService.insertSubmissionUploadReview(submissionId, {
        submission_upload_id: submissionUploadId,
        name,
        description: null,
        scope: SubmissionUploadReviewScope.SECURITY,
        status: SubmissionUploadReviewStatus.IN_PROGRESS,
        requested_by: null
      });
      if (name === 'A') {
        reviewA = review.submission_upload_review_id;
      } else {
        reviewB = review.submission_upload_review_id;
      }
    }
  });
  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    await connection.release();
  });

  async function insertFeature(uploadId: string, parent: number | null = null): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (submission_id, submission_upload_id, feature_type_id, parent_submission_feature_id, data, data_byte_size, record_effective_date)
      VALUES (${submissionId}, ${uploadId}::uuid, (SELECT feature_type_id FROM feature_type WHERE name = 'survey' AND record_end_date IS NULL), ${parent}, '{}'::jsonb, 2, NULL)
      RETURNING submission_feature_id;
    `);
    return result.rows[0].submission_feature_id;
  }

  /**
   * Assign a property to the survey feature type in the default Blueprint, which is the Blueprint
   * the fixture uploads are pinned to, and return the assignment id its values are stored under.
   *
   * @param {number} featurePropertyId Property to assign.
   * @returns {Promise<number>} The new blueprint_feature_type_property_id.
   */
  async function assignPropertyToSurvey(featurePropertyId: number): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO blueprint_feature_type_property (blueprint_feature_type_id, feature_property_id, required_value, allow_multiple)
      SELECT bft.blueprint_feature_type_id, ${featurePropertyId}, false, false
      FROM blueprint_feature_type bft
      JOIN blueprint b ON b.blueprint_id = bft.blueprint_id AND b.is_default = true AND b.record_end_date IS NULL
      JOIN feature_type ft ON ft.feature_type_id = bft.feature_type_id AND ft.name = 'survey'
      WHERE bft.record_end_date IS NULL
      RETURNING blueprint_feature_type_property_id;
    `);
    return result.rows[0].blueprint_feature_type_property_id;
  }

  /** Activate the upload's features and build their closure, for cases that exercise published state. */
  async function publishUpload(): Promise<void> {
    await connection.sql(
      SQL`UPDATE submission_feature SET record_effective_date = now() WHERE submission_upload_id = ${submissionUploadId}::uuid`
    );
    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(submissionUploadId);
  }

  /** Build pending-upload evidence also present in another upload to exercise isolation. */
  async function assignmentExpression(matches: number[] = [childId]): Promise<ExpressionTree> {
    const property = await connection.sql(SQL`
      INSERT INTO feature_property (name, display_name, feature_property_type_id)
      VALUES (gen_random_uuid()::text, 'Assignment scope', (SELECT feature_property_type_id FROM feature_property_type WHERE name = 'string'))
      RETURNING feature_property_id;
    `);
    const propertyId = property.rows[0].feature_property_id;
    const assignmentId = await assignPropertyToSurvey(propertyId);
    for (const id of [...matches, otherId]) {
      await connection.sql(SQL`INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (${id}, ${assignmentId}, 'match')`);
    }
    return {
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: propertyId,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 'match'
        }
      ]
    };
  }

  for (const selected of [false, true]) {
    for (const filtered of [false, true]) {
      it(`uses selection > expression > upload for assignments (selected=${selected}, filtered=${filtered})`, async () => {
        const expression = filtered ? await assignmentExpression() : undefined;
        const ids = selected ? [parentId, otherId] : [];
        const unselectedScope = filtered ? [childId] : [parentId, childId];
        const expected = selected ? [parentId] : unselectedScope;
        await service.insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          securityRuleId,
          ids,
          expression
        );
        const assignments = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
        expect(assignments.map((row) => row.submission_feature_id)).to.have.members(expected);
        expect(assignments.every((row) => row.submission_upload_review_id === reviewA)).to.equal(true);
        await service.insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewB,
          securityRuleId,
          ids,
          expression
        );
        expect(await getActiveSecurityAssignments(connection, [parentId, childId, otherId])).to.eql(assignments);
        await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          securityRuleId,
          ids,
          expression
        );
        expect(await getActiveSecurityAssignments(connection, [parentId, childId, otherId])).to.eql([]);
      });
    }
  }

  it('uses exactly the feature-search matches for removal and reset, preserving other features and rules', async () => {
    const expression = await assignmentExpression();
    const search = await new SearchFeatureService(connection).searchSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      { expression }
    );
    expect(search.features.map((row) => row.submission_feature_id)).to.eql([childId]);
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [parentId, childId, otherId],
      securityRuleIds: [securityRuleId, secondRuleId]
    });
    await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [],
      expression
    );
    expect((await getActiveSecurityAssignments(connection, [childId])).map((row) => row.security_rule_id)).to.eql([
      secondRuleId
    ]);
    await service.deleteSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      [],
      expression
    );
    expect(await getActiveSecurityAssignments(connection, [childId])).to.eql([]);
    expect(await getActiveSecurityAssignments(connection, [parentId, otherId])).to.have.length(4);
    await service.deleteSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      [parentId],
      expression
    );
    expect(await getActiveSecurityAssignments(connection, [parentId])).to.eql([]);
    expect(await getActiveSecurityAssignments(connection, [otherId])).to.have.length(2);
  });

  for (const scope of ['selection', 'expression', 'upload'] as const) {
    for (const operation of ['remove', 'reset'] as const) {
      it(`preserves ended features during ${scope} ${operation}`, async () => {
        const expression = scope === 'expression' ? await assignmentExpression([parentId, childId]) : undefined;
        await insertSecurityFixture({
          submissionId,
          submissionFeatureIds: [parentId, childId, otherId],
          securityRuleIds: [securityRuleId]
        });
        await connection.sql(
          SQL`UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${childId}`
        );
        const ids = scope === 'selection' ? [parentId, childId, otherId] : [];
        if (operation === 'remove') {
          await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
            submissionId,
            submissionUploadId,
            reviewA,
            securityRuleId,
            ids,
            expression
          );
        } else {
          await service.deleteSubmissionUploadReviewSecurityAssignments(
            submissionId,
            submissionUploadId,
            reviewA,
            ids,
            expression
          );
        }
        const assignments = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
        expect(assignments.map((row) => row.submission_feature_id)).to.have.members([childId, otherId]);
      });
    }
    for (const lifecycle of ['expired', 'future', 'current'] as const) {
      it(`preserves current provenance and replaces obsolete event provenance for ${scope} ${lifecycle} assignments`, async () => {
        const expression = scope === 'expression' ? await assignmentExpression() : undefined;
        const event =
          await connection.sql(SQL`INSERT INTO submission_upload_security (submission_upload_id, submission_upload_review_id, status)
          VALUES (${submissionUploadId}::uuid, ${reviewB}::uuid, 'started') RETURNING submission_upload_security_id`);
        const eventId = event.rows[0].submission_upload_security_id;
        await insertSecurityAssignments(connection, {
          submissionFeatureIds: [childId],
          securityRuleIds: [securityRuleId],
          submissionUploadSecurityId: eventId,
          effectiveInDays: lifecycle === 'future' ? 1 : -2,
          endInDays: lifecycle === 'expired' ? -1 : null
        });
        await service.insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          securityRuleId,
          scope === 'selection' ? [childId] : [],
          expression
        );
        const [assignment] = await getActiveSecurityAssignments(connection, [childId]);
        expect(assignment.submission_upload_review_id).to.equal(lifecycle === 'current' ? null : reviewA);
        expect(assignment.submission_upload_security_id).to.equal(lifecycle === 'current' ? eventId : null);
      });
    }
  }

  for (const scope of ['selection', 'expression', 'upload'] as const) {
    it(`does not insert security for ended features with ${scope} scope`, async () => {
      const expression = scope === 'expression' ? await assignmentExpression([parentId, childId]) : undefined;
      await connection.sql(
        SQL`UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${childId}`
      );

      await service.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewA,
        securityRuleId,
        scope === 'selection' ? [parentId, childId, otherId] : [],
        expression
      );

      const assignments = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
      expect(assignments.map((row) => row.submission_feature_id)).to.eql([parentId]);
    });

    for (const operation of ['remove', 'reset'] as const) {
      it(`allows ${scope} ${operation} after the assigned rule and category have ended`, async () => {
        const expression = scope === 'expression' ? await assignmentExpression([childId]) : undefined;
        await insertSecurityFixture({
          submissionId,
          submissionFeatureIds: [childId, otherId],
          securityRuleIds: [securityRuleId]
        });
        await connection.sql(
          SQL`UPDATE security_rule SET record_end_date = now() WHERE security_rule_id = ${securityRuleId}`
        );
        await connection.sql(SQL`UPDATE security_category SET record_end_date = now()
          WHERE security_category_id = (SELECT security_category_id FROM security_rule WHERE security_rule_id = ${securityRuleId})`);

        const ids = scope === 'selection' ? [childId, otherId] : [];
        if (operation === 'remove') {
          await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
            submissionId,
            submissionUploadId,
            reviewA,
            securityRuleId,
            ids,
            expression
          );
        } else {
          await service.deleteSubmissionUploadReviewSecurityAssignments(
            submissionId,
            submissionUploadId,
            reviewA,
            ids,
            expression
          );
        }
        expect(await getActiveSecurityAssignments(connection, [childId])).to.eql([]);
        expect(await getActiveSecurityAssignments(connection, [otherId])).to.have.length(1);
      });
    }
  }

  for (const scope of ['selection', 'upload'] as const) {
    it(`preserves current features of ended feature types for ${scope} mutations`, async () => {
      await connection.sql(SQL`UPDATE feature_type SET record_end_date = now()
        WHERE feature_type_id = (SELECT feature_type_id FROM submission_feature WHERE submission_feature_id = ${childId})`);
      const ids = scope === 'selection' ? [childId] : [];
      await service.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewA,
        securityRuleId,
        ids
      );
      expect(await getActiveSecurityAssignments(connection, [childId])).to.have.length(1);
      await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewA,
        securityRuleId,
        ids
      );
      expect(await getActiveSecurityAssignments(connection, [childId])).to.eql([]);
      await service.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewA,
        securityRuleId,
        ids
      );
      await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA, ids);
      expect(await getActiveSecurityAssignments(connection, [childId])).to.eql([]);
    });
  }

  it('never broadens zero expression matches into whole-upload mutation or applied state', async () => {
    const expression = await assignmentExpression([]);
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [],
      expression
    );
    expect(await getActiveSecurityAssignments(connection, [parentId, childId, otherId])).to.eql([]);
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [parentId, childId, otherId],
      securityRuleIds: [securityRuleId]
    });
    const before = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
    await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [],
      expression
    );
    await service.deleteSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      [],
      expression
    );
    expect(await getActiveSecurityAssignments(connection, [parentId, childId, otherId])).to.eql(before);
    const state = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { expression },
      pagination
    );
    expect(state.rules.every((row) => !row.applied)).to.equal(true);
  });

  it('calculates direct applied state over expression matches or an overriding selection', async () => {
    const secondMatch = await insertFeature(submissionUploadId);
    const expression = await assignmentExpression([childId, secondMatch]);
    await secureFeature(connection, childId, { securityRuleId });
    const partial = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { expression },
      pagination
    );
    expect(partial.rules.find((row) => row.security_rule_id === securityRuleId)?.applied).to.equal(false);
    const selected = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { expression, submissionFeatureIds: [childId] },
      pagination
    );
    expect(selected.rules.find((row) => row.security_rule_id === securityRuleId)?.applied).to.equal(true);
    const disjointExpression = await assignmentExpression([secondMatch]);
    const outsideExpression = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { expression: disjointExpression, submissionFeatureIds: [childId] },
      pagination
    );
    expect(outsideExpression.rules.find((row) => row.security_rule_id === securityRuleId)?.applied).to.equal(true);
    await secureFeature(connection, secondMatch, { securityRuleId });
    const complete = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { expression, submissionFeatureIds: [] },
      pagination
    );
    expect(complete.rules.find((row) => row.security_rule_id === securityRuleId)?.applied).to.equal(true);
    expect(await getActiveSecurityAssignments(connection, [parentId])).to.eql([]);
  });

  it('shows direct and inherited security for pending upload features without closure rows', async () => {
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId]
    );
    const direct = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      parentId,
      pagination
    );
    const inherited = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      childId,
      pagination
    );
    expect(direct.rules[0]).to.include({ security_rule_id: securityRuleId, provenance: 'direct' });
    expect(inherited.rules[0]).to.include({ security_rule_id: securityRuleId, provenance: 'inherited' });
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [childId]
    );
    const both = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      childId,
      pagination
    );
    expect(both.rules[0]).to.include({ security_rule_id: securityRuleId, provenance: 'direct' });
  });

  it('uses the upload hierarchy even when published closure contains different ancestry', async () => {
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [otherId],
      securityRuleIds: [securityRuleId]
    });
    await connection.sql(SQL`INSERT INTO submission_feature_closure
      (source_submission_feature_id, target_submission_feature_id, is_ancestor)
      VALUES (${childId}, ${otherId}, true)`);
    const details = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      childId,
      pagination
    );
    expect(details.rules).to.eql([]);
  });

  it('keeps pending ancestry traversal inside the upload and terminates on cycles', async () => {
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [otherId],
      securityRuleIds: [securityRuleId]
    });
    await connection.sql(
      SQL`UPDATE submission_feature SET parent_submission_feature_id = ${otherId} WHERE submission_feature_id = ${parentId}`
    );
    const outside = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      childId,
      pagination
    );
    expect(outside.rules).to.eql([]);
    await connection.sql(
      SQL`UPDATE submission_feature SET parent_submission_feature_id = ${childId} WHERE submission_feature_id = ${parentId}`
    );
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      secondRuleId,
      [parentId]
    );
    const cycleRules = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      childId,
      pagination
    );
    expect(cycleRules.rules).to.have.length(1);
    expect(cycleRules.rules[0]).to.include({
      security_rule_id: secondRuleId,
      provenance: 'inherited'
    });
  });

  it('does not insert or reactivate assignments for a soft-deleted rule', async () => {
    const rule = await connection.sql(SQL`INSERT INTO security_rule (name, description, security_category_id)
      SELECT 'Deleted assignment regression', 'Rollback-only test', security_category_id FROM security_rule WHERE security_rule_id = ${securityRuleId}
      RETURNING security_rule_id`);
    const deletedId = rule.rows[0].security_rule_id;
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [parentId],
      securityRuleIds: [deletedId],
      effectiveInDays: -2,
      endInDays: -1
    });
    const ruleService = new SecurityRuleService(connection);
    await ruleService.deleteSecurityRule(deletedId);
    for (const featureIds of [[parentId, childId], []]) {
      let error: unknown;
      try {
        await service.insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          deletedId,
          featureIds
        );
      } catch (error_) {
        error = error_;
      }
      expect(error).to.be.instanceOf(ApiValidationError);
    }
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
    // Old assignments must respect catalog and feature-rule lifecycle filtering.
    await setSecurityAssignmentDates(connection, parentId, deletedId, { endInDays: null });
    const catalog = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      {},
      pagination
    );
    const details = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      parentId,
      pagination
    );
    expect(catalog.rules.some((rule) => rule.security_rule_id === deletedId)).to.equal(false);
    expect(details.rules).to.eql([]);
  });

  it('paginates applied rules before alphabetically earlier unapplied rules for the selected features', async () => {
    await connection.sql(SQL`
      UPDATE security_rule SET name = CASE security_rule_id
        WHEN ${securityRuleId} THEN 'ordering-check Z applied'
        ELSE 'ordering-check A unapplied' END
      WHERE security_rule_id IN (${securityRuleId}, ${secondRuleId});
    `);
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId, childId]
    );
    const first = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { keyword: 'ordering-check', submissionFeatureIds: [parentId, childId] },
      { page: 1, limit: 1, sort: 'applied', order: 'desc' }
    );
    const second = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { keyword: 'ordering-check', submissionFeatureIds: [parentId, childId] },
      { page: 2, limit: 1, sort: 'applied', order: 'desc' }
    );
    expect(first.rules.map((rule) => rule.security_rule_id)).to.eql([securityRuleId]);
    expect(first.rules[0].applied).to.equal(true);
    expect(second.rules.map((rule) => rule.security_rule_id)).to.eql([secondRuleId]);
    expect(second.rules[0].applied).to.equal(false);
    expect(first.pagination.total).to.equal(2);
  });

  it('enforces upload scope, multiple rules, idempotency, and cross-review provenance', async () => {
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      []
    );
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewB,
      securityRuleId,
      [parentId, otherId]
    );
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewB,
      secondRuleId,
      [parentId]
    );
    const assignments = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
    expect(assignments).to.have.length(3);
    expect(
      assignments.filter((row) => row.security_rule_id === securityRuleId).map((row) => row.submission_upload_review_id)
    ).to.eql([reviewA, reviewA]);
    expect(assignments.some((row) => row.submission_feature_id === otherId)).to.equal(false);
    const result = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewB,
      {},
      pagination
    );
    expect(result.rules.find((row) => row.security_rule_id === securityRuleId)?.applied).to.equal(true);
    await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewB,
      securityRuleId,
      []
    );
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.have.length(1);
  });

  it('reports only full direct coverage as applied and keeps every operation inside the reviewed upload', async () => {
    const foreignRules = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewA,
      otherId,
      pagination
    );
    expect(foreignRules.rules).deep.equal([]);
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [otherId],
      securityRuleIds: [securityRuleId]
    });
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId, otherId]
    );
    const partial = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { submissionFeatureIds: [parentId, childId] },
      pagination
    );
    expect(partial.rules.find((rule) => rule.security_rule_id === securityRuleId)?.applied).to.equal(false);
    expect(partial.rules.every((rule) => !('provenance' in rule))).to.equal(true);
    const foreignOnly = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { submissionFeatureIds: [otherId] },
      pagination
    );
    expect(foreignOnly.rules.every((rule) => !rule.applied)).to.equal(true);
    const single = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      { submissionFeatureIds: [parentId] },
      pagination
    );
    expect(single.rules.find((rule) => rule.security_rule_id === securityRuleId)?.applied).to.equal(true);

    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewB,
      securityRuleId,
      []
    );
    const before = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewB,
      securityRuleId,
      []
    );
    const after = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
    expect(after).to.deep.equal(before);
    expect(after.find((row) => row.submission_feature_id === parentId)?.submission_upload_review_id).to.equal(reviewA);
    expect(after.find((row) => row.submission_feature_id === childId)?.submission_upload_review_id).to.equal(reviewB);
    const all = await service.getSubmissionUploadReviewSecurityAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      {},
      pagination
    );
    expect(all.rules.find((rule) => rule.security_rule_id === securityRuleId)?.applied).to.equal(true);

    for (let attempt = 0; attempt < 2; attempt++) {
      await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewA,
        securityRuleId,
        [childId, otherId]
      );
    }
    expect(await getActiveSecurityAssignments(connection, [childId])).to.have.length(0);
    expect(await getActiveSecurityAssignments(connection, [parentId, otherId])).to.have.length(2);
    for (let attempt = 0; attempt < 2; attempt++) {
      await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewA,
        securityRuleId,
        []
      );
      await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA, []);
    }
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.have.length(0);
    expect(await getActiveSecurityAssignments(connection, [otherId])).to.have.length(1);
  });

  it('counts inherited coverage once and reset leaves other uploads unchanged', async () => {
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [otherId],
      securityRuleIds: [securityRuleId]
    });
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId]
    );
    const rules = await service.getSubmissionUploadReviewFeatureSecurityRules(
      submissionId,
      submissionUploadId,
      reviewB,
      childId,
      pagination
    );
    expect(rules.rules[0].provenance).to.equal('inherited');
    const otherSubmissionId = await createTestSubmission(connection);
    expect(
      await repository.deleteSubmissionFeatureSecurity({
        submissionId: otherSubmissionId,
        submissionUploadId: submissionUploadId,
        featureScope: {}
      })
    ).to.eql([]);
    expect(await getActiveSecurityAssignments(connection, [parentId])).to.have.length(1);
    await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewB);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
    expect(await getActiveSecurityAssignments(connection, [otherId])).to.have.length(1);
  });

  it('reset recomputes the coverage of the rules it changed and no other rule', async () => {
    const otherRule = await connection.sql<{ security_rule_id: number }>(SQL`
      SELECT security_rule_id FROM security_rule WHERE security_rule_id <> ${securityRuleId}
      ORDER BY security_rule_id LIMIT 1;
    `);
    const otherRuleId = otherRule.rows[0].security_rule_id;
    for (const [ruleId, featureIds] of [
      [securityRuleId, [parentId, childId]],
      [otherRuleId, [parentId]]
    ] as const) {
      await service.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewA,
        ruleId,
        [...featureIds]
      );
    }
    // An id no feature has marks a row nobody has recomputed: the column is NOT NULL.
    await connection.sql(SQL`
      UPDATE submission_upload_security_assignment SET coverage_feature_ids = rb_build(ARRAY[${NOT_RECOMPUTED_ID}::integer])
      WHERE submission_upload_id = ${submissionUploadId}::uuid;
    `);

    await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA, [childId]);

    const rows = await connection.sql<{ security_rule_id: number; is_computed: boolean }>(SQL`
      SELECT security_rule_id, NOT rb_contains(coverage_feature_ids, ${NOT_RECOMPUTED_ID}::integer) AS is_computed
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid;
    `);
    expect(rows.rows).to.have.deep.members([
      { security_rule_id: securityRuleId, is_computed: true },
      { security_rule_id: otherRuleId, is_computed: false }
    ]);
  });

  // The parent and child are assigned first; their sibling, in the same upload, is not.
  for (const { name, edit, target, assignedCount } of [
    { name: 'an add that assigns a feature', edit: 'add', target: 'sibling', assignedCount: 3 },
    { name: 'a repeat add', edit: 'add', target: 'child', assignedCount: 2 },
    { name: 'a remove that clears a feature', edit: 'remove', target: 'child', assignedCount: 1 },
    { name: 'a remove of no assignment', edit: 'remove', target: 'sibling', assignedCount: 2 }
  ]) {
    it(`${name} corrects the rule's coverage when the stored one was wrong`, async () => {
      const siblingId = await insertFeature(submissionUploadId, parentId);
      // The closure holds published features only.
      await connection.sql(SQL`
        UPDATE submission_feature SET record_effective_date = now()
        WHERE submission_upload_id = ${submissionUploadId}::uuid;
      `);
      await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);
      const assign = (featureIds: number[]) =>
        service.insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          securityRuleId,
          featureIds
        );
      await assign([parentId, childId]);
      // Wrong, but not NULL: nothing marks the row as out of date.
      await connection.sql(SQL`
        UPDATE submission_upload_security_assignment SET coverage_feature_ids = rb_build(ARRAY[${otherId}::integer])
        WHERE submission_upload_id = ${submissionUploadId}::uuid;
      `);

      const featureIds = [target === 'sibling' ? siblingId : childId];
      if (edit === 'add') {
        await assign(featureIds);
      } else {
        await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          securityRuleId,
          featureIds
        );
      }

      const assigned = await getSecurityAssignmentBitmapRows(connection, submissionUploadId);
      expect(assigned.map((row) => row.feature_ids.length)).to.eql([assignedCount]);
      const [coverage] = await getSecurityCoverageRows(connection, submissionId);
      // The parent stays assigned in every case, so both of its children stay covered.
      expect(coverage.coverage_feature_ids).to.include.members([parentId, childId, siblingId]);
      expect(coverage.coverage_feature_ids).to.eql(coverage.expected_feature_ids);
    });
  }

  it('the whole-submission recompute covers exactly what the closure holds, whatever the state of the assigned features', async () => {
    // Every feature is assigned. Their states are the ways a feature can be, or stop being, current.
    const endsLaterId = await insertFeature(submissionUploadId, parentId);
    const endedId = await insertFeature(submissionUploadId, parentId);
    const supersededId = await insertFeature(submissionUploadId, parentId);
    const startsLaterId = await insertFeature(submissionUploadId, parentId);
    const unpublishedId = await insertFeature(submissionUploadId, parentId);
    const setState = (featureIds: number[], state: { from?: string; to?: string; successor?: number }) =>
      connection.sql(SQL`
        UPDATE submission_feature
        SET record_effective_date = now() + ${state.from ?? '0 days'}::interval,
          record_end_date = now() + ${state.to ?? null}::interval,
          successor_submission_feature_id = ${state.successor ?? null}::integer
        WHERE submission_feature_id = ANY(${featureIds}::integer[]);
      `);
    await setState([parentId, childId, otherId], {});
    await setState([endsLaterId], { to: '2 days' });
    await setState([endedId], { from: '-2 days', to: '-1 day' });
    await setState([supersededId], { successor: childId });
    await setState([startsLaterId], { from: '2 days' });
    await connection.sql(SQL`
      INSERT INTO submission_upload_security_assignment
        (submission_upload_id, security_rule_id, submission_upload_review_id, assigned_feature_ids, coverage_feature_ids)
      SELECT ${submissionUploadId}::uuid, rule.id, ${reviewA}::uuid, rb_build(rule.feature_ids), rb_build('{}'::integer[])
      FROM (VALUES
        (${securityRuleId}::integer, ${[
      childId,
      endsLaterId,
      endedId,
      supersededId,
      startsLaterId,
      unpublishedId
    ]}::integer[]),
        -- Nothing current, as in a replaced upload.
        (${secondRuleId}::integer, ${[endedId, supersededId]}::integer[])
      ) AS rule (id, feature_ids);
    `);
    await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);

    await repository.updateSecurityCoverage(submissionId);

    const rows = await getSecurityCoverageRows(connection, submissionId);
    expect(Object.fromEntries(rows.map((row) => [row.security_rule_id, row.coverage_feature_ids]))).to.eql({
      [securityRuleId]: [childId, endsLaterId],
      [secondRuleId]: []
    });
    // The helper computes this from the closure without the filter.
    expect(rows.map((row) => row.coverage_feature_ids)).to.eql(rows.map((row) => row.expected_feature_ids));
  });

  it('an add covers the published features of an upload that also has unpublished ones, whatever its decision', async () => {
    const unpublishedId = await insertFeature(submissionUploadId, parentId);
    await connection.sql(SQL`
      UPDATE submission_feature SET record_effective_date = now()
      WHERE submission_feature_id = ANY(${[parentId, childId]}::integer[]);
    `);
    await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);

    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId, unpublishedId]
    );

    const [row] = await getSecurityCoverageRows(connection, submissionId);
    expect(row.coverage_feature_ids).to.eql([parentId, childId]);
    const upload = await connection.sql(
      SQL`SELECT decision FROM submission_upload WHERE submission_upload_id = ${submissionUploadId}::uuid;`
    );
    expect(upload.rows[0].decision).to.equal('pending');
  });

  it('an add that reactivates an assignment recomputes the row it left and the row it joined', async () => {
    const assign = (reviewId: string, featureIds: number[]) =>
      service.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        submissionUploadId,
        reviewId,
        securityRuleId,
        featureIds
      );
    await assign(reviewA, [parentId, childId]);
    // A row has one date pair, so this ends the review's assignment of both features.
    await setSecurityAssignmentDates(connection, childId, securityRuleId, { endInDays: -1 });
    await connection.sql(SQL`
      UPDATE submission_upload_security_assignment SET coverage_feature_ids = rb_build(ARRAY[${NOT_RECOMPUTED_ID}::integer])
      WHERE submission_upload_id = ${submissionUploadId}::uuid;
    `);

    await assign(reviewB, [childId]);

    const rows = await connection.sql<{ submission_upload_review_id: string; is_computed: boolean }>(SQL`
      SELECT submission_upload_review_id, NOT rb_contains(coverage_feature_ids, ${NOT_RECOMPUTED_ID}::integer) AS is_computed
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid;
    `);
    expect(rows.rows).to.have.deep.members([
      { submission_upload_review_id: reviewA, is_computed: true },
      { submission_upload_review_id: reviewB, is_computed: true }
    ]);
  });

  it('deduplicates repeated rule IDs when inserting and reactivating assignments', async () => {
    const input = {
      submissionId,
      submissionUploadId,
      featureScope: { submissionFeatureIds: [childId, childId] },
      securityRuleIds: [securityRuleId, securityRuleId],
      submissionUploadReviewId: reviewA
    };
    const domain = service.submissionFeatureSecurityService;
    await domain.insertSubmissionFeatureSecurity(input);
    expect(await getActiveSecurityAssignments(connection, [childId])).to.have.length(1);

    await setSecurityAssignmentDates(connection, childId, securityRuleId, { endInDays: -1 });
    await domain.insertSubmissionFeatureSecurity({ ...input, submissionUploadReviewId: reviewB });
    const assignments = await getActiveSecurityAssignments(connection, [childId]);
    expect(assignments).to.have.length(1);
    expect(assignments[0].submission_upload_review_id).to.equal(reviewB);
  });

  it('keeps empty review rule lists as no-ops', async () => {
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [parentId, childId, otherId],
      securityRuleIds: [securityRuleId]
    });
    const before = await getActiveSecurityAssignments(connection, [parentId, childId, otherId]);
    for (const featureScope of [
      {},
      { submissionFeatureIds: [parentId] },
      { expression: await assignmentExpression() }
    ]) {
      const domain = service.submissionFeatureSecurityService;
      await domain.insertSubmissionFeatureSecurity({
        submissionId,
        submissionUploadId,
        featureScope,
        securityRuleIds: [],
        submissionUploadReviewId: reviewA
      });
      await domain.deleteSubmissionFeatureSecurityRules({
        submissionId,
        submissionUploadId,
        featureScope,
        securityRuleIds: []
      });
      expect(await getActiveSecurityAssignments(connection, [parentId, childId, otherId])).to.eql(before);
    }
  });

  it('resets only selected upload features, with an empty selection resetting the whole upload', async () => {
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [parentId, childId, otherId],
      securityRuleIds: [securityRuleId, secondRuleId]
    });
    await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA, [
      childId,
      otherId
    ]);
    expect(await getActiveSecurityAssignments(connection, [childId])).to.eql([]);
    expect(await getActiveSecurityAssignments(connection, [parentId])).to.have.length(2);
    expect(await getActiveSecurityAssignments(connection, [otherId])).to.have.length(2);

    await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA, []);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
    expect(await getActiveSecurityAssignments(connection, [otherId])).to.have.length(2);
  });

  it('allows apply, remove, and reset on completed reviews while retaining ownership validation', async () => {
    await reviewService.updateSubmissionUploadReview(submissionId, submissionUploadId, reviewA, {
      status: SubmissionUploadReviewStatus.COMPLETED
    });
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      []
    );
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.have.length(2);
    await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [childId]
    );
    expect(await getActiveSecurityAssignments(connection, [childId])).to.have.length(0);
    expect(await getActiveSecurityAssignments(connection, [parentId])).to.have.length(1);
    await service.deleteSubmissionUploadReviewSecurityAssignments(submissionId, submissionUploadId, reviewA);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.have.length(0);
    const review = await reviewService.getSubmissionUploadReview(submissionId, submissionUploadId, reviewA);
    expect(review.status).to.equal(SubmissionUploadReviewStatus.COMPLETED);
    let rejected = false;
    try {
      await service.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        otherUploadId,
        reviewA,
        securityRuleId,
        []
      );
    } catch {
      rejected = true;
    }
    expect(rejected).to.equal(true);
  });

  it('rejects non-security review reads and reset without deleting assignments', async () => {
    const validationReview = await reviewService.insertSubmissionUploadReview(submissionId, {
      submission_upload_id: submissionUploadId,
      name: 'Validation review',
      description: null,
      scope: SubmissionUploadReviewScope.VALIDATION,
      status: SubmissionUploadReviewStatus.IN_PROGRESS,
      requested_by: null
    });
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [parentId],
      securityRuleIds: [securityRuleId]
    });
    for (const operation of [
      () =>
        service.getSubmissionUploadReviewFeatureSecurityRules(
          submissionId,
          submissionUploadId,
          validationReview.submission_upload_review_id,
          parentId,
          pagination
        ),
      () =>
        service.deleteSubmissionUploadReviewSecurityAssignments(
          submissionId,
          submissionUploadId,
          validationReview.submission_upload_review_id
        )
    ]) {
      let caught: unknown;
      try {
        await operation();
      } catch (error) {
        caught = error;
      }
      expect(caught).to.be.instanceOf(ApiValidationError);
    }
    expect(await getActiveSecurityAssignments(connection, [parentId])).to.have.length(1);
  });

  it('creates distinct completed reviews and linked events without changing assignments', async () => {
    const screening = new SubmissionUploadSecurityService(connection);
    await insertSecurityFixture({
      submissionId,
      submissionFeatureIds: [parentId],
      securityRuleIds: [securityRuleId],
      submissionUploadReviewId: reviewA
    });
    const first = await getActiveSecurityAssignments(connection, [parentId, childId]);
    await screening.screenSubmissionUpload(submissionUploadId, submissionId, null);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.deep.equal(first);
    await screening.screenSubmissionUpload(submissionUploadId, submissionId, null);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.deep.equal(first);
    const events = await connection.sql(SQL`
      SELECT e.submission_upload_review_id, e.status AS event_status, e.metadata,
        r.submission_upload_id, r.scope, r.status, r.name, r.description, r.requested_by
      FROM submission_upload_security e JOIN submission_upload_review r USING (submission_upload_review_id)
      WHERE e.submission_upload_id = ${submissionUploadId}::uuid ORDER BY e.submission_upload_security_id
    `);
    expect(events.rows).to.have.length(2);
    expect(new Set(events.rows.map((row) => row.submission_upload_review_id)).size).to.equal(2);
    for (const event of events.rows) {
      expect(event).to.include({
        submission_upload_id: submissionUploadId,
        scope: 'security',
        status: 'completed',
        event_status: 'completed',
        name: 'Automatic security screening',
        description: null,
        requested_by: connection.systemUserId()
      });
    }
    expect(events.rows.map((row) => row.metadata.insertedAssignmentCount)).to.eql([0, 0]);
    for (const assignment of first) {
      expect(assignment).to.include({
        submission_upload_review_id: reviewA,
        submission_upload_security_id: null
      });
    }
  });

  it('completes an automatic review and event with the screening summary', async () => {
    const screening = new SubmissionUploadSecurityService(connection);
    sinon.stub(SecurityRuleService.prototype, 'getScreenableSecurityRules').resolves([]);
    await screening.screenSubmissionUpload(submissionUploadId, submissionId, null);
    const events = await connection.sql(SQL`
      SELECT e.status, e.metadata, r.status AS review_status FROM submission_upload_security e
      JOIN submission_upload_review r USING (submission_upload_review_id)
      WHERE e.submission_upload_id = ${submissionUploadId}::uuid
    `);
    expect(events.rows).to.eql([
      {
        status: 'completed',
        review_status: 'completed',
        metadata: { evaluatedRuleCount: 0, skippedRuleCount: 0, matchedFeatureCount: 0, insertedAssignmentCount: 0 }
      }
    ]);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
  });

  it('records an exhausted screening attempt with a blocked review and no assignments', async () => {
    const screening = new SubmissionUploadSecurityService(connection);
    await screening.recordSubmissionUploadSecurityFailure(submissionUploadId, submissionId, null);
    const events = await connection.sql(SQL`
      SELECT e.status, r.status AS review_status, r.scope, r.requested_by FROM submission_upload_security e
      JOIN submission_upload_review r USING (submission_upload_review_id)
      WHERE e.submission_upload_id = ${submissionUploadId}::uuid
    `);
    expect(events.rows).to.eql([
      { status: 'failed', review_status: 'blocked', scope: 'security', requested_by: connection.systemUserId() }
    ]);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
  });

  it('rolls back the automatic review and event after completion fails', async () => {
    const screening = new SubmissionUploadSecurityService(connection);
    const failure = new Error('Review completion failed');
    sinon.stub(SubmissionUploadReviewService.prototype, 'updateSubmissionUploadReview').rejects(failure);
    await connection.sql(SQL`SAVEPOINT screening_attempt`);
    let caught: unknown;
    try {
      await screening.screenSubmissionUpload(submissionUploadId, submissionId, null);
    } catch (error) {
      caught = error;
    }
    expect(caught).to.equal(failure);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
    await connection.sql(SQL`ROLLBACK TO SAVEPOINT screening_attempt`);
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
    const events = await connection.sql(
      SQL`SELECT * FROM submission_upload_security WHERE submission_upload_id = ${submissionUploadId}::uuid`
    );
    expect(events.rows).to.eql([]);
    const reviews = await connection.sql(
      SQL`SELECT * FROM submission_upload_review WHERE submission_upload_id = ${submissionUploadId}::uuid AND name = 'Automatic security screening'`
    );
    expect(reviews.rows).to.eql([]);
  });

  it('reactivates legacy assignments with review provenance and clears obsolete event attribution', async () => {
    await publishUpload();
    const event =
      await connection.sql(SQL`INSERT INTO submission_upload_security (submission_upload_id, submission_upload_review_id, status)
      VALUES (${submissionUploadId}::uuid, ${reviewB}::uuid, 'completed') RETURNING submission_upload_security_id`);
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [parentId],
      securityRuleIds: [securityRuleId],
      submissionUploadSecurityId: event.rows[0].submission_upload_security_id,
      effectiveInDays: -2,
      endInDays: -1
    });
    await repository.insertSubmissionFeatureSecurity({
      submissionId: submissionId,
      submissionUploadId: submissionUploadId,
      featureScope: { submissionFeatureIds: [parentId, childId] },
      securityRuleIds: [securityRuleId],
      submissionUploadReviewId: reviewA
    });
    const assignments = await getActiveSecurityAssignments(connection, [parentId, childId]);
    expect(assignments).to.have.length(2);
    for (const assignment of assignments) {
      expect(assignment).to.include({
        submission_upload_review_id: reviewA,
        submission_upload_security_id: null,
        record_end_date: null
      });
    }
  });

  it('requires a review for every event and rejects sharing a review between events', async () => {
    const events = new SubmissionUploadSecurityRepository(connection);
    await events.insertSubmissionUploadSecurity(submissionUploadId, null, reviewA);
    await events.insertSubmissionUploadSecurity(submissionUploadId, null, reviewB);
    for (const [reviewId, expectedMessage] of [
      [null, 'violates not-null constraint'],
      [reviewA, 'submission_upload_security_review_uk']
    ] as const) {
      await connection.sql(SQL`SAVEPOINT invalid_event_review`);
      let caught: unknown;
      try {
        await connection.sql(SQL`INSERT INTO submission_upload_security (submission_upload_id, submission_upload_review_id)
          VALUES (${submissionUploadId}::uuid, ${reviewId}::uuid)`);
      } catch (error_) {
        caught = error_;
      }
      await connection.sql(SQL`ROLLBACK TO SAVEPOINT invalid_event_review`);
      expect(caught).to.be.instanceOf(ApiExecuteSQLError);
      expect((caught as ApiExecuteSQLError).errors[0])
        .to.have.property('message')
        .that.includes(expectedMessage);
    }
    const rows = await connection.sql(
      SQL`SELECT submission_upload_review_id FROM submission_upload_security WHERE submission_upload_id = ${submissionUploadId}::uuid`
    );
    expect(rows.rows.map((row) => row.submission_upload_review_id)).to.have.members([reviewA, reviewB]);
  });

  it('copies review provenance and expiry to a successor without creating a review', async () => {
    await publishUpload();
    await repository.insertSubmissionFeatureSecurity({
      submissionId: submissionId,
      submissionUploadId: submissionUploadId,
      featureScope: { submissionFeatureIds: [parentId, childId] },
      securityRuleIds: [securityRuleId],
      submissionUploadReviewId: reviewA
    });
    await setSecurityAssignmentDates(connection, parentId, securityRuleId, { endInDays: 1 });
    await connection.sql(
      SQL`UPDATE submission_feature SET source_id = 'automatic-review-copy' WHERE submission_feature_id = ${parentId}`
    );
    await connection.sql(SQL`UPDATE submission_feature SET source_id = 'automatic-review-copy', reconciliation = 'modified', record_effective_date = NULL,
      baseline_submission_feature_id = ${parentId}
      WHERE submission_feature_id = ${otherId}`);
    const [original] = await getActiveSecurityAssignments(connection, [parentId]);
    expect(original.record_end_date).to.be.a('string');
    await repository.copySubmissionFeatureSecurityToSuccessors(otherUploadId, 'baseline');
    const copied = await getActiveSecurityAssignments(connection, [otherId]);
    expect(copied).to.have.length(1);
    expect(copied[0].submission_upload_review_id).to.equal(reviewA);
    expect(copied[0].record_end_date).to.equal(original.record_end_date);
    const reviews = await connection.sql(
      SQL`SELECT * FROM submission_upload_review WHERE submission_upload_id = ${otherUploadId}::uuid`
    );
    expect(reviews.rows).to.eql([]);
  });

  it('copies only active predecessor rules to a successor, leaves a rule the successor already has where it is, and a second copy changes nothing', async () => {
    await publishUpload();
    const ended = await connection.sql(SQL`INSERT INTO security_rule (name, description, security_category_id)
      SELECT 'Ended assignment copy regression', 'Rollback-only test', security_category_id FROM security_rule WHERE security_rule_id = ${securityRuleId}
      RETURNING security_rule_id`);
    const endedRuleId: number = ended.rows[0].security_rule_id;
    // The predecessor has two active rules from review A and one whose assignment has ended.
    await repository.insertSubmissionFeatureSecurity({
      submissionId: submissionId,
      submissionUploadId: submissionUploadId,
      featureScope: { submissionFeatureIds: [parentId] },
      securityRuleIds: [securityRuleId, secondRuleId],
      submissionUploadReviewId: reviewA
    });
    await insertSecurityAssignments(connection, {
      submissionFeatureIds: [parentId],
      securityRuleIds: [endedRuleId],
      submissionUploadReviewId: reviewA,
      effectiveInDays: -2,
      endInDays: -1
    });
    await connection.sql(
      SQL`UPDATE submission_feature SET source_id = 'successor-copy-skip' WHERE submission_feature_id = ${parentId}`
    );
    await connection.sql(SQL`UPDATE submission_feature SET source_id = 'successor-copy-skip', reconciliation = 'modified', record_effective_date = NULL,
      baseline_submission_feature_id = ${parentId}
      WHERE submission_feature_id = ${otherId}`);
    // The successor already has the second rule, with no source.
    await insertSecurityAssignments(connection, { submissionFeatureIds: [otherId], securityRuleIds: [secondRuleId] });

    await repository.copySubmissionFeatureSecurityToSuccessors(otherUploadId, 'baseline');

    const copied = await getSecurityAssignmentBitmapRows(connection, otherUploadId);
    expect(
      copied.map((row) => [row.security_rule_id, row.submission_upload_review_id, row.feature_ids]),
      'the successor upload rows as [rule, review, features]'
    ).to.have.deep.members([
      [securityRuleId, reviewA, [otherId]],
      [secondRuleId, null, [otherId]]
    ]);

    await repository.copySubmissionFeatureSecurityToSuccessors(otherUploadId, 'baseline');

    // Includes `revision_count`, which the audit trigger raises on every write.
    expect(await getSecurityAssignmentBitmapRows(connection, otherUploadId)).to.eql(copied);
  });

  describe('a successor copy and the one date pair of an assignment row', () => {
    let thirdUploadId: string;
    /** A published feature of a third upload: a second baseline, in another upload than `parentId`. */
    let thirdId: number;
    /** A second pending feature of the successor upload, the successor of `thirdId`. */
    let otherSecondId: number;

    beforeEach(async () => {
      await publishUpload();
      thirdUploadId = await createTestUpload(connection, submissionId);
      thirdId = await insertFeature(thirdUploadId);
      otherSecondId = await insertFeature(otherUploadId);
      await connection.sql(SQL`
        UPDATE submission_feature SET record_effective_date = now(), source_id = 'copy-dates-third'
        WHERE submission_feature_id = ${thirdId}
      `);
      await connection.sql(
        SQL`UPDATE submission_feature SET source_id = 'copy-dates-parent' WHERE submission_feature_id = ${parentId}`
      );
      // The successor upload replaces one feature of each predecessor upload.
      await connection.sql(SQL`
        UPDATE submission_feature SET source_id = 'copy-dates-parent', reconciliation = 'modified',
          record_effective_date = NULL, baseline_submission_feature_id = ${parentId}
        WHERE submission_feature_id = ${otherId}
      `);
      await connection.sql(SQL`
        UPDATE submission_feature SET source_id = 'copy-dates-third', reconciliation = 'modified',
          record_effective_date = NULL, baseline_submission_feature_id = ${thirdId}
        WHERE submission_feature_id = ${otherSecondId}
      `);
    });

    /** Every assignment row of the successor upload with its dates, to show what a copy wrote. */
    async function getSuccessorRows(): Promise<Record<string, unknown>[]> {
      const response = await connection.sql(SQL`
        SELECT
          security_rule_id,
          submission_upload_review_id,
          rb_to_array(assigned_feature_ids) AS feature_ids,
          record_effective_date = current_date AS effective_today,
          (record_end_date - current_date) AS ends_in_days,
          revision_count
        FROM submission_upload_security_assignment
        WHERE submission_upload_id = ${otherUploadId}::uuid
        ORDER BY security_rule_id, submission_upload_review_id;
      `);
      return response.rows;
    }

    /** Run the copy through the service, as the reconciliation job does, and return what it throws. */
    async function copy(): Promise<unknown> {
      try {
        await new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
          submissionId,
          otherUploadId,
          'baseline'
        );
      } catch (error) {
        return error;
      }
      return undefined;
    }

    it('a successor copy of predecessor rows with different dates fails and writes nothing', async () => {
      // Two predecessor rows of one rule and source, in two uploads: one ends in 3 days, one has no end date. Their
      // successors would share one row, and whichever end date it took, one feature would be secured for a time its
      // own assignment does not cover.
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [parentId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA,
        effectiveInDays: -5,
        endInDays: 3
      });
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [thirdId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA,
        effectiveInDays: -5
      });
      // A second rule that could be copied on its own: a refusal writes no rule at all.
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [parentId],
        securityRuleIds: [secondRuleId],
        submissionUploadReviewId: reviewA
      });

      const thrown = await copy();

      expect(thrown).to.be.instanceOf(ApiConflictError);
      expect((thrown as ApiConflictError).errors).to.eql([{ securityRuleIds: [securityRuleId] }]);
      expect(await getSuccessorRows()).to.eql([]);
    });

    it('a successor copy into an existing row of the same source with another end date fails and writes nothing', async () => {
      // The successor upload already holds one successor under the rule and source, in a row that ends in 3 days.
      // The predecessor of the other successor has no end date, so that successor cannot join the row.
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [otherId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA,
        endInDays: 3
      });
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [thirdId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA
      });
      const before = await getSuccessorRows();

      const thrown = await copy();

      expect(thrown).to.be.instanceOf(ApiConflictError);
      expect((thrown as ApiConflictError).errors).to.eql([{ securityRuleIds: [securityRuleId] }]);
      expect(await getSuccessorRows()).to.eql(before);
    });

    it('a successor copy into an existing row of the same source that is not yet in effect fails and writes nothing', async () => {
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [otherId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA,
        effectiveInDays: 7
      });
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [thirdId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA
      });
      const before = await getSuccessorRows();

      const thrown = await copy();

      expect(thrown).to.be.instanceOf(ApiConflictError);
      expect(await getSuccessorRows()).to.eql(before);
    });

    it('copies predecessor rows of one rule and source from two uploads into one row when their end dates agree, whatever their effective dates', async () => {
      // The ordinary case after an earlier replacement: the rule's row in each predecessor upload became effective
      // on a different day. Both are active, and the successors are effective from the copy.
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [parentId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA,
        effectiveInDays: -9,
        endInDays: 3
      });
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [thirdId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA,
        effectiveInDays: -2,
        endInDays: 3
      });

      expect(await copy()).to.equal(undefined);

      expect(await getSuccessorRows()).to.eql([
        {
          security_rule_id: securityRuleId,
          submission_upload_review_id: reviewA,
          feature_ids: [otherId, otherSecondId].sort((a, b) => a - b),
          effective_today: true,
          ends_in_days: 3,
          revision_count: 0
        }
      ]);
    });

    it('adds a later successor to the open row an earlier copy wrote, and leaves its dates', async () => {
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [parentId, thirdId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA
      });
      // An earlier copy, two days ago, carried the first successor only.
      await insertSecurityAssignments(connection, {
        submissionFeatureIds: [otherId],
        securityRuleIds: [securityRuleId],
        submissionUploadReviewId: reviewA,
        effectiveInDays: -2
      });

      expect(await copy()).to.equal(undefined);

      const rows = await getSuccessorRows();
      expect(rows.map((row) => [row.feature_ids, row.effective_today, row.ends_in_days])).to.eql([
        [[otherId, otherSecondId].sort((a, b) => a - b), false, null]
      ]);
    });
  });

  it('updates pending-upload search security immediately without publishing closure', async () => {
    const search = new SearchFeatureService(connection);
    const pageOptions = { limit: 10, sort: 'submission_feature_id' as const, order: 'asc' as const };
    const states: Array<[number[], number[], Array<string | null>]> = [
      [[], [], [null, null]],
      [[parentId], [], ['direct', 'inherited']],
      [[childId], [], ['direct', 'direct']],
      [[], [childId], ['direct', 'inherited']],
      [[], [parentId], [null, null]]
    ];
    for (const [insertIds, deleteIds, expected] of states) {
      if (insertIds.length) {
        await service.insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          securityRuleId,
          insertIds
        );
      }
      if (deleteIds.length) {
        await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          submissionUploadId,
          reviewA,
          securityRuleId,
          deleteIds
        );
      }
      const result = await search.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {}, pageOptions);
      expect(result.features.map((row) => row.submission_feature_id)).to.eql([parentId, childId]);
      expect(result.features.map((row) => row.provenance)).to.eql(expected);
      expect(result.features.map((row) => row.is_secured)).to.eql(expected.map(Boolean));
      expect(result.features.every((row) => Object.keys(row.properties).length === 0)).to.equal(true);
    }
    const published = await new SearchFeatureRepository(connection).searchFeaturesByExpressionTree(
      'survey',
      null,
      pageOptions,
      { type: 'unrestricted' },
      { submissionUploadIds: [submissionUploadId] }
    );
    expect(published).to.eql([]);
    const closure = await connection.sql(
      SQL`SELECT * FROM submission_feature_closure WHERE source_submission_feature_id IN (${parentId}, ${childId})`
    );
    expect(closure.rows).to.eql([]);
  });

  it('does not inherit review search security across upload boundaries, and keeps an ended parent and its inheritance in view', async () => {
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId]
    );
    await connection.sql(
      SQL`UPDATE submission_feature SET parent_submission_feature_id = ${parentId} WHERE submission_feature_id = ${otherId}`
    );
    const search = new SearchFeatureService(connection);
    const external = await search.searchSubmissionUploadFeatures(submissionId, otherUploadId, {});
    expect(external.features[0]).to.include({ is_secured: false, provenance: null });
    await connection.sql(
      SQL`UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${parentId}`
    );
    // Upload-scoped reads show every feature of the upload whatever its lifecycle, so the ended parent is still listed
    // and its child still inherits the parent's review security.
    const result = await search.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {});
    expect(result.features.map((row) => row.submission_feature_id)).to.eql([parentId, childId]);
    expect(result.features.map((row) => row.provenance)).to.eql(['direct', 'inherited']);
    expect(result.features.map((row) => row.is_secured)).to.eql([true, true]);
  });

  it('searches mixed-type unpublished upload features with matching counts and stable cursors, including secured features', async () => {
    await connection.sql(SQL`UPDATE submission_feature SET feature_type_id = (
      SELECT feature_type_id FROM feature_type WHERE name <> 'survey' AND record_end_date IS NULL LIMIT 1
    ) WHERE submission_feature_id = ${childId}`);

    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId]
    );
    const searchFeatureService = new SearchFeatureService(connection);
    const first = await searchFeatureService.searchSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      {},
      {
        limit: 1,
        sort: 'submission_feature_id',
        order: 'asc'
      }
    );
    expect(first.features[0]).to.include({
      submission_feature_id: parentId,
      parent_submission_feature_id: null,
      provenance: 'direct',
      is_secured: true
    });
    const second = await searchFeatureService.searchSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      {},
      {
        limit: 1,
        sort: 'submission_feature_id',
        order: 'asc',
        boundary: decodeSearchFeatureCursor(first.pagination.next_cursor!)
      }
    );
    expect(first).to.have.all.keys('features', 'pagination');
    expect(second.features[0].feature_type_id).not.equal(first.features[0].feature_type_id);
    expect(second.features[0]).to.include({
      submission_feature_id: childId,
      parent_submission_feature_id: parentId,
      provenance: 'inherited',
      is_secured: true
    });
    const previous = await searchFeatureService.searchSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      {},
      {
        limit: 1,
        sort: 'submission_feature_id',
        order: 'asc',
        boundary: decodeSearchFeatureCursor(second.pagination.previous_cursor!)
      }
    );
    expect(previous.features[0].submission_feature_id).to.equal(parentId);
    expect(await searchFeatureService.countSubmissionUploadFeatures(submissionId, submissionUploadId, {})).to.equal(2);
  });
  it('matches published mixed-edge expression reach without inheriting security through references', async () => {
    const featureType = await connection.sql(
      SQL`SELECT feature_type_id, name FROM feature_type WHERE name <> 'survey' AND record_end_date IS NULL LIMIT 1`
    );
    await connection.sql(
      SQL`UPDATE submission_feature SET feature_type_id = ${featureType.rows[0].feature_type_id} WHERE submission_feature_id = ${childId}`
    );
    const evidenceId = await insertFeature(submissionUploadId);
    const bridgeId = await insertFeature(submissionUploadId, evidenceId);
    const properties = await connection.sql(SQL`
      INSERT INTO feature_property (name, display_name, feature_property_type_id)
      SELECT gen_random_uuid()::text, 'Review relationship test', feature_property_type_id
      FROM feature_property_type WHERE name IN ('string', 'feature')
      RETURNING feature_property_id, feature_property_type_id
    `);
    const typedProperties = await connection.sql(SQL`
      SELECT fp.feature_property_id, fpt.name
      FROM feature_property fp
      JOIN feature_property_type fpt USING (feature_property_type_id)
      WHERE fp.feature_property_id = ANY(${properties.rows.map((row) => row.feature_property_id)}::integer[])
    `);
    const stringProperty = typedProperties.rows.find((row) => row.name === 'string')!;
    const referenceProperty = typedProperties.rows.find((row) => row.name === 'feature')!;
    const stringAssignmentId = await assignPropertyToSurvey(stringProperty.feature_property_id);
    const referenceAssignmentId = await assignPropertyToSurvey(referenceProperty.feature_property_id);
    await connection.sql(SQL`INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${evidenceId}, ${stringAssignmentId}, 'match')`);
    await connection.sql(SQL`INSERT INTO submission_feature_property_feature (submission_feature_id, blueprint_feature_type_property_id, referenced_submission_feature_id)
      VALUES (${parentId}, ${referenceAssignmentId}, ${bridgeId})`);
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [evidenceId]
    );
    const expression = {
      type: 'expression' as const,
      operator: 'AND' as const,
      clauses: [
        {
          type: 'predicate' as const,
          feature_property_id: stringProperty.feature_property_id,
          blueprint_feature_type_property_id: null,
          operator: 'Equals' as const,
          value: 'match'
        }
      ]
    };
    const search = new SearchFeatureService(connection);
    const pending = await search.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {
      expression: expression
    });
    const pendingChild = pending.features.find((row) => row.submission_feature_id === childId);
    expect(pendingChild).to.include({ is_secured: false, provenance: null });
    const closureBefore = await connection.sql(
      SQL`SELECT * FROM submission_feature_closure WHERE source_submission_feature_id = ${childId}`
    );
    expect(closureBefore.rows).to.eql([]);

    await publishUpload();
    const published = await search.searchFeaturesByExpressionTree(
      featureType.rows[0].name,
      expression,
      undefined,
      { type: 'unrestricted' },
      { submissionUploadIds: [submissionUploadId] }
    );
    expect(published.map((row) => row.submission_feature_id)).to.eql([childId]);
    const reach = await connection.sql(
      SQL`SELECT is_ancestor FROM submission_feature_closure WHERE source_submission_feature_id = ${childId} AND target_submission_feature_id = ${evidenceId}`
    );
    expect(reach.rows).to.eql([{ is_ancestor: false }]);
  });

  it('applies the same expression and upload filters to results and counts', async () => {
    const property = await connection.sql(SQL`
      INSERT INTO feature_property (name, display_name, feature_property_type_id)
      VALUES (gen_random_uuid()::text, 'Security test value', (SELECT feature_property_type_id FROM feature_property_type WHERE name = 'string'))
      RETURNING feature_property_id;
    `);
    const featurePropertyId = property.rows[0].feature_property_id;
    const assignmentId = await assignPropertyToSurvey(featurePropertyId);
    for (const id of [parentId, otherId]) {
      await connection.sql(SQL`INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (${id}, ${assignmentId}, 'match')`);
    }
    const expression = {
      type: 'expression' as const,
      operator: 'AND' as const,
      clauses: [
        {
          type: 'predicate' as const,
          feature_property_id: featurePropertyId,
          blueprint_feature_type_property_id: null,
          operator: 'Equals' as const,
          value: 'match'
        }
      ]
    };
    const searchFeatureService = new SearchFeatureService(connection);
    const result = await searchFeatureService.searchSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      { expression },
      { limit: 10, sort: 'submission_feature_id', order: 'asc' }
    );
    expect(result.features.map((row) => row.submission_feature_id)).to.eql([parentId]);
    expect(
      await searchFeatureService.countSubmissionUploadFeatures(submissionId, submissionUploadId, {
        expression: expression
      })
    ).to.equal(1);
    await connection.sql(SQL`UPDATE submission_feature SET feature_type_id = (
      SELECT feature_type_id FROM feature_type WHERE name <> 'survey' AND record_end_date IS NULL LIMIT 1
    ) WHERE submission_feature_id = ${childId}`);
    // Administrative evidence must remain visible even when directly secured.
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId]
    );
    const related = await searchFeatureService.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {
      expression: expression
    });
    expect(related.features.map((row) => row.submission_feature_id).sort((a, b) => a - b)).to.eql(
      [parentId, childId].sort((a, b) => a - b)
    );
    expect(
      await searchFeatureService.countSubmissionUploadFeatures(submissionId, submissionUploadId, {
        expression: expression
      })
    ).to.equal(2);

    await connection.sql(
      SQL`UPDATE blueprint_feature_type_property SET allow_multiple = true WHERE blueprint_feature_type_property_id = ${assignmentId}`
    );
    await connection.sql(SQL`INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${parentId}, ${assignmentId}, 'second')`);
    const multiValueExpression = {
      ...expression,
      clauses: [...expression.clauses, { ...expression.clauses[0], value: 'second' }]
    };
    const multiValue = await searchFeatureService.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {
      expression: multiValueExpression
    });
    expect(multiValue.features.map((row) => row.submission_feature_id)).to.have.members([parentId, childId]);
    const nestedExpression = {
      ...expression,
      clauses: [
        multiValueExpression,
        {
          type: 'expression' as const,
          operator: 'OR' as const,
          clauses: [
            { ...expression.clauses[0], value: 'absent' },
            { ...expression.clauses[0], operator: 'Contains' as const, value: 'mat' }
          ]
        }
      ]
    };
    const nested = await searchFeatureService.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {
      expression: nestedExpression
    });
    expect(nested.features.map((row) => row.submission_feature_id)).to.have.members([parentId, childId]);
    expect(
      await searchFeatureService.countSubmissionUploadFeatures(submissionId, submissionUploadId, {
        expression: nestedExpression
      })
    ).to.equal(2);

    // Cross-upload property evidence cannot satisfy an upload-local expression.
    await connection.sql(
      SQL`UPDATE submission_feature SET parent_submission_feature_id = ${otherId} WHERE submission_feature_id = ${childId}`
    );
    const isolated = await searchFeatureService.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {
      expression: expression
    });
    expect(isolated.features.map((row) => row.submission_feature_id)).to.eql([parentId]);
    expect(
      await searchFeatureService.countSubmissionUploadFeatures(submissionId, submissionUploadId, {
        expression: expression
      })
    ).to.equal(1);
  });
  it('returns no results, count, or inaccessible-security indicator for mismatched submission/upload filters', async () => {
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      []
    );
    const otherSubmissionId = await createTestSubmission(connection);
    const filters = { submissionIds: [otherSubmissionId], submissionUploadIds: [submissionUploadId] };
    const searchFeatureService = new SearchFeatureService(connection);
    const result = await searchFeatureService.searchSubmissionUploadFeatures(
      otherSubmissionId,
      submissionUploadId,
      {},
      { limit: 10, sort: 'submission_feature_id', order: 'asc' }
    );
    expect(result.features).to.eql([]);
    expect(result).not.to.have.property('has_inaccessible_secured_features');
    expect(result).not.to.have.property('properties');
    expect(
      await searchFeatureService.countSubmissionUploadFeatures(otherSubmissionId, submissionUploadId, {})
    ).to.equal(0);
    const searchFeatureRepository = new SearchFeatureRepository(connection);
    expect(
      await searchFeatureRepository.hasInaccessibleSecuredFeaturesByExpressionTree(
        'survey',
        null,
        { type: 'anonymous' },
        filters
      )
    ).to.equal(false);
  });
  for (const sort of ['submission_feature_id', 'create_date'] as const) {
    for (const order of ['asc', 'desc'] as const) {
      it(`paginates ${sort} ${order} without gaps in either direction`, async () => {
        const third = await insertFeature(submissionUploadId);
        const expected = [parentId, childId, third];
        if (order === 'desc') {
          expected.reverse();
        }
        const search = new SearchFeatureService(connection);
        const options = { limit: 1, sort, order };
        const first = await search.searchSubmissionUploadFeatures(submissionId, submissionUploadId, {}, options);
        const second = await search.searchSubmissionUploadFeatures(
          submissionId,
          submissionUploadId,
          {},
          {
            ...options,
            boundary: decodeSearchFeatureCursor(first.pagination.next_cursor!)
          }
        );
        const last = await search.searchSubmissionUploadFeatures(
          submissionId,
          submissionUploadId,
          {},
          {
            ...options,
            boundary: decodeSearchFeatureCursor(second.pagination.next_cursor!)
          }
        );
        expect(
          [...first.features, ...second.features, ...last.features].map((row) => row.submission_feature_id)
        ).to.eql(expected);
        expect(last.pagination.next_cursor).to.be.null;
        const previous = await search.searchSubmissionUploadFeatures(
          submissionId,
          submissionUploadId,
          {},
          {
            ...options,
            boundary: decodeSearchFeatureCursor(last.pagination.previous_cursor!)
          }
        );
        const start = await search.searchSubmissionUploadFeatures(
          submissionId,
          submissionUploadId,
          {},
          {
            ...options,
            boundary: decodeSearchFeatureCursor(previous.pagination.previous_cursor!)
          }
        );
        expect(previous.features[0].submission_feature_id).to.equal(expected[1]);
        expect(start.features[0].submission_feature_id).to.equal(expected[0]);
        expect(start.pagination.previous_cursor).to.be.null;
      });
    }
  }

  it('allows manual assignments when rule and category descriptions are null', async () => {
    await connection.sql(
      SQL`UPDATE security_rule SET description = NULL, is_active = false WHERE security_rule_id = ${securityRuleId}`
    );
    await connection.sql(
      SQL`UPDATE security_category SET description = NULL WHERE security_category_id = (SELECT security_category_id FROM security_rule WHERE security_rule_id = ${securityRuleId})`
    );
    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [childId]
    );
    const assignments = await getActiveSecurityAssignments(connection, [childId]);
    expect(assignments).to.have.length(1);
    expect(assignments[0]).to.include({ security_rule_id: securityRuleId, submission_upload_review_id: reviewA });
  });

  it('rejects missing or ended rules and ended categories for every assignment scope', async () => {
    await connection.sql(
      SQL`UPDATE security_category SET record_end_date = now() WHERE security_category_id = (SELECT security_category_id FROM security_rule WHERE security_rule_id = ${securityRuleId})`
    );
    await connection.sql(
      SQL`UPDATE security_rule SET record_end_date = now() WHERE security_rule_id = ${secondRuleId}`
    );
    const expression = await assignmentExpression();
    for (const ruleId of [securityRuleId, secondRuleId, 2147483647]) {
      for (const scope of ['selection', 'expression', 'upload'] as const) {
        const featureIds = scope === 'selection' ? [parentId] : [];
        let error: unknown;
        try {
          await service.insertSubmissionUploadReviewSecurityRuleAssignments(
            submissionId,
            submissionUploadId,
            reviewA,
            ruleId,
            featureIds,
            scope === 'expression' ? expression : undefined
          );
        } catch (error_) {
          error = error_;
        }
        expect(error).to.be.instanceOf(ApiValidationError);
      }
    }
    expect(await getActiveSecurityAssignments(connection, [parentId, childId])).to.eql([]);
  });

  // AC2
  it('adding a rule assignment and then removing it each publish one bitmap refresh job, carrying the submission, per team-linked scope matching it', async () => {
    // Team-linked wildcard scopes already in the database match every submission. End every live
    // team link (rolled back with the test) so that exactly the two scopes below match this one.
    await connection.sql(SQL`UPDATE team_policy SET record_end_date = now() WHERE record_end_date IS NULL`);
    const securityScopeIds: string[] = [];
    for (const urn of [`urn:${submissionId}:*:*`, 'urn:*:*:*']) {
      const policyId = await createPolicy(connection, `Bitmap refresh policy ${urn} for ${submissionId}`);
      const statementId = await createPolicyStatement(connection, policyId, urn);
      const teamId = await createTeam(connection, `Bitmap refresh team ${urn} for ${submissionId}`);
      await createTeamPolicy(connection, teamId, policyId);
      const scope = await connection.sql(
        SQL`SELECT security_scope_id FROM policy_statement WHERE policy_statement_id = ${statementId}`
      );
      securityScopeIds.push(scope.rows[0].security_scope_id);
    }
    const expected = securityScopeIds.map((securityScopeId) => ({ securityScopeId, submissionId }));
    publishBitmapJobStub.resetHistory();

    await service.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId]
    );
    expect(
      publishBitmapJobStub.getCalls().map((call) => call.args[1]),
      'bitmap jobs published by adding the rule assignment'
    ).to.have.deep.members(expected);

    publishBitmapJobStub.resetHistory();
    await service.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      submissionUploadId,
      reviewA,
      securityRuleId,
      [parentId]
    );
    expect(
      publishBitmapJobStub.getCalls().map((call) => call.args[1]),
      'bitmap jobs published by removing the rule assignment'
    ).to.have.deep.members(expected);
  });
});
