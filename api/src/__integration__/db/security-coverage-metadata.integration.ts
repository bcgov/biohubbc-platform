// Acceptance tests for SIMSBIOHUB-1223, AC5 (current features): the security metadata that search and the feature
// page report about a feature is the same once it is read from the assignment and coverage bitmaps of
// `submission_upload_security_assignment`.
//
// - Search page rows: `is_secured` and `provenance` (direct: the feature itself is assigned the rule; inherited:
//   only an ancestor is).
// - The hidden-secured notice: whether a matching secured feature exists that the caller cannot access.
// - The feature page: `secured` and `security_reasons`.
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
import { SearchFeatureSecurityContext } from '../../models/search';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SubmissionFeatureRepository } from '../../repositories/submission-feature-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SearchFeatureResultWithRelevancy } from '../../services/search-feature-service.interface';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { secureFeature, setupFullAccess } from '../helpers/test-rbac-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** Every feature of the main fixture is of this type, so one search covers them all. */
const FEATURE_TYPE = 'dataset';

/** The type of a child that is the only match of its search, under a parent of {@link FEATURE_TYPE}. */
const CHILD_FEATURE_TYPE = 'survey';

/** A security rule created by a test, with its name as stored in `security_rule`. */
interface TestRule {
  securityRuleId: number;
  name: string;
}

/**
 * One submission and upload, every feature of {@link FEATURE_TYPE}:
 *
 * - `direct`: assigned `parentRule` itself.
 * - `inherited`: a child of `direct`, assigned nothing.
 * - `both`: a child of `direct`, assigned `ownRule` itself.
 * - `unsecured`: unrelated, assigned nothing.
 */
interface Fixture {
  submissionId: number;
  uploadId: string;
  direct: number;
  inherited: number;
  both: number;
  unsecured: number;
  parentRule: TestRule;
  ownRule: TestRule;
}

describe('Security coverage metadata (integration)', function () {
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

  /** Insert a published feature under a given upload. It has no closure rows until the closure is built. */
  async function insertFeature(
    featureType: string,
    submissionId: number,
    submissionUploadId: string,
    parentFeatureId?: number
  ): Promise<number> {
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
          ${parentFeatureId ?? null},
          '{}'::jsonb,
          500,
          now()
        )
        RETURNING submission_feature_id;
      `,
      z.object({ submission_feature_id: z.number() })
    );

    return result.rows[0].submission_feature_id;
  }

  /**
   * Create a security rule of this test's own, returning its name as `security_rule` holds it. The label leads the
   * name, so two rules of one test sort by their labels.
   */
  async function createSecurityRule(label: string): Promise<TestRule> {
    const result = await connection.sql(
      SQL`
        INSERT INTO security_rule (name, description, security_category_id, is_active)
        VALUES (
          ${`Coverage metadata test ${label} ${randomUUID()}`},
          'Coverage metadata test rule',
          (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
          true
        )
        RETURNING security_rule_id, name;
      `,
      z.object({ security_rule_id: z.number(), name: z.string() })
    );

    return { securityRuleId: result.rows[0].security_rule_id, name: result.rows[0].name };
  }

  /** Create a signed-in user who belongs to no team, and so holds no grant. */
  async function createUserWithoutGrant(): Promise<number> {
    const apiUserId = connection.systemUserId();
    const guid = `test-coverage-metadata-${Date.now()}-${++userSequence}`;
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

  /**
   * Create a signed-in user holding a scope over the whole submission. The scope's bitmap is built here, so call
   * this after the fixture is secured.
   */
  async function createUserWithGrant(submissionId: number): Promise<number> {
    const userId = await createUserWithoutGrant();
    await setupFullAccess(
      connection,
      new SecurityScopeRepository(connection),
      `urn:${submissionId}:*:*`,
      userId,
      `coverage-metadata-${randomUUID()}`
    );

    return userId;
  }

  /** Build the fixture: closure first, then the assignments, so coverage is computed from the finished closure. */
  async function seedSecured(): Promise<Fixture> {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const direct = await insertFeature(FEATURE_TYPE, submissionId, uploadId);
    const inherited = await insertFeature(FEATURE_TYPE, submissionId, uploadId, direct);
    const both = await insertFeature(FEATURE_TYPE, submissionId, uploadId, direct);
    const unsecured = await insertFeature(FEATURE_TYPE, submissionId, uploadId);

    // The parent's rule sorts after the child's own, so the order of `security_reasons` is not the order assigned.
    const parentRule = await createSecurityRule('B');
    const ownRule = await createSecurityRule('A');

    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
    await secureFeature(connection, direct, { row: false, securityRuleId: parentRule.securityRuleId });
    await secureFeature(connection, both, { row: false, securityRuleId: ownRule.securityRuleId });

    return { submissionId, uploadId, direct, inherited, both, unsecured, parentRule, ownRule };
  }

  /** One submission of two features of {@link FEATURE_TYPE}, a parent and its child, with no assignment at all. */
  async function seedNothingSecured(): Promise<{ submissionId: number; featureIds: number[] }> {
    const submissionId = await createTestSubmission(connection);
    const uploadId = await createTestUpload(connection, submissionId);
    const parent = await insertFeature(FEATURE_TYPE, submissionId, uploadId);
    const child = await insertFeature(FEATURE_TYPE, submissionId, uploadId, parent);

    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

    const assignments = await connection.sql(
      SQL`
        SELECT count(*)::integer AS total
        FROM submission_upload_security_assignment assignment
        JOIN submission_upload su ON su.submission_upload_id = assignment.submission_upload_id
        WHERE su.submission_id = ${submissionId};
      `,
      z.object({ total: z.number() })
    );
    expect(assignments.rows[0].total, 'the fixture has no assignment').to.equal(0);

    return { submissionId, featureIds: [parent, child] };
  }

  // ── Readers ──────────────────────────────────────────────────────────

  /** The search page of the fixture's submission, keyed by feature id. */
  async function searchRowsById(
    featureType: string,
    submissionId: number,
    securityContext: SearchFeatureSecurityContext
  ): Promise<Map<number, SearchFeatureResultWithRelevancy>> {
    const page = await new SearchFeatureRepository(connection).searchFeaturesByExpressionTree(
      featureType,
      null,
      undefined,
      securityContext,
      { submissionIds: [submissionId] }
    );

    return new Map(page.map((row) => [row.submission_feature_id, row]));
  }

  /** Whether the search of the submission's features of a type reports hidden secured results to the caller. */
  async function hasHiddenSecured(
    featureType: string,
    submissionId: number,
    securityContext: SearchFeatureSecurityContext
  ): Promise<boolean> {
    return new SearchFeatureRepository(connection).hasInaccessibleSecuredFeaturesByExpressionTree(
      featureType,
      null,
      securityContext,
      { submissionIds: [submissionId] }
    );
  }

  // ── Search page rows ─────────────────────────────────────────────────

  describe('AC5 — search page rows: is_secured and provenance', () => {
    /** Callers who can see secured features, so the secured rows are on the page to be read. */
    const callers: { label: string; resolve: (fixture: Fixture) => Promise<SearchFeatureSecurityContext> }[] = [
      {
        label: 'a user holding a matching scope',
        resolve: async (fixture) => ({ type: 'user', systemUserId: await createUserWithGrant(fixture.submissionId) })
      },
      { label: 'the unrestricted context', resolve: async () => ({ type: 'unrestricted' }) }
    ];

    for (const { label, resolve } of callers) {
      it(`AC5 search page, ${label}: a feature assigned a rule itself is secured, provenance direct`, async () => {
        const fixture = await seedSecured();
        const rows = await searchRowsById(FEATURE_TYPE, fixture.submissionId, await resolve(fixture));

        const row = rows.get(fixture.direct);
        expect(row, 'the directly assigned feature is on the page').to.not.equal(undefined);
        expect(row?.is_secured, 'is_secured').to.equal(true);
        expect(row?.provenance, 'provenance').to.equal('direct');
      });

      it(`AC5 search page, ${label}: a child of an assigned feature is secured, provenance inherited`, async () => {
        const fixture = await seedSecured();
        const rows = await searchRowsById(FEATURE_TYPE, fixture.submissionId, await resolve(fixture));

        const row = rows.get(fixture.inherited);
        expect(row, 'the child is on the page').to.not.equal(undefined);
        expect(row?.is_secured, 'is_secured').to.equal(true);
        expect(row?.provenance, 'provenance').to.equal('inherited');
      });

      it(`AC5 search page, ${label}: an unrelated feature is not secured, provenance null`, async () => {
        const fixture = await seedSecured();
        const rows = await searchRowsById(FEATURE_TYPE, fixture.submissionId, await resolve(fixture));

        const row = rows.get(fixture.unsecured);
        expect(row, 'the unsecured feature is on the page').to.not.equal(undefined);
        expect(row?.is_secured, 'is_secured').to.equal(false);
        expect(row?.provenance, 'provenance').to.equal(null);
      });

      it(`AC5 search page, ${label}: a feature assigned itself and under an assigned parent is direct`, async () => {
        const fixture = await seedSecured();
        const rows = await searchRowsById(FEATURE_TYPE, fixture.submissionId, await resolve(fixture));

        const row = rows.get(fixture.both);
        expect(row, 'the feature under two rules is on the page').to.not.equal(undefined);
        expect(row?.is_secured, 'is_secured').to.equal(true);
        expect(row?.provenance, 'provenance').to.equal('direct');
      });

      it(`AC5 search page, ${label}: the page holds exactly the four features, each with its own metadata`, async () => {
        const fixture = await seedSecured();
        const rows = await searchRowsById(FEATURE_TYPE, fixture.submissionId, await resolve(fixture));

        const metadata = [...rows.values()]
          .map((row) => ({
            id: row.submission_feature_id,
            is_secured: row.is_secured,
            provenance: row.provenance
          }))
          .sort((a, b) => a.id - b.id);

        expect(metadata).to.deep.equal(
          [
            { id: fixture.direct, is_secured: true, provenance: 'direct' },
            { id: fixture.inherited, is_secured: true, provenance: 'inherited' },
            { id: fixture.both, is_secured: true, provenance: 'direct' },
            { id: fixture.unsecured, is_secured: false, provenance: null }
          ].sort((a, b) => a.id - b.id)
        );
      });
    }

    it('AC5 search page, an anonymous caller: the unsecured feature is the only row, not secured, provenance null', async () => {
      const fixture = await seedSecured();
      const rows = await searchRowsById(FEATURE_TYPE, fixture.submissionId, { type: 'anonymous' });

      expect([...rows.keys()], 'rows on the page').to.deep.equal([fixture.unsecured]);
      expect(rows.get(fixture.unsecured)?.is_secured, 'is_secured').to.equal(false);
      expect(rows.get(fixture.unsecured)?.provenance, 'provenance').to.equal(null);
    });
  });

  // ── Hidden-secured notice ────────────────────────────────────────────

  describe('AC5 — hidden-secured notice', () => {
    it('AC5 hidden-secured notice: true for an anonymous caller when a matching secured feature exists', async () => {
      const fixture = await seedSecured();

      expect(await hasHiddenSecured(FEATURE_TYPE, fixture.submissionId, { type: 'anonymous' })).to.equal(true);
    });

    it('AC5 hidden-secured notice: true for a signed-in user with no grant when a matching secured feature exists', async () => {
      const fixture = await seedSecured();
      const userId = await createUserWithoutGrant();

      expect(
        await hasHiddenSecured(FEATURE_TYPE, fixture.submissionId, { type: 'user', systemUserId: userId })
      ).to.equal(true);
    });

    it('AC5 hidden-secured notice: true for a signed-in user whose grant covers another submission only', async () => {
      const fixture = await seedSecured();
      const other = await seedNothingSecured();
      const userId = await createUserWithGrant(other.submissionId);

      expect(
        await hasHiddenSecured(FEATURE_TYPE, fixture.submissionId, { type: 'user', systemUserId: userId })
      ).to.equal(true);
    });

    it('AC5 hidden-secured notice: false for a user whose scope grants every secured match', async () => {
      const fixture = await seedSecured();
      const userId = await createUserWithGrant(fixture.submissionId);

      expect(
        await hasHiddenSecured(FEATURE_TYPE, fixture.submissionId, { type: 'user', systemUserId: userId })
      ).to.equal(false);
    });

    it('AC5 hidden-secured notice: false for the unrestricted context when a matching secured feature exists', async () => {
      const fixture = await seedSecured();

      expect(await hasHiddenSecured(FEATURE_TYPE, fixture.submissionId, { type: 'unrestricted' })).to.equal(false);
    });

    /** A parent of one type assigned a rule, and its child of another type: the child is the search's only match. */
    async function seedInheritedOnlyMatch(): Promise<{ submissionId: number; child: number }> {
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const parent = await insertFeature(FEATURE_TYPE, submissionId, uploadId);
      const child = await insertFeature(CHILD_FEATURE_TYPE, submissionId, uploadId, parent);
      const rule = await createSecurityRule('A');

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
      await secureFeature(connection, parent, { row: false, securityRuleId: rule.securityRuleId });

      return { submissionId, child };
    }

    it('AC5 hidden-secured notice: true for an anonymous caller when the only match is secured by inheritance', async () => {
      const { submissionId } = await seedInheritedOnlyMatch();

      expect(await hasHiddenSecured(CHILD_FEATURE_TYPE, submissionId, { type: 'anonymous' })).to.equal(true);
    });

    it('AC5 hidden-secured notice: true for a user with no grant when the only match is secured by inheritance', async () => {
      const { submissionId } = await seedInheritedOnlyMatch();
      const userId = await createUserWithoutGrant();

      expect(await hasHiddenSecured(CHILD_FEATURE_TYPE, submissionId, { type: 'user', systemUserId: userId })).to.equal(
        true
      );
    });

    it('AC5 hidden-secured notice: false for an anonymous caller when no matching feature is secured', async () => {
      const { submissionId } = await seedNothingSecured();

      expect(await hasHiddenSecured(FEATURE_TYPE, submissionId, { type: 'anonymous' })).to.equal(false);
    });

    it('AC5 hidden-secured notice: false for a signed-in user with no grant when no matching feature is secured', async () => {
      const { submissionId } = await seedNothingSecured();
      const userId = await createUserWithoutGrant();

      expect(await hasHiddenSecured(FEATURE_TYPE, submissionId, { type: 'user', systemUserId: userId })).to.equal(
        false
      );
    });

    it('AC5 hidden-secured notice: false for a user holding a matching scope when no matching feature is secured', async () => {
      const { submissionId } = await seedNothingSecured();
      const userId = await createUserWithGrant(submissionId);

      expect(await hasHiddenSecured(FEATURE_TYPE, submissionId, { type: 'user', systemUserId: userId })).to.equal(
        false
      );
    });

    it('AC5 hidden-secured notice: false for the unrestricted context when no matching feature is secured', async () => {
      const { submissionId } = await seedNothingSecured();

      expect(await hasHiddenSecured(FEATURE_TYPE, submissionId, { type: 'unrestricted' })).to.equal(false);
    });

    it('AC5 hidden-secured notice: false when the secured features are of a type the search does not match', async () => {
      // The submission's secured features are all of FEATURE_TYPE; its one feature of the searched type is unsecured.
      const fixture = await seedSecured();
      await insertFeature(CHILD_FEATURE_TYPE, fixture.submissionId, fixture.uploadId);
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(fixture.uploadId);

      expect(await hasHiddenSecured(CHILD_FEATURE_TYPE, fixture.submissionId, { type: 'anonymous' })).to.equal(false);
    });
  });

  // ── Feature page ─────────────────────────────────────────────────────

  describe('AC5 — feature page: secured and security_reasons', () => {
    it("AC5 feature page: a feature assigned a rule itself is secured, with the rule's name as its reason", async () => {
      const fixture = await seedSecured();

      const feature = await new SubmissionFeatureRepository(connection).getSubmissionFeatureById(fixture.direct);

      expect(feature.secured, 'secured').to.equal(true);
      expect(feature.security_reasons, 'security_reasons').to.deep.equal([fixture.parentRule.name]);
    });

    it("AC5 feature page: a child of an assigned feature is secured, with the parent's rule name as its reason", async () => {
      const fixture = await seedSecured();

      const feature = await new SubmissionFeatureRepository(connection).getSubmissionFeatureById(fixture.inherited);

      expect(feature.secured, 'secured').to.equal(true);
      expect(feature.security_reasons, 'security_reasons').to.deep.equal([fixture.parentRule.name]);
    });

    it('AC5 feature page: a feature under its own rule and a different rule of its parent has both names, sorted', async () => {
      const fixture = await seedSecured();

      const feature = await new SubmissionFeatureRepository(connection).getSubmissionFeatureById(fixture.both);

      // 'Coverage metadata test A …' (its own) sorts before 'Coverage metadata test B …' (its parent's).
      expect(fixture.ownRule.name < fixture.parentRule.name, 'the fixture names sort own rule first').to.equal(true);
      expect(feature.secured, 'secured').to.equal(true);
      expect(feature.security_reasons, 'security_reasons').to.deep.equal([
        fixture.ownRule.name,
        fixture.parentRule.name
      ]);
    });

    it('AC5 feature page: an unrelated feature is not secured and has no reasons', async () => {
      const fixture = await seedSecured();

      const feature = await new SubmissionFeatureRepository(connection).getSubmissionFeatureById(fixture.unsecured);

      expect(feature.secured, 'secured').to.equal(false);
      expect(feature.security_reasons, 'security_reasons').to.deep.equal([]);
    });
  });
});
