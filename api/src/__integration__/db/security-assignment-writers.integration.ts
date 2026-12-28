// Acceptance tests for SIMSBIOHUB-1223, AC9 and AC10: the writers of security rule assignments.
//
// - AC9: a user holding a scope on the feature type gains a newly secured feature once the scope's bitmap is
//   refreshed, and when the remove service returns, the stored scope bitmap no longer holds any feature of the
//   submission, with no refresh in between.
// - AC10: review add, remove and reset, automatic screening and the successor copy each apply their rules, as the
//   review lists and the search show, and each leaves the per-feature rows of `submission_feature_security` in
//   agreement with the assignment bitmaps of the upload it wrote. (As first written, AC10 asserted that no row was
//   added, changed or removed; this release still writes the rows, and removing that moves to SIMSBIOHUB-1269.)
//
// Every assignment is made through a service. Nothing here inserts into `submission_feature_security`.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { SearchFeatureSecurityContext } from '../../models/search';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadSecurityService } from '../../services/submission-upload-security-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createAssignedFeatureProperty, createTestUpload } from '../helpers/test-feature-property-helpers';
import { setupFullAccess } from '../helpers/test-rbac-helpers';
import { getSecurityAssignmentParityMismatches } from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** Every feature of the fixture is of this type, so one search covers them all and one scope URN names them. */
const FEATURE_TYPE = 'sample_site';

/** A security rule created by a test. `token` is part of its name and of no other rule's, for name searches. */
interface TestRule {
  securityRuleId: number;
  token: string;
}

const pagination = { page: 1, limit: 50 };

const ANONYMOUS: SearchFeatureSecurityContext = { type: 'anonymous' };
const UNRESTRICTED: SearchFeatureSecurityContext = { type: 'unrestricted' };

const ascending = (ids: number[]): number[] => [...ids].sort((a, b) => a - b);

describe('Security assignment writers (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let publishBitmapJobStub: sinon.SinonStub;
  let reviewSecurityService: SubmissionUploadReviewSecurityService;
  let featureSecurityService: SubmissionFeatureSecurityService;

  let submissionId: number;
  /** A published upload under a security review, with its closure built. */
  let uploadId: string;
  let reviewId: string;
  // parent > child, and a separate feature that nothing secures. All published, in the one upload.
  let parentId: number;
  let childId: number;
  let openId: number;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // Assignment changes queue scope bitmap refreshes; pg-boss is not running under make test-db.
    publishBitmapJobStub = sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();
    reviewSecurityService = new SubmissionUploadReviewSecurityService(connection);
    featureSecurityService = new SubmissionFeatureSecurityService(connection);

    submissionId = await createTestSubmission(connection);
    uploadId = await createTestUpload(connection, submissionId);
    reviewId = await insertReview(uploadId);

    parentId = await insertFeature(uploadId);
    childId = await insertFeature(uploadId, { parentId });
    openId = await insertFeature(uploadId);
    await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Fixtures ─────────────────────────────────────────────────────────

  /** Open an in-progress security review of one upload. */
  async function insertReview(submissionUploadId: string): Promise<string> {
    const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(submissionId, {
      submission_upload_id: submissionUploadId,
      name: `Assignment writers review ${randomUUID()}`,
      description: null,
      scope: SubmissionUploadReviewScope.SECURITY,
      status: SubmissionUploadReviewStatus.IN_PROGRESS,
      requested_by: null
    });

    return review.submission_upload_review_id;
  }

  /** Insert a published feature of the fixture submission into an upload. */
  async function insertFeature(submissionUploadId: string, options?: { parentId?: number }): Promise<number> {
    const result = await connection.sql(
      SQL`
        INSERT INTO submission_feature
          (submission_id, submission_upload_id, feature_type_id, source_id, parent_submission_feature_id, data,
           data_byte_size, record_effective_date)
        VALUES (
          ${submissionId},
          ${submissionUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = ${FEATURE_TYPE} AND record_end_date IS NULL),
          ${`assignment-writers-${randomUUID()}`},
          ${options?.parentId ?? null},
          '{}'::jsonb,
          2,
          now()
        )
        RETURNING submission_feature_id;
      `,
      z.object({ submission_feature_id: z.number() })
    );

    return result.rows[0].submission_feature_id;
  }

  /** Create an active security rule of this test's own, with no expression. */
  async function createRule(): Promise<TestRule> {
    const token = randomUUID();
    const result = await connection.sql(
      SQL`
        INSERT INTO security_rule (name, description, security_category_id, is_active)
        VALUES (
          ${`Assignment writers test ${token}`},
          'Assignment writers test rule',
          (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
          true
        )
        RETURNING security_rule_id;
      `,
      z.object({ security_rule_id: z.number() })
    );

    return { securityRuleId: result.rows[0].security_rule_id, token };
  }

  /** Create a signed-in user who belongs to no team. */
  async function createUser(): Promise<number> {
    const guid = `test-assignment-writers-${randomUUID()}`;
    const result = await connection.sql(
      SQL`
        INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, record_effective_date, create_user)
        SELECT user_identity_source_id, ${guid}, ${guid}, now(), ${connection.systemUserId()}
        FROM user_identity_source
        WHERE record_end_date IS NULL
        LIMIT 1
        RETURNING system_user_id;
      `,
      z.object({ system_user_id: z.number() })
    );

    return result.rows[0].system_user_id;
  }

  /** Add a rule to features of the reviewed upload, as the PUT handler does. */
  async function addRule(rule: TestRule, submissionFeatureIds: number[]): Promise<void> {
    await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      uploadId,
      reviewId,
      rule.securityRuleId,
      submissionFeatureIds
    );
  }

  // ── Readers ──────────────────────────────────────────────────────────

  /** Assert the per-feature rows and the assignment bitmaps of an upload name the same features, rules, sources and dates. */
  async function expectRowsAgreeWithBitmaps(submissionUploadId: string, step: string): Promise<void> {
    expect(
      await getSecurityAssignmentParityMismatches(connection, submissionUploadId),
      `submission_feature_security rows against the bitmaps ${step}`
    ).to.deep.equal([]);
  }

  /** Whether the review's selected-rules list reports the rule as applied to a selection of an upload's features. */
  async function appliedToSelection(
    rule: TestRule,
    submissionUploadId: string,
    submissionFeatureIds: number[]
  ): Promise<boolean> {
    const result = await featureSecurityService.getSubmissionFeatureSecuritySelectedRules(
      submissionId,
      submissionUploadId,
      { submissionFeatureIds, keyword: rule.token },
      pagination
    );
    const listed = result.rules.find((row) => row.security_rule_id === rule.securityRuleId);
    if (listed === undefined) {
      expect.fail('the selected-rules list did not include the rule the test created');
    }

    return listed.applied;
  }

  /** The rules the review's feature-rules list reports for one feature of an upload, with their provenance. */
  async function rulesOfFeature(
    submissionUploadId: string,
    submissionFeatureId: number
  ): Promise<{ security_rule_id: number; provenance: string | null }[]> {
    const result = await featureSecurityService.getSubmissionFeatureSecurityRules(
      submissionUploadId,
      [submissionFeatureId],
      {},
      pagination
    );

    return result.rules.map((row) => ({ security_rule_id: row.security_rule_id, provenance: row.provenance }));
  }

  /** The fixture features a caller's search returns, as `[submission_feature_id, is_secured]` pairs in id order. */
  async function search(caller: SearchFeatureSecurityContext): Promise<[number, boolean][]> {
    const page = await new SearchFeatureRepository(connection).searchFeaturesByExpressionTree(
      FEATURE_TYPE,
      null,
      undefined,
      caller,
      { submissionIds: [submissionId] }
    );

    return page
      .map((feature): [number, boolean] => [feature.submission_feature_id, feature.is_secured])
      .sort(([a], [b]) => a - b);
  }

  /** The ids a caller's search returns. */
  async function searchIds(caller: SearchFeatureSecurityContext): Promise<number[]> {
    return (await search(caller)).map(([submissionFeatureId]) => submissionFeatureId);
  }

  /** The ids of the fixture submission that the scope's stored bitmap holds, ascending. */
  async function scopeBitmapIdsOfSubmission(securityScopeId: string): Promise<number[]> {
    const result = await connection.sql(
      SQL`
        SELECT feature.submission_feature_id
        FROM security_scope scope
        JOIN submission_feature feature
          ON feature.submission_feature_id = ANY(rb_to_array(scope.feature_ids))
        WHERE scope.security_scope_id = ${securityScopeId}
          AND feature.submission_id = ${submissionId}
        ORDER BY feature.submission_feature_id;
      `,
      z.object({ submission_feature_id: z.number() })
    );

    return result.rows.map((row) => row.submission_feature_id);
  }

  /** Assert the parent is secured by the rule, the child inherits it, and the search shows both as secured. */
  async function expectParentSecured(rule: TestRule, step: string): Promise<void> {
    expect(await appliedToSelection(rule, uploadId, [parentId]), `rule applied to the parent, ${step}`).to.equal(true);
    expect(await rulesOfFeature(uploadId, parentId), `rules of the parent, ${step}`).to.deep.equal([
      { security_rule_id: rule.securityRuleId, provenance: 'direct' }
    ]);
    expect(await rulesOfFeature(uploadId, childId), `rules of the child, ${step}`).to.deep.equal([
      { security_rule_id: rule.securityRuleId, provenance: 'inherited' }
    ]);
    expect(await search(UNRESTRICTED), `unrestricted search, ${step}`).to.deep.equal([
      [parentId, true],
      [childId, true],
      [openId, false]
    ]);
    expect(await searchIds(ANONYMOUS), `anonymous search, ${step}`).to.deep.equal([openId]);
  }

  /** Assert no rule is on the parent or the child, and the search shows every feature to an anonymous caller. */
  async function expectNothingSecured(rule: TestRule, step: string): Promise<void> {
    expect(await appliedToSelection(rule, uploadId, [parentId]), `rule applied to the parent, ${step}`).to.equal(false);
    expect(await rulesOfFeature(uploadId, parentId), `rules of the parent, ${step}`).to.deep.equal([]);
    expect(await rulesOfFeature(uploadId, childId), `rules of the child, ${step}`).to.deep.equal([]);
    expect(await search(UNRESTRICTED), `unrestricted search, ${step}`).to.deep.equal([
      [parentId, false],
      [childId, false],
      [openId, false]
    ]);
    expect(await searchIds(ANONYMOUS), `anonymous search, ${step}`).to.deep.equal([parentId, childId, openId]);
  }

  // ── AC9 ──────────────────────────────────────────────────────────────

  describe('AC9 — scope refresh and revoke', () => {
    it('AC9 add, refresh, remove: the user finds the feature after the refresh, and the scope bitmap holds none of the submission when the remove returns', async () => {
      const rule = await createRule();
      const userId = await createUser();
      const user: SearchFeatureSecurityContext = { type: 'user', systemUserId: userId };
      const { scopeId } = await setupFullAccess(
        connection,
        new SecurityScopeRepository(connection),
        `urn:${submissionId}:${FEATURE_TYPE}:*`,
        userId,
        `assignment-writers-${randomUUID()}`
      );
      const scopeService = new SecurityScopeService(connection);
      const urn = await scopeService.resolveUrnForScope(scopeId);
      if (urn === null) {
        expect.fail(`fixture: scope ${scopeId} does not resolve to a URN`);
      }
      // Scopes of the seed data that match the submission are refreshed too; this is the one the user holds.
      const refreshJob = { securityScopeId: scopeId, submissionId };

      // Add: the parent and its child become secured, and a refresh of the user's scope is queued.
      publishBitmapJobStub.resetHistory();
      await addRule(rule, [parentId]);

      expect(await searchIds(ANONYMOUS), 'anonymous search after the add').to.deep.equal([openId]);
      expect(
        publishBitmapJobStub.getCalls().map((call) => call.args[1]),
        'scope bitmap refreshes queued by the add'
      ).to.deep.include(refreshJob);
      // The grant arrives with the refresh, not with the add.
      expect(await searchIds(user), "the user's search after the add, before the refresh").to.deep.equal([openId]);

      // The refresh, as the queued job runs it.
      await scopeService.refreshScopeFeatureBitmapForSubmission(scopeId, urn, submissionId);

      expect(await searchIds(user), "the user's search after the refresh").to.deep.equal([parentId, childId, openId]);
      expect(await scopeBitmapIdsOfSubmission(scopeId), 'scope bitmap after the refresh').to.deep.equal([
        parentId,
        childId
      ]);

      // Remove: the grant is revoked when the service returns. No refresh runs in between.
      publishBitmapJobStub.resetHistory();
      await reviewSecurityService.deleteSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        uploadId,
        reviewId,
        rule.securityRuleId,
        [parentId]
      );

      expect(await scopeBitmapIdsOfSubmission(scopeId), 'scope bitmap when the remove returns').to.deep.equal([]);
      expect(
        publishBitmapJobStub.getCalls().map((call) => call.args[1]),
        'scope bitmap refreshes queued by the remove'
      ).to.deep.include(refreshJob);
    });
  });

  // ── AC10 ─────────────────────────────────────────────────────────────

  describe('AC10 — writers keep the row table in agreement with the bitmaps', () => {
    it('AC10 review add: the rule is applied in the review lists and the search, and rows and bitmaps agree', async () => {
      const rule = await createRule();
      await expectNothingSecured(rule, 'before the add');

      await addRule(rule, [parentId]);

      await expectParentSecured(rule, 'after the add');
      await expectRowsAgreeWithBitmaps(uploadId, 'after the add');
    });

    it('AC10 review remove: the rule is no longer applied in the review lists and the search, and rows and bitmaps agree', async () => {
      const rule = await createRule();
      await addRule(rule, [parentId]);
      await expectParentSecured(rule, 'fixture, before the remove');

      await reviewSecurityService.deleteSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        uploadId,
        reviewId,
        rule.securityRuleId,
        [parentId]
      );

      await expectNothingSecured(rule, 'after the remove');
      await expectRowsAgreeWithBitmaps(uploadId, 'after the remove');
    });

    it('AC10 review reset: no rule is applied in the review lists and the search, and rows and bitmaps agree', async () => {
      const rule = await createRule();
      await addRule(rule, [parentId]);
      await expectParentSecured(rule, 'fixture, before the reset');

      await reviewSecurityService.deleteSubmissionUploadReviewSecurityAssignments(submissionId, uploadId, reviewId);

      await expectNothingSecured(rule, 'after the reset');
      await expectRowsAgreeWithBitmaps(uploadId, 'after the reset');
    });

    it('AC10 screening: the matching rule is applied in the review lists and the search, and rows and bitmaps agree', async () => {
      // Only this test's rule is screened; the seeded rules are deactivated for the transaction.
      await connection.sql(SQL`UPDATE security_rule SET is_active = false WHERE is_active;`);
      const rule = await createRule();
      // The rule's one expression matches a value held by the parent alone.
      const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'string', [
        FEATURE_TYPE
      ]);
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (${parentId}, ${assignments[FEATURE_TYPE]}, 'sensitive');
      `);
      const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: featurePropertyId,
            blueprint_feature_type_property_id: null,
            operator: 'Equals',
            value: 'sensitive'
          }
        ]
      });
      await connection.sql(SQL`
        INSERT INTO security_rule_expression (security_rule_id, expression_id)
        VALUES (${rule.securityRuleId}, ${expression_id}::uuid);
      `);
      await expectNothingSecured(rule, 'before screening');

      await new SubmissionUploadSecurityService(connection).screenSubmissionUpload(uploadId, submissionId, null);

      expect(await appliedToSelection(rule, uploadId, [parentId]), 'rule applied to the parent').to.equal(true);
      expect(await rulesOfFeature(uploadId, parentId), 'rules of the parent').to.deep.equal([
        { security_rule_id: rule.securityRuleId, provenance: 'direct' }
      ]);
      // The child is below the feature holding the value: it has the rule too, by a match of its own or by inheritance.
      expect(
        (await rulesOfFeature(uploadId, childId)).map((row) => row.security_rule_id),
        'rules of the child'
      ).to.deep.equal([rule.securityRuleId]);
      expect(await rulesOfFeature(uploadId, openId), 'rules of the unrelated feature').to.deep.equal([]);
      expect(await search(UNRESTRICTED), 'unrestricted search after screening').to.deep.equal([
        [parentId, true],
        [childId, true],
        [openId, false]
      ]);
      expect(await searchIds(ANONYMOUS), 'anonymous search after screening').to.deep.equal([openId]);
      await expectRowsAgreeWithBitmaps(uploadId, 'after screening');
    });

    it("AC10 successor copy: the predecessor's rule is applied to its successor in the review lists, and rows and bitmaps agree", async () => {
      const rule = await createRule();
      await addRule(rule, [parentId]);
      await expectParentSecured(rule, 'fixture, before the copy');
      // An unpublished successor of the parent and of the unsecured feature in a replacement upload, in the state
      // reconciliation leaves them.
      const successorUploadId = await createTestUpload(connection, submissionId);
      const successors = await connection.sql(
        SQL`
          INSERT INTO submission_feature
            (submission_id, submission_upload_id, feature_type_id, source_id, data, data_byte_size,
             record_effective_date, reconciliation, baseline_submission_feature_id)
          SELECT
            baseline.submission_id, ${successorUploadId}::uuid, baseline.feature_type_id, baseline.source_id,
            '{}'::jsonb, 2, NULL, 'modified', baseline.submission_feature_id
          FROM submission_feature baseline
          WHERE baseline.submission_feature_id = ANY(${[parentId, openId]}::integer[])
          RETURNING submission_feature_id, baseline_submission_feature_id;
        `,
        z.object({ submission_feature_id: z.number(), baseline_submission_feature_id: z.number() })
      );
      const successorOf = new Map(
        successors.rows.map((row) => [row.baseline_submission_feature_id, row.submission_feature_id])
      );
      const parentSuccessorId = successorOf.get(parentId);
      const openSuccessorId = successorOf.get(openId);
      if (parentSuccessorId === undefined || openSuccessorId === undefined) {
        expect.fail('fixture: a successor was not inserted for the parent and for the unsecured feature');
      }
      expect(
        await appliedToSelection(rule, successorUploadId, [parentSuccessorId]),
        "fixture: rule applied to the parent's successor before the copy"
      ).to.equal(false);

      await featureSecurityService.copySubmissionFeatureSecurityToSuccessors(
        submissionId,
        successorUploadId,
        'baseline'
      );

      expect(
        await appliedToSelection(rule, successorUploadId, [parentSuccessorId]),
        "rule applied to the parent's successor"
      ).to.equal(true);
      expect(
        await rulesOfFeature(successorUploadId, parentSuccessorId),
        "rules of the parent's successor"
      ).to.deep.equal([{ security_rule_id: rule.securityRuleId, provenance: 'direct' }]);
      expect(
        await rulesOfFeature(successorUploadId, openSuccessorId),
        "rules of the unsecured feature's successor"
      ).to.deep.equal([]);
      // The successor upload is not published, so the search still shows the predecessors, secured as before.
      expect(ascending(await searchIds(ANONYMOUS)), 'anonymous search after the copy').to.deep.equal([openId]);
      await expectRowsAgreeWithBitmaps(successorUploadId, 'of the replacement upload after the copy');
      await expectRowsAgreeWithBitmaps(uploadId, 'of the baseline upload after the copy');
    });
  });
});
