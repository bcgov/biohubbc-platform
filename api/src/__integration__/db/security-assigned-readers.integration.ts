// Acceptance tests for SIMSBIOHUB-1223, AC4 to AC7: the readers that report security without deciding access to a
// current feature return what they returned before, once nothing writes `submission_feature_security`.
//
// - AC4: the review lists of an upload (the applied state per rule, a feature's rules and the upload's feature
//   search), for an upload that is not approved yet and for a published one.
// - AC5 (superseded features only): the feature read and the access gate, for a superseded feature that is secured
//   itself and one secured through its historical parent.
// - AC6: the rule list's `feature_count` and the count the rule-delete guard reads.
// - AC7: a submission's security status on the submissions list and on the submission page.
//
// Features are secured the way the finished system secures them: in the assignment bitmap only, with no
// `submission_feature_security` row (`secureFeature(..., { row: false })`).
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
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { TeamAuthorizationRepository } from '../../repositories/authorization/team-authorization-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SECURITY_APPLIED_STATUS } from '../../repositories/security-repository';
import { SecurityRuleRepository } from '../../repositories/security-rule-repository';
import { SubmissionFeatureRepository } from '../../repositories/submission-feature-repository';
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';
import { SubmissionRepository } from '../../repositories/submission-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  computeClosureAndSecurityCoverage,
  recomputeSecurityCoverage,
  secureFeature,
  setupFullAccess
} from '../helpers/test-rbac-helpers';
import { getSecurityAssignmentBitmapRows, getSecurityCoverageRows } from '../helpers/test-security-assignment-helpers';
import { createTestFeature, createTestSubmission } from '../helpers/test-submission-helpers';

/** A security rule created by a test. `token` is part of its name and of no other rule's, for name searches. */
interface TestRule {
  securityRuleId: number;
  name: string;
  token: string;
}

/** One upload with a parent assigned a rule and its child assigned nothing. */
interface ReviewFixture {
  submissionId: number;
  uploadId: string;
  parent: number;
  child: number;
  rule: TestRule;
}

/** A superseded feature, its current successor and the rule that secures the superseded feature. */
interface SupersededFixture {
  submissionId: number;
  /** The superseded feature, of type `sample_site`. */
  superseded: number;
  /** The current feature that replaced it. Nothing secures it. */
  successor: number;
  rule: TestRule;
}

const pagination = { page: 1, limit: 50 };

const daysFromToday = (days: number): string =>
  new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

describe('Security assigned readers (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let userSequence = 0;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();

    // pg-boss is not running under make test-db; scope bitmaps are built directly by the rbac helpers.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Fixtures ─────────────────────────────────────────────────────────

  /**
   * Insert a feature under a given upload: published now, or not published yet (as the features of an upload under
   * review are). It has no closure rows until the closure is built.
   */
  async function insertFeature(
    featureType: string,
    submissionId: number,
    submissionUploadId: string,
    options?: { parentFeatureId?: number; published?: boolean }
  ): Promise<number> {
    const published = options?.published !== false;
    const result = await connection.sql(
      SQL`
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
          ${submissionUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = ${featureType} LIMIT 1),
          ${options?.parentFeatureId ?? null},
          '{}'::jsonb,
          500,
          CASE WHEN ${published}::boolean THEN now() END
        )
        RETURNING submission_feature_id;
      `,
      z.object({ submission_feature_id: z.number() })
    );

    return result.rows[0].submission_feature_id;
  }

  /** Create a security rule of this test's own, so each assignment of a test has its own bitmap rows. */
  async function createSecurityRule(): Promise<TestRule> {
    const token = randomUUID();
    const result = await connection.sql(
      SQL`
        INSERT INTO security_rule (name, description, security_category_id, is_active)
        VALUES (
          ${`Assigned readers test ${token}`},
          'Assigned readers test rule',
          (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
          true
        )
        RETURNING security_rule_id, name;
      `,
      z.object({ security_rule_id: z.number(), name: z.string() })
    );

    return { securityRuleId: result.rows[0].security_rule_id, name: result.rows[0].name, token };
  }

  /** Create a signed-in user who belongs to no team, and so holds no grant. */
  async function createUserWithoutGrant(): Promise<number> {
    const apiUserId = connection.systemUserId();
    const guid = `test-assigned-readers-${Date.now()}-${++userSequence}`;
    const result = await connection.sql(
      SQL`
        INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, record_effective_date, create_user)
        SELECT user_identity_source_id, ${guid}, ${guid}, now(), ${apiUserId}
        FROM user_identity_source
        WHERE record_end_date IS NULL
        LIMIT 1
        RETURNING system_user_id;
      `,
      z.object({ system_user_id: z.number() })
    );

    return result.rows[0].system_user_id;
  }

  /** Create a signed-in user holding a scope over the submission's `sample_site` features. */
  async function createUserWithSampleSiteGrant(submissionId: number): Promise<number> {
    const userId = await createUserWithoutGrant();
    await setupFullAccess(
      connection,
      new SecurityScopeRepository(connection),
      `urn:${submissionId}:sample_site:*`,
      userId,
      `assigned-readers-${randomUUID()}`
    );

    return userId;
  }

  /** Whether any closure row has the feature as its source. */
  async function isClosureSource(featureId: number): Promise<boolean> {
    const result = await connection.sql(
      SQL`
        SELECT count(*)::integer AS total
        FROM submission_feature_closure
        WHERE source_submission_feature_id = ${featureId};
      `,
      z.object({ total: z.number() })
    );

    return result.rows[0].total > 0;
  }

  /** The ids every assignment row of a submission holds for a rule: assigned, and covered. */
  async function bitmapsOfRule(
    submissionId: number,
    uploadIds: string[],
    securityRuleId: number
  ): Promise<{ assigned: number[]; coverage: number[] }> {
    const assigned: number[] = [];
    for (const uploadId of uploadIds) {
      const rows = await getSecurityAssignmentBitmapRows(connection, uploadId);
      assigned.push(...rows.filter((row) => row.security_rule_id === securityRuleId).flatMap((row) => row.feature_ids));
    }

    const coverage = (await getSecurityCoverageRows(connection, submissionId))
      .filter((row) => row.security_rule_id === securityRuleId)
      .flatMap((row) => row.coverage_feature_ids);

    return { assigned, coverage };
  }

  /**
   * A superseded `sample_site` feature that is assigned a rule itself, and its current successor in a later upload.
   * The rule is assigned while the feature is current; superseding it and rebuilding the closure then leaves it in the
   * assigned bitmap and out of every coverage, which holds current features only.
   */
  async function seedSupersededSecuredDirectly(): Promise<SupersededFixture> {
    const submissionId = await createTestSubmission(connection);
    const historicalUploadId = await createTestUpload(connection, submissionId);
    const superseded = await insertFeature('sample_site', submissionId, historicalUploadId);
    const rule = await createSecurityRule();

    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(historicalUploadId);
    await secureFeature(connection, superseded, { row: false, securityRuleId: rule.securityRuleId });

    const currentUploadId = await createTestUpload(connection, submissionId);
    const successor = await insertFeature('sample_site', submissionId, currentUploadId);
    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${successor},
          record_end_date = clock_timestamp()
      WHERE submission_feature_id = ${superseded};
    `);
    await computeClosureAndSecurityCoverage(connection, currentUploadId);

    const bitmaps = await bitmapsOfRule(submissionId, [historicalUploadId, currentUploadId], rule.securityRuleId);
    expect(bitmaps.assigned, 'fixture: the superseded feature is the only one assigned the rule').to.deep.equal([
      superseded
    ]);
    expect(bitmaps.coverage, 'fixture: no coverage holds the superseded feature').to.deep.equal([]);
    expect(await isClosureSource(superseded), 'fixture: the superseded feature is not a closure source').to.equal(
      false
    );

    return { submissionId, superseded, successor, rule };
  }

  /**
   * A superseded `sample_site` feature whose stored parent, a current `survey`, is assigned a rule; the successor has
   * no parent. The superseded feature is in no bitmap at all: only its stored parent link reaches the rule.
   */
  async function seedSupersededSecuredThroughParent(): Promise<SupersededFixture & { historicalParent: number }> {
    const submissionId = await createTestSubmission(connection);
    const historicalUploadId = await createTestUpload(connection, submissionId);
    const historicalParent = await insertFeature('survey', submissionId, historicalUploadId);
    const superseded = await insertFeature('sample_site', submissionId, historicalUploadId, {
      parentFeatureId: historicalParent
    });
    const rule = await createSecurityRule();

    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(historicalUploadId);
    await secureFeature(connection, historicalParent, { row: false, securityRuleId: rule.securityRuleId });

    const currentUploadId = await createTestUpload(connection, submissionId);
    const successor = await insertFeature('sample_site', submissionId, currentUploadId);
    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${successor},
          record_end_date = clock_timestamp()
      WHERE submission_feature_id = ${superseded};
    `);
    await computeClosureAndSecurityCoverage(connection, currentUploadId);

    const bitmaps = await bitmapsOfRule(submissionId, [historicalUploadId, currentUploadId], rule.securityRuleId);
    expect(bitmaps.assigned, 'fixture: the historical parent is the only one assigned the rule').to.deep.equal([
      historicalParent
    ]);
    expect(bitmaps.coverage, 'fixture: coverage holds the parent only').to.deep.equal([historicalParent]);
    expect(await isClosureSource(superseded), 'fixture: the superseded feature is not a closure source').to.equal(
      false
    );

    return { submissionId, superseded, successor, rule, historicalParent };
  }

  // ── AC4: review lists ────────────────────────────────────────────────

  describe('AC4 — review lists unchanged', () => {
    /**
     * One upload of two `survey` features, a parent assigned a rule and its child assigned nothing. Unapproved: the
     * features are not published and have no closure rows, as while the upload is under review. Published: they are
     * published and the closure is built before the rule is assigned.
     */
    async function seedReviewUpload(state: 'unapproved' | 'published'): Promise<ReviewFixture> {
      const published = state === 'published';
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const parent = await insertFeature('survey', submissionId, uploadId, { published });
      const child = await insertFeature('survey', submissionId, uploadId, { parentFeatureId: parent, published });
      const rule = await createSecurityRule();

      if (published) {
        await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
      }
      await secureFeature(connection, parent, { row: false, securityRuleId: rule.securityRuleId });

      const bitmaps = await bitmapsOfRule(submissionId, [uploadId], rule.securityRuleId);
      expect(bitmaps.assigned, 'fixture: the parent is the only feature assigned the rule').to.deep.equal([parent]);
      expect(await isClosureSource(parent), 'fixture: closure rows exist only for the published upload').to.equal(
        published
      );

      return { submissionId, uploadId, parent, child, rule };
    }

    /** Whether the selected-rules reader reports the fixture's rule as applied to a selection of features. */
    async function appliedToSelection(fixture: ReviewFixture, submissionFeatureIds: number[]): Promise<boolean> {
      const result = await new SubmissionFeatureSecurityRepository(
        connection
      ).getSubmissionFeatureSecuritySelectedRules(
        fixture.submissionId,
        fixture.uploadId,
        { submissionFeatureIds, keyword: fixture.rule.token },
        pagination
      );
      const rule = result.rules.find((row) => row.security_rule_id === fixture.rule.securityRuleId);
      if (rule === undefined) {
        expect.fail('the selected-rules reader did not list the rule the fixture created');
      }

      return rule.applied;
    }

    /** The rules the feature-rules reader reports for one feature, as `[security_rule_id, provenance]` pairs. */
    async function rulesOfFeature(
      fixture: ReviewFixture,
      featureId: number
    ): Promise<{ security_rule_id: number; provenance: string | null }[]> {
      const result = await new SubmissionFeatureSecurityRepository(connection).getSubmissionFeatureSecurityRules(
        fixture.uploadId,
        [featureId],
        {},
        pagination
      );
      expect(result.total, 'total matches the rules returned').to.equal(result.rules.length);

      return result.rules.map((row) => ({ security_rule_id: row.security_rule_id, provenance: row.provenance }));
    }

    /** The upload's feature search, as the review screen lists it, keyed by feature id. */
    async function uploadSearchById(
      fixture: ReviewFixture
    ): Promise<Map<number, { is_secured: boolean; provenance: string | null }>> {
      const page = await new SearchFeatureRepository(connection).searchSubmissionUploadFeatures(
        fixture.submissionId,
        fixture.uploadId,
        {},
        { limit: 10, sort: 'submission_feature_id', order: 'asc' }
      );

      return new Map(
        page.map((row) => [row.submission_feature_id, { is_secured: row.is_secured, provenance: row.provenance }])
      );
    }

    for (const state of ['unapproved', 'published'] as const) {
      const upload = state === 'unapproved' ? 'an unapproved upload' : 'a published upload';

      it(`AC4 selected rules, ${upload}: the rule is applied to a selection of the parent`, async () => {
        const fixture = await seedReviewUpload(state);

        expect(await appliedToSelection(fixture, [fixture.parent])).to.equal(true);
      });

      it(`AC4 selected rules, ${upload}: the rule is not applied to a selection of the child, which only inherits it`, async () => {
        const fixture = await seedReviewUpload(state);

        expect(await appliedToSelection(fixture, [fixture.child])).to.equal(false);
      });

      it(`AC4 selected rules, ${upload}: the rule is not applied to a selection of both the parent and the child`, async () => {
        const fixture = await seedReviewUpload(state);

        expect(await appliedToSelection(fixture, [fixture.parent, fixture.child])).to.equal(false);
      });

      it(`AC4 feature rules, ${upload}: the parent has the rule, provenance direct`, async () => {
        const fixture = await seedReviewUpload(state);

        expect(await rulesOfFeature(fixture, fixture.parent)).to.deep.equal([
          { security_rule_id: fixture.rule.securityRuleId, provenance: 'direct' }
        ]);
      });

      it(`AC4 feature rules, ${upload}: the child has the rule, provenance inherited`, async () => {
        const fixture = await seedReviewUpload(state);

        expect(await rulesOfFeature(fixture, fixture.child)).to.deep.equal([
          { security_rule_id: fixture.rule.securityRuleId, provenance: 'inherited' }
        ]);
      });

      it(`AC4 upload search, ${upload}: the parent is secured, provenance direct`, async () => {
        const fixture = await seedReviewUpload(state);
        const rows = await uploadSearchById(fixture);

        expect([...rows.keys()], 'features listed').to.deep.equal([fixture.parent, fixture.child]);
        expect(rows.get(fixture.parent)).to.deep.equal({ is_secured: true, provenance: 'direct' });
      });

      it(`AC4 upload search, ${upload}: the child is secured, provenance inherited`, async () => {
        const fixture = await seedReviewUpload(state);
        const rows = await uploadSearchById(fixture);

        expect([...rows.keys()], 'features listed').to.deep.equal([fixture.parent, fixture.child]);
        expect(rows.get(fixture.child)).to.deep.equal({ is_secured: true, provenance: 'inherited' });
      });
    }
  });

  // ── AC5: superseded features ─────────────────────────────────────────

  describe('AC5 — a superseded feature that is secured stays secured and hidden', () => {
    const cases: { label: string; seed: () => Promise<SupersededFixture> }[] = [
      { label: 'a superseded feature assigned a rule itself', seed: seedSupersededSecuredDirectly },
      {
        label: 'a superseded feature under a historical parent assigned a rule',
        seed: seedSupersededSecuredThroughParent
      }
    ];

    for (const { label, seed } of cases) {
      it(`AC5 feature read, ${label}: secured, with the rule's name as its reason`, async () => {
        const fixture = await seed();

        const feature = await new SubmissionFeatureRepository(connection).getSubmissionFeatureById(fixture.superseded);

        expect(feature.submission_feature_id).to.equal(fixture.superseded);
        expect(feature.secured, 'secured').to.equal(true);
        expect(feature.security_reasons, 'security_reasons').to.deep.equal([fixture.rule.name]);
      });

      it(`AC5 access gate, ${label}: refused to an anonymous caller`, async () => {
        const fixture = await seed();
        const repository = new TeamAuthorizationRepository(connection);

        expect(await repository.isSubmissionFeatureAccessibleToUser(null, fixture.superseded)).to.equal(false);
        // The successor is unsecured and open, so the refusal comes from the superseded feature's own security.
        expect(
          await repository.isSubmissionFeatureAccessibleToUser(null, fixture.successor),
          'the unsecured successor'
        ).to.equal(true);
      });

      it(`AC5 access gate, ${label}: refused to a signed-in user without a grant`, async () => {
        const fixture = await seed();
        const userId = await createUserWithoutGrant();
        const repository = new TeamAuthorizationRepository(connection);

        expect(await repository.isSubmissionFeatureAccessibleToUser(userId, fixture.superseded)).to.equal(false);
        expect(
          await repository.isSubmissionFeatureAccessibleToUser(userId, fixture.successor),
          'the unsecured successor'
        ).to.equal(true);
      });

      it(`AC5 access gate, ${label}: not refused to a user holding a scope over its feature type`, async () => {
        const fixture = await seed();
        const userId = await createUserWithSampleSiteGrant(fixture.submissionId);

        expect(
          await new TeamAuthorizationRepository(connection).isSubmissionFeatureAccessibleToUser(
            userId,
            fixture.superseded
          )
        ).to.equal(true);
      });
    }
  });

  // ── AC6: rule count and delete guard ─────────────────────────────────

  describe('AC6 — rule count and delete guard', () => {
    /** The rule list's row for one rule, found by the token in its name. */
    async function featureCountOf(rule: TestRule): Promise<number> {
      const rules = await new SecurityRuleRepository(connection).getSecurityRulesWithFeatureCount(
        { search: rule.token },
        { page: 1, limit: 10 }
      );
      const row = rules.find((candidate) => candidate.security_rule_id === rule.securityRuleId);
      if (row === undefined) {
        expect.fail('the rule list did not return the rule the fixture created');
      }

      return row.feature_count;
    }

    /**
     * One rule on three published features of one upload, under two sources: two features with no source, and a
     * third under a security review. A child of the first feature is assigned nothing.
     *
     * The review-sourced row is written directly: `secureFeature` only writes rows with no source.
     */
    async function seedRuleOnThreeFeaturesAcrossTwoSources(): Promise<TestRule> {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const first = await insertFeature('survey', submissionId, uploadId);
      await insertFeature('survey', submissionId, uploadId, { parentFeatureId: first });
      const second = await insertFeature('survey', submissionId, uploadId);
      const third = await insertFeature('survey', submissionId, uploadId);
      const rule = await createSecurityRule();

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
      await secureFeature(connection, first, { row: false, securityRuleId: rule.securityRuleId });
      await secureFeature(connection, second, { row: false, securityRuleId: rule.securityRuleId });

      const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(submissionId, {
        submission_upload_id: uploadId,
        name: 'Assigned readers test review',
        description: null,
        scope: SubmissionUploadReviewScope.SECURITY,
        status: SubmissionUploadReviewStatus.IN_PROGRESS,
        requested_by: null
      });
      await connection.sql(SQL`
        INSERT INTO submission_upload_security_assignment (
          submission_upload_id,
          security_rule_id,
          submission_upload_review_id,
          assigned_feature_ids,
          coverage_feature_ids,
          record_effective_date
        )
        VALUES (
          ${uploadId}::uuid,
          ${rule.securityRuleId},
          ${review.submission_upload_review_id}::uuid,
          rb_build(ARRAY[${third}::integer]),
          -- Empty until the recompute below.
          rb_build('{}'::integer[]),
          now()
        );
      `);
      await recomputeSecurityCoverage(connection, submissionId);

      const rows = (await getSecurityAssignmentBitmapRows(connection, uploadId)).filter(
        (row) => row.security_rule_id === rule.securityRuleId
      );
      expect(
        rows.map((row) => ({ underReview: row.submission_upload_review_id !== null, feature_ids: row.feature_ids })),
        'fixture: two assignment rows of the rule, one per source'
      ).to.have.deep.members([
        { underReview: false, feature_ids: [first, second].sort((a, b) => a - b) },
        { underReview: true, feature_ids: [third] }
      ]);

      return rule;
    }

    /** A rule assigned only to a feature of an upload that is not published. */
    async function seedRuleOnUnpublishedUpload(): Promise<TestRule> {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const feature = await insertFeature('survey', submissionId, uploadId, { published: false });
      const rule = await createSecurityRule();

      await secureFeature(connection, feature, { row: false, securityRuleId: rule.securityRuleId });

      const bitmaps = await bitmapsOfRule(submissionId, [uploadId], rule.securityRuleId);
      expect(bitmaps.assigned, 'fixture: the unpublished feature is assigned the rule').to.deep.equal([feature]);

      return rule;
    }

    /** A rule whose only assignment takes effect in thirty days, on a published feature. */
    async function seedRuleFutureDated(): Promise<TestRule> {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const feature = await insertFeature('survey', submissionId, uploadId);
      const rule = await createSecurityRule();

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
      await secureFeature(connection, feature, {
        row: false,
        securityRuleId: rule.securityRuleId,
        recordEffectiveDate: daysFromToday(30)
      });

      const bitmaps = await bitmapsOfRule(submissionId, [uploadId], rule.securityRuleId);
      expect(bitmaps.assigned, 'fixture: the feature is assigned the rule').to.deep.equal([feature]);

      return rule;
    }

    it('AC6 rule list: a rule on three features across two sources has feature_count 3', async () => {
      const rule = await seedRuleOnThreeFeaturesAcrossTwoSources();

      expect(await featureCountOf(rule)).to.equal(3);
    });

    it('AC6 rule list: a rule assigned to no feature has feature_count 0', async () => {
      const rule = await createSecurityRule();

      expect(await featureCountOf(rule)).to.equal(0);
    });

    it('AC6 delete guard: the count is above zero for a rule on three features across two sources', async () => {
      const rule = await seedRuleOnThreeFeaturesAcrossTwoSources();

      expect(
        await new SecurityRuleRepository(connection).getActiveAppliedFeatureCount(rule.securityRuleId)
      ).to.be.greaterThan(0);
    });

    it('AC6 delete guard: the count is above zero for a rule only on an unpublished upload', async () => {
      const rule = await seedRuleOnUnpublishedUpload();

      expect(
        await new SecurityRuleRepository(connection).getActiveAppliedFeatureCount(rule.securityRuleId)
      ).to.be.greaterThan(0);
    });

    it('AC6 delete guard: the count is above zero for a rule whose only assignment is future-dated', async () => {
      const rule = await seedRuleFutureDated();

      expect(
        await new SecurityRuleRepository(connection).getActiveAppliedFeatureCount(rule.securityRuleId)
      ).to.be.greaterThan(0);
    });

    it('AC6 delete guard: the count is above zero for a rule only on a superseded feature', async () => {
      const { rule } = await seedSupersededSecuredDirectly();

      expect(
        await new SecurityRuleRepository(connection).getActiveAppliedFeatureCount(rule.securityRuleId)
      ).to.be.greaterThan(0);
    });

    it('AC6 delete guard: the count is zero for a rule assigned to no feature', async () => {
      const rule = await createSecurityRule();

      expect(await new SecurityRuleRepository(connection).getActiveAppliedFeatureCount(rule.securityRuleId)).to.equal(
        0
      );
    });
  });

  // ── AC7: submission status ───────────────────────────────────────────

  describe('AC7 — submission status', () => {
    /**
     * Create a submission the API user's team owns, under a name of its own so the list can be searched for it. Its
     * security review is recorded as done: the list shows a submission as pending until then.
     */
    async function createNamedSubmission(): Promise<{ submissionId: number; name: string }> {
      const submissionId = await createTestSubmission(connection);
      const name = `Assigned readers test ${randomUUID()}`;
      await connection.sql(SQL`
        UPDATE submission
        SET name = ${name}, security_review_timestamp = now()
        WHERE submission_id = ${submissionId};
      `);

      return { submissionId, name };
    }

    /** Two published `survey` features, unrelated, with their closure built and nothing assigned. */
    async function seedTwoFeatures(): Promise<{ submissionId: number; name: string; features: [number, number] }> {
      const { submissionId, name } = await createNamedSubmission();
      const first = await createTestFeature(connection, submissionId, 'survey', {});
      const second = await createTestFeature(connection, submissionId, 'survey', {});
      await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);

      return { submissionId, name, features: [first, second] };
    }

    /** None of the submission's features is secured. */
    async function seedNoneSecured(): Promise<{ submissionId: number; name: string }> {
      return seedTwoFeatures();
    }

    /** One of the submission's two features is assigned two rules; the other is assigned nothing. */
    async function seedOneOfTwoWithTwoRules(): Promise<{ submissionId: number; name: string }> {
      const fixture = await seedTwoFeatures();
      const firstRule = await createSecurityRule();
      const secondRule = await createSecurityRule();
      await secureFeature(connection, fixture.features[0], { row: false, securityRuleId: firstRule.securityRuleId });
      await secureFeature(connection, fixture.features[0], { row: false, securityRuleId: secondRule.securityRuleId });

      return fixture;
    }

    /** Each of the submission's two features is assigned a rule itself. */
    async function seedAllSecuredDirectly(): Promise<{ submissionId: number; name: string }> {
      const fixture = await seedTwoFeatures();
      const rule = await createSecurityRule();
      await secureFeature(connection, fixture.features[0], { row: false, securityRuleId: rule.securityRuleId });
      await secureFeature(connection, fixture.features[1], { row: false, securityRuleId: rule.securityRuleId });

      return fixture;
    }

    /** A dataset assigned a rule, with two children assigned nothing: every feature is secured, one of them directly. */
    async function seedSecuredDatasetWithChildren(): Promise<{ submissionId: number; name: string }> {
      const { submissionId, name } = await createNamedSubmission();
      const dataset = await createTestFeature(connection, submissionId, 'dataset', {});
      await createTestFeature(connection, submissionId, 'survey', {}, dataset);
      await createTestFeature(connection, submissionId, 'survey', {}, dataset);
      await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);

      const rule = await createSecurityRule();
      await secureFeature(connection, dataset, { row: false, securityRuleId: rule.securityRuleId });

      return { submissionId, name };
    }

    /** The status the submissions list shows for the submission, to a member of its team. */
    async function listStatus(fixture: { submissionId: number; name: string }): Promise<SECURITY_APPLIED_STATUS> {
      const submissions = await new SubmissionRepository(connection).getSubmissionsByUserId(
        connection.systemUserId(),
        { page: 1, limit: 10 },
        { search: fixture.name }
      );
      const submission = submissions.find((row) => row.submission_id === fixture.submissionId);
      if (submission === undefined) {
        expect.fail('the submissions list did not return the submission the fixture created');
      }

      return submission.security;
    }

    /** The status the submission page shows for the submission. */
    async function pageStatus(fixture: { submissionId: number }): Promise<SECURITY_APPLIED_STATUS> {
      const submission = await new SubmissionRepository(connection).getSubmissionRecordBySubmissionIdWithSecurity(
        fixture.submissionId,
        connection.systemUserId()
      );

      return submission.security;
    }

    it('AC7 submissions list: a submission with no secured feature is unsecured', async () => {
      expect(await listStatus(await seedNoneSecured())).to.equal(SECURITY_APPLIED_STATUS.UNSECURED);
    });

    it('AC7 submissions list: a submission with one of two features under two rules is partially secured', async () => {
      expect(await listStatus(await seedOneOfTwoWithTwoRules())).to.equal(SECURITY_APPLIED_STATUS.PARTIALLY_SECURED);
    });

    it('AC7 submissions list: a submission with every feature secured directly is secured', async () => {
      expect(await listStatus(await seedAllSecuredDirectly())).to.equal(SECURITY_APPLIED_STATUS.SECURED);
    });

    it('AC7 submissions list: a secured dataset with children that are not secured themselves is partially secured', async () => {
      expect(await listStatus(await seedSecuredDatasetWithChildren())).to.equal(
        SECURITY_APPLIED_STATUS.PARTIALLY_SECURED
      );
    });

    it('AC7 submission page: a submission with no secured feature is unsecured', async () => {
      expect(await pageStatus(await seedNoneSecured())).to.equal(SECURITY_APPLIED_STATUS.UNSECURED);
    });

    it('AC7 submission page: a submission with one of two features under two rules is partially secured', async () => {
      expect(await pageStatus(await seedOneOfTwoWithTwoRules())).to.equal(SECURITY_APPLIED_STATUS.PARTIALLY_SECURED);
    });

    it('AC7 submission page: a submission with every feature secured directly is secured', async () => {
      expect(await pageStatus(await seedAllSecuredDirectly())).to.equal(SECURITY_APPLIED_STATUS.SECURED);
    });

    it('AC7 submission page: a secured dataset with children that are not secured themselves is secured', async () => {
      expect(await pageStatus(await seedSecuredDatasetWithChildren())).to.equal(SECURITY_APPLIED_STATUS.SECURED);
    });
  });
});
