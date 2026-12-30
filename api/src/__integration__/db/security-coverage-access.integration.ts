// Acceptance tests for SIMSBIOHUB-1223: every access decision about a current feature reads the active security
// coverage of `submission_upload_security_assignment`, on every surface that delivers features to a caller.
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
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { TeamAuthorizationRepository } from '../../repositories/authorization/team-authorization-repository';
import { buildSearchFeatureIdsSubquery } from '../../repositories/expression-evaluation';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SearchRepository } from '../../repositories/search-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { MartinContextService } from '../../services/martin-context-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { addStringProperty, createTestUpload, featureTypeIdByName } from '../helpers/test-feature-property-helpers';
import { ageFeatureSet, getFeatureIdsMaxAgeSeconds } from '../helpers/test-martin-context-helpers';
import {
  addTestGeometry,
  decodeTile,
  findSpatialAssignmentId,
  TILE_TEST_POINT
} from '../helpers/test-martin-tile-helpers';
import { secureFeature, setupFullAccess } from '../helpers/test-rbac-helpers';
import { createTestFeature, createTestSubmission } from '../helpers/test-submission-helpers';

/**
 * Every feature of a fixture is of one type, so one search, count or map session covers them all. This one has a
 * spatial property, which the map tile needs.
 */
const FEATURE_TYPE = 'sample_site';

/** The keyword summary does not count `sample_site` features, so its fixtures are of this type. It is not drawn. */
const SUMMARY_FEATURE_TYPE = 'survey';

/** No seeded value contains it, so a keyword built on it matches the test's features only. */
const TOKEN = 'INTCOVACC1223';

const TILE_ZOOM = 12;

/** A caller of a read surface: a system user id, or null for anonymous. */
type Caller = number | null;

/** The features of one test, and what limits each surface to them. */
interface Fixture {
  submissionId: number;
  /** The type of every feature in the fixture. */
  featureType: string;
  /** Carried by every feature's description, for the keyword summary. */
  keyword: string;
  /** Every feature the test created, visible or not. */
  featureIds: number[];
}

/** One surface that delivers features to a caller. */
interface Surface {
  name: string;
  /** The feature type the surface's fixtures are built from. */
  featureType: string;
  /** Assert the surface shows the caller exactly `visibleIds` of the fixture's features. */
  expectVisible: (caller: Caller, fixture: Fixture, visibleIds: number[]) => Promise<void>;
  /**
   * Let time pass for anything the surface keeps between reads, where a date boundary passing would do the same.
   * Never a write to security data.
   */
  passTime?: () => Promise<void>;
}

const ascending = (ids: number[]): number[] => [...ids].sort((a, b) => a - b);

const daysFromToday = (days: number): string =>
  new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

describe('Security coverage access (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let geometryAssignmentId: number;
  /** Map sessions the current test minted. */
  let mintedContextIds: string[];
  let userSequence = 0;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    mintedContextIds = [];

    // pg-boss is not running under make test-db; scope bitmaps are built directly by the rbac helpers.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    const featureTypeId = await featureTypeIdByName(connection, FEATURE_TYPE);
    const spatialAssignmentId = await findSpatialAssignmentId(connection, featureTypeId);
    if (spatialAssignmentId === null) {
      expect.fail(`no spatial property seeded for ${FEATURE_TYPE}; the map tile assertions need one`);
    }
    geometryAssignmentId = spatialAssignmentId;
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Fixtures ─────────────────────────────────────────────────────────

  /**
   * Insert a published feature under a given upload, searchable by the keyword and drawn at the tile test point.
   * It has no closure rows until the closure is built.
   */
  async function insertFeature(
    featureType: string,
    submissionId: number,
    submissionUploadId: string,
    keyword: string,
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
    const featureId = result.rows[0].submission_feature_id;

    await makeSearchableAndDrawn(featureType, featureId, keyword);

    return featureId;
  }

  /**
   * Give a feature the keyword in its description and, when it is of the drawn type, one point geometry inside the
   * test tile.
   */
  async function makeSearchableAndDrawn(featureType: string, featureId: number, keyword: string): Promise<void> {
    await addStringProperty(connection, featureId, 'description', `${keyword} ${featureId}`);

    if (featureType === FEATURE_TYPE) {
      await addTestGeometry(
        connection,
        featureId,
        geometryAssignmentId,
        `POINT(${TILE_TEST_POINT.lng} ${TILE_TEST_POINT.lat})`
      );
    }
  }

  /** Create a security rule of this test's own, so each dated assignment has its own bitmap row. */
  async function createSecurityRule(): Promise<number> {
    const result = await connection.sql(
      SQL`
        INSERT INTO security_rule (name, description, security_category_id, is_active)
        VALUES (
          ${`Coverage access test ${randomUUID()}`},
          'Coverage access test rule',
          (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
          true
        )
        RETURNING security_rule_id;
      `,
      z.object({ security_rule_id: z.number() })
    );

    return result.rows[0].security_rule_id;
  }

  /** Create a signed-in user who belongs to no team, and so holds no grant. */
  async function createUserWithoutGrant(): Promise<number> {
    const apiUserId = connection.systemUserId();
    const guid = `test-coverage-access-${Date.now()}-${++userSequence}`;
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
   * Move the dates of one assignment row, and write nothing else: no coverage recompute, no scope refresh.
   */
  async function moveAssignmentDates(
    submissionUploadId: string,
    securityRuleId: number,
    dates: { effectiveInDays: number; endInDays: number | null }
  ): Promise<void> {
    const result = await connection.sql(SQL`
      UPDATE biohub.submission_upload_security_assignment
      SET
        record_effective_date = now() + make_interval(days => ${dates.effectiveInDays}),
        record_end_date = now() + make_interval(days => ${dates.endInDays})
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND security_rule_id = ${securityRuleId};
    `);

    expect(result.rowCount, 'exactly one assignment row carries the rule on the upload').to.equal(1);
  }

  // ── Surfaces ─────────────────────────────────────────────────────────

  /**
   * Render the search tile containing the test point for a map session, returning how many features it draws. The
   * tile carries geometry only, with nothing that names a feature, and each fixture feature has one point.
   */
  async function countSearchTileFeatures(martinContextId: string): Promise<number> {
    const params = JSON.stringify({ context: martinContextId });
    const { lng, lat } = TILE_TEST_POINT;

    const result = await connection.sql(
      SQL`
        WITH t AS (
          SELECT
            ${TILE_ZOOM}::integer AS z,
            floor((${lng}::double precision + 180.0) / 360.0 * (2 ^ ${TILE_ZOOM}))::integer AS x,
            floor(
              (1.0 - ln(tan(radians(${lat}::double precision)) + 1.0 / cos(radians(${lat}::double precision))) / pi())
              / 2.0 * (2 ^ ${TILE_ZOOM})
            )::integer AS y
        )
        SELECT biohub.martin_search(t.z, t.x, t.y, ${params}::json) AS tile FROM t;
      `,
      z.object({ tile: z.instanceof(Buffer).nullable() })
    );

    const tile = result.rows[0].tile;
    if (tile === null || tile.length === 0) {
      return 0;
    }

    return Object.values(decodeTile(tile)).flat().length;
  }

  const surfaces: Surface[] = [
    {
      name: 'SearchFeatureRepository search page and count',
      featureType: FEATURE_TYPE,
      expectVisible: async (caller, fixture, visibleIds) => {
        const repository = new SearchFeatureRepository(connection);
        const securityContext =
          caller === null ? ({ type: 'anonymous' } as const) : ({ type: 'user', systemUserId: caller } as const);
        const filters = { submissionIds: [fixture.submissionId] };

        const page = await repository.searchFeaturesByExpressionTree(
          fixture.featureType,
          null,
          undefined,
          securityContext,
          filters
        );
        const total = await repository.countFeaturesByExpressionTree(
          fixture.featureType,
          null,
          securityContext,
          filters
        );

        expect(ascending(page.map((feature) => feature.submission_feature_id)), 'search page').to.deep.equal(
          ascending(visibleIds)
        );
        expect(total, 'search count').to.equal(visibleIds.length);
      }
    },
    {
      name: 'SearchRepository.findFeatureSummary',
      featureType: SUMMARY_FEATURE_TYPE,
      expectVisible: async (caller, fixture, visibleIds) => {
        const summary = await new SearchRepository(connection).findFeatureSummary({ keyword: fixture.keyword }, caller);
        const counted = summary.find((row) => row.feature_type_name === fixture.featureType)?.total ?? 0;

        expect(counted, 'keyword summary total').to.equal(visibleIds.length);
      }
    },
    {
      name: 'TeamAuthorizationRepository.isSubmissionFeatureAccessibleToUser',
      featureType: FEATURE_TYPE,
      expectVisible: async (caller, fixture, visibleIds) => {
        const repository = new TeamAuthorizationRepository(connection);
        const accessibleIds: number[] = [];

        for (const featureId of fixture.featureIds) {
          if (await repository.isSubmissionFeatureAccessibleToUser(caller, featureId)) {
            accessibleIds.push(featureId);
          }
        }

        expect(ascending(accessibleIds), 'features the access gate lets through').to.deep.equal(ascending(visibleIds));
      }
    },
    {
      name: 'expressionEvaluation.buildSearchFeatureIdsSubquery (downloads and map sessions)',
      featureType: FEATURE_TYPE,
      expectVisible: async (caller, fixture, visibleIds) => {
        const subquery = buildSearchFeatureIdsSubquery(fixture.featureType, null, caller, {
          submissionIds: [fixture.submissionId]
        });
        const result = await connection.knex(subquery, z.object({ submission_feature_id: z.number() }));

        expect(ascending(result.rows.map((row) => row.submission_feature_id)), 'search feature ids').to.deep.equal(
          ascending(visibleIds)
        );
      }
    },
    {
      name: 'map session through MartinContextService, and its tile',
      featureType: FEATURE_TYPE,
      expectVisible: async (caller, fixture, visibleIds) => {
        const session = await new MartinContextService(connection).createOrReuseMartinContext(
          fixture.featureType,
          undefined,
          caller,
          [fixture.submissionId]
        );
        mintedContextIds.push(session.martinContextId);

        const stored = await connection.sql(
          SQL`
            SELECT
              COALESCE(public.rb_to_array(feature_ids), '{}'::integer[]) AS ids,
              extract(epoch FROM (now() - feature_ids_built_at))::integer AS age_seconds
            FROM martin_context
            WHERE martin_context_id = ${session.martinContextId};
          `,
          z.object({ ids: z.array(z.number()), age_seconds: z.number().nullable() })
        );

        expect(stored.rows[0].age_seconds, 'the feature set was built by this mint').to.equal(0);
        expect(ascending(stored.rows[0].ids), "map session's feature set").to.deep.equal(ascending(visibleIds));
        expect(await countSearchTileFeatures(session.martinContextId), 'features drawn in the tile').to.equal(
          visibleIds.length
        );
      },
      // A session's feature set is a snapshot that serves tiles until it reaches its age limit, then the next mint
      // rebuilds it. A date boundary is crossed by time passing, so the sets minted before it are aged past the limit.
      passTime: async () => {
        const maxAgeSeconds = await getFeatureIdsMaxAgeSeconds(connection);

        for (const martinContextId of mintedContextIds) {
          await ageFeatureSet(connection, martinContextId, maxAgeSeconds + 1);
        }
      }
    }
  ];

  // ── AC1 ──────────────────────────────────────────────────────────────

  describe('AC1 — secured and inherited features hidden, unsecured shown', () => {
    /** One submission: A assigned a rule, B a child of A, C unrelated. Closure built before securing. */
    async function seed(featureType: string): Promise<{ fixture: Fixture; a: number; b: number; c: number }> {
      const keyword = `${TOKEN}AC1`;
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const a = await insertFeature(featureType, submissionId, uploadId, keyword);
      const b = await insertFeature(featureType, submissionId, uploadId, keyword, a);
      const c = await insertFeature(featureType, submissionId, uploadId, keyword);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
      await secureFeature(connection, a, { row: false, securityRuleId: await createSecurityRule() });

      return { fixture: { submissionId, featureType, keyword, featureIds: [a, b, c] }, a, b, c };
    }

    for (const surface of surfaces) {
      it(`AC1 ${surface.name}: an anonymous caller gets the unsecured feature only`, async () => {
        const { fixture, c } = await seed(surface.featureType);

        await surface.expectVisible(null, fixture, [c]);
      });

      it(`AC1 ${surface.name}: a signed-in user with no grant gets the unsecured feature only`, async () => {
        const { fixture, c } = await seed(surface.featureType);

        await surface.expectVisible(await createUserWithoutGrant(), fixture, [c]);
      });
    }
  });

  // ── AC2 ──────────────────────────────────────────────────────────────

  describe('AC2 — no self-loop means secured', () => {
    /**
     * One submission: a published feature with no closure row for itself and no assignment, beside a control feature
     * that has its self-loop and no assignment, so each surface is seen to return something.
     */
    async function seed(featureType: string): Promise<{ fixture: Fixture; withoutSelfLoop: number; control: number }> {
      const keyword = `${TOKEN}AC2`;
      const submissionId = await createTestSubmission(connection);
      const withoutSelfLoop = await createTestFeature(connection, submissionId, featureType, { name: 'No closure' });
      const control = await createTestFeature(connection, submissionId, featureType, { name: 'Control' });

      await makeSearchableAndDrawn(featureType, withoutSelfLoop, keyword);
      await makeSearchableAndDrawn(featureType, control, keyword);
      await connection.sql(SQL`
        INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
        VALUES (${control}, ${control}, true);
      `);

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

      return {
        fixture: { submissionId, featureType, keyword, featureIds: [withoutSelfLoop, control] },
        withoutSelfLoop,
        control
      };
    }

    for (const surface of surfaces) {
      it(`AC2 ${surface.name}: an anonymous caller does not get the feature with no self-loop`, async () => {
        const { fixture, control } = await seed(surface.featureType);

        await surface.expectVisible(null, fixture, [control]);
      });

      it(`AC2 ${surface.name}: a user holding a matching scope does not get the feature with no self-loop`, async () => {
        const { fixture, control } = await seed(surface.featureType);
        const userId = await createUserWithoutGrant();
        const { scopeId } = await setupFullAccess(
          connection,
          new SecurityScopeRepository(connection),
          `urn:${fixture.submissionId}:*:*`,
          userId,
          `coverage-access-${randomUUID()}`
        );

        const held = await connection.sql(
          SQL`
            SELECT count(*)::integer AS total
            FROM team_member tm
            JOIN team_security_scope tss ON tss.team_id = tm.team_id
            WHERE tm.system_user_id = ${userId}
              AND tss.security_scope_id = ${scopeId};
          `,
          z.object({ total: z.number() })
        );
        expect(held.rows[0].total, 'the user holds the scope over the submission').to.equal(1);

        await surface.expectVisible(userId, fixture, [control]);
      });
    }
  });

  // ── AC8 ──────────────────────────────────────────────────────────────

  describe('AC8 — dates', () => {
    /**
     * One submission and upload: one feature under a future-dated rule, one under an ended rule, each rule its own,
     * and an unsecured control. Closure built before securing.
     */
    async function seed(featureType: string): Promise<{
      fixture: Fixture;
      uploadId: string;
      futureDated: { featureId: number; securityRuleId: number };
      ended: { featureId: number; securityRuleId: number };
      control: number;
    }> {
      const keyword = `${TOKEN}AC8`;
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const futureDated = {
        featureId: await insertFeature(featureType, submissionId, uploadId, keyword),
        securityRuleId: await createSecurityRule()
      };
      const ended = {
        featureId: await insertFeature(featureType, submissionId, uploadId, keyword),
        securityRuleId: await createSecurityRule()
      };
      const control = await insertFeature(featureType, submissionId, uploadId, keyword);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);
      await secureFeature(connection, futureDated.featureId, {
        row: false,
        securityRuleId: futureDated.securityRuleId,
        recordEffectiveDate: daysFromToday(7)
      });
      await secureFeature(connection, ended.featureId, {
        row: false,
        securityRuleId: ended.securityRuleId,
        recordEffectiveDate: daysFromToday(-14),
        recordEndDate: daysFromToday(-7)
      });

      return {
        fixture: { submissionId, featureType, keyword, featureIds: [futureDated.featureId, ended.featureId, control] },
        uploadId,
        futureDated,
        ended,
        control
      };
    }

    const callers: { label: string; resolve: () => Promise<Caller> }[] = [
      { label: 'an anonymous caller', resolve: async () => null },
      { label: 'a signed-in user with no grant', resolve: createUserWithoutGrant }
    ];

    for (const surface of surfaces) {
      for (const { label, resolve } of callers) {
        it(`AC8 ${surface.name}: ${label} gets a feature while its assignment is inactive, and not once only its dates make it active`, async () => {
          const { fixture, uploadId, futureDated, ended, control } = await seed(surface.featureType);
          const caller = await resolve();

          await surface.expectVisible(caller, fixture, [futureDated.featureId, ended.featureId, control]);

          // The future-dated assignment takes effect, and the ended one is running again.
          await moveAssignmentDates(uploadId, futureDated.securityRuleId, { effectiveInDays: -1, endInDays: null });
          await moveAssignmentDates(uploadId, ended.securityRuleId, { effectiveInDays: -14, endInDays: 7 });
          await surface.passTime?.();

          await surface.expectVisible(caller, fixture, [control]);
        });
      }

      it(`AC8 ${surface.name}: an anonymous caller gets a feature again once only its dates make its assignment inactive`, async () => {
        const { fixture, uploadId, futureDated, ended, control } = await seed(surface.featureType);

        await moveAssignmentDates(uploadId, futureDated.securityRuleId, { effectiveInDays: -1, endInDays: null });
        await moveAssignmentDates(uploadId, ended.securityRuleId, { effectiveInDays: -14, endInDays: 7 });

        await surface.expectVisible(null, fixture, [control]);

        // Back across today: one is future-dated again, the other has ended again.
        await moveAssignmentDates(uploadId, futureDated.securityRuleId, { effectiveInDays: 7, endInDays: null });
        await moveAssignmentDates(uploadId, ended.securityRuleId, { effectiveInDays: -14, endInDays: -7 });
        await surface.passTime?.();

        await surface.expectVisible(null, fixture, [futureDated.featureId, ended.featureId, control]);
      });
    }
  });
});
