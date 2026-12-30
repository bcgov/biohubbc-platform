// Acceptance test for SIMSBIOHUB-1223, AC11: search, counts, feature pages, the download feature set, the map
// feature set and the review lists return the same thing read from the bitmaps of
// `submission_upload_security_assignment` as they did read from the rows of `submission_feature_security`.
//
// Each test builds one fixture and writes every assignment twice: as a row of a temporary table of this test's own,
// also named `submission_feature_security`, and in the bitmap (`secureFeature`). "Before" is then computed from the
// rows with the old row-based SQL, which is kept in this file. The rows are deleted, and the reader is called: what
// it returns with no rows must equal "before".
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
import { TeamAuthorizationRepository } from '../../repositories/authorization/team-authorization-repository';
import { DownloadRepository } from '../../repositories/download/download-repository';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { buildBroadFeatureTypeSubquery, buildSearchFeatureIdsSubquery } from '../../repositories/expression-evaluation';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SubmissionFeatureRepository } from '../../repositories/submission-feature-repository';
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DownloadPipelineService } from '../../services/download/download-pipeline-service';
import { DownloadService } from '../../services/download/download-service';
import { MartinContextService } from '../../services/martin-context-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { createPolicy, createPolicyStatement, secureFeature, setupFullAccess } from '../helpers/test-rbac-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** The features of the fixture, by the state each is in. */
const FEATURE_LABELS = [
  // Assigned a rule itself, active.
  'direct',
  // A child of `direct`, assigned nothing.
  'inherited',
  // Assigned two rules itself, both active.
  'several',
  // Assigned a rule that takes effect in the future: not yet secured.
  'futureDated',
  // Assigned a rule that has ended: no longer secured.
  'ended',
  // Assigned nothing.
  'unsecured',
  // The current, unsecured successor of `superseded`.
  'successor',
  // In an earlier upload, assigned an active rule itself, then superseded. It has no closure rows.
  'superseded',
  // Current, assigned nothing, in a submission whose closure was never built.
  'noClosure'
] as const;

type FeatureLabel = (typeof FEATURE_LABELS)[number];

/** The rules of the fixture, one per assignment, so each dated assignment has its own bitmap row. */
const RULE_LABELS = ['direct', 'severalA', 'severalB', 'futureDated', 'ended', 'superseded'] as const;

type RuleLabel = (typeof RULE_LABELS)[number];

/** Which rule is assigned to which feature, and when. Dates are days from today. */
const ASSIGNMENTS: { feature: FeatureLabel; rule: RuleLabel; effectiveInDays?: number; endInDays?: number }[] = [
  { feature: 'direct', rule: 'direct' },
  { feature: 'several', rule: 'severalA' },
  { feature: 'several', rule: 'severalB' },
  { feature: 'futureDated', rule: 'futureDated', effectiveInDays: 7 },
  { feature: 'ended', rule: 'ended', effectiveInDays: -14, endInDays: -7 },
  { feature: 'superseded', rule: 'superseded' }
];

const CALLER_KINDS = ['anonymous', 'noGrant', 'grant', 'administrator'] as const;

type CallerKind = (typeof CALLER_KINDS)[number];

const CALLER_TITLES: Record<CallerKind, string> = {
  anonymous: 'an anonymous caller',
  noGrant: 'a signed-in user with no grant',
  grant: 'a signed-in user whose scope grants the secured features',
  administrator: 'an administrator (the unrestricted context)'
};

/** One caller of the read surfaces, in each form a surface takes it. */
interface Caller {
  kind: CallerKind;
  /** The signed-in user, or null for anonymous and for the administrator, who is not read as a user. */
  systemUserId: number | null;
  searchContext: SearchFeatureSecurityContext;
  /** What the feature id builders take: a user id, null for anonymous, undefined for no access filter. */
  filterUserId: number | null | undefined;
}

interface Fixture {
  /** A feature type of this test's own: every feature of the fixture, and no other feature, is of it. */
  featureType: string;
  /** Both submissions, to scope search and the map session. */
  submissionIds: number[];
  features: Record<FeatureLabel, number>;
  /** The upload each feature belongs to, for the review lists. */
  uploads: Record<FeatureLabel, { submissionId: number; submissionUploadId: string }>;
  rules: Record<RuleLabel, number>;
  /** In every rule's name and in no other rule's, so the review lists can be limited to the fixture's rules. */
  ruleKeyword: string;
  noGrantUserId: number;
  grantUserId: number;
}

/** What the old row-based check says about one fixture feature for one caller. */
interface BeforeAccess {
  /** Not superseded and not ended: only a current feature is searched, downloaded or drawn. */
  isCurrent: boolean;
  /** Has its closure row for itself: a search, download or map lists no feature without one, for any caller. */
  hasSelfLoop: boolean;
  /** Secured according to the rows; see `computeBeforeAccess`. */
  secured: boolean;
  /** May be read by the caller according to the rows; always true for the administrator. */
  accessible: boolean;
}

/** A rule on a feature as the review's rule list reports it. */
interface RuleProvenance {
  rule: RuleLabel;
  provenance: 'direct' | 'inherited' | null;
}

/** The fixture's rules as the review's applied-state list reports them for one selected feature. */
interface SelectedRules {
  listed: RuleLabel[];
  applied: RuleLabel[];
}

const ascending = (ids: number[]): number[] => [...ids].sort((a, b) => a - b);

const daysFromToday = (days: number): string =>
  new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const REVIEW_PAGINATION = { page: 1, limit: 100 };

describe('Security read parity: rows before, bitmaps after (integration)', function () {
  this.timeout(60000);

  let connection: IDBConnection;
  let userSequence = 0;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();

    // The per-feature rows "before" is computed from. A temporary table is found first by its unqualified name.
    await connection.sql(SQL`
      CREATE TEMP TABLE submission_feature_security (
        submission_feature_id integer NOT NULL,
        security_rule_id integer NOT NULL,
        record_effective_date date NOT NULL,
        record_end_date date
      ) ON COMMIT DROP;
    `);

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

  // ── Fixture ──────────────────────────────────────────────────────────

  /** Insert a feature type no other data uses, so every surface can be limited to this test's features. */
  async function createFeatureType(): Promise<string> {
    const name = `parity_${randomUUID().replaceAll('-', '')}`;
    await connection.sql(SQL`
      INSERT INTO feature_type (name, display_name, create_user)
      VALUES (${name}, 'Security read parity test', ${connection.systemUserId()});
    `);

    return name;
  }

  /** Insert a published feature under a given upload. It has no closure rows until the closure is built. */
  async function insertFeature(
    featureType: string,
    upload: { submissionId: number; submissionUploadId: string },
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
          ${upload.submissionId},
          ${upload.submissionUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = ${featureType} LIMIT 1),
          ${parentFeatureId ?? null},
          '{}'::jsonb,
          500,
          now() - interval '1 day'
        )
        RETURNING submission_feature_id;
      `,
      z.object({ submission_feature_id: z.number() })
    );

    return result.rows[0].submission_feature_id;
  }

  async function createSecurityRule(keyword: string, label: RuleLabel): Promise<number> {
    const result = await connection.sql(
      SQL`
        INSERT INTO security_rule (name, description, security_category_id, is_active)
        VALUES (
          ${`Read parity test ${keyword} ${label}`},
          'Security read parity test rule',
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
    const guid = `test-read-parity-${Date.now()}-${++userSequence}`;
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
   * Write one assignment twice: the temporary `submission_feature_security` row, with the dates `secureFeature`
   * gives the bitmap row, and the bitmap. The closure is already built, so the bitmap's coverage is final.
   */
  async function assignRule(
    submissionFeatureId: number,
    securityRuleId: number,
    dates: { effectiveInDays?: number; endInDays?: number }
  ): Promise<void> {
    const recordEffectiveDate = dates.effectiveInDays === undefined ? null : daysFromToday(dates.effectiveInDays);
    const recordEndDate = dates.endInDays === undefined ? null : daysFromToday(dates.endInDays);

    await connection.sql(SQL`
      INSERT INTO submission_feature_security (
        submission_feature_id,
        security_rule_id,
        record_effective_date,
        record_end_date
      )
      VALUES (
        ${submissionFeatureId},
        ${securityRuleId},
        COALESCE(${recordEffectiveDate}::date, now()),
        ${recordEndDate}::date
      );
    `);

    await secureFeature(connection, submissionFeatureId, {
      securityRuleId,
      ...(recordEffectiveDate === null ? {} : { recordEffectiveDate }),
      recordEndDate
    });
  }

  async function countClosureRows(submissionFeatureId: number): Promise<number> {
    const result = await connection.sql(
      SQL`
        SELECT count(*)::integer AS total
        FROM submission_feature_closure
        WHERE source_submission_feature_id = ${submissionFeatureId}
          OR target_submission_feature_id = ${submissionFeatureId};
      `,
      z.object({ total: z.number() })
    );

    return result.rows[0].total;
  }

  async function countSecurityRows(fixture: Fixture): Promise<number> {
    const result = await connection.sql(
      SQL`
        SELECT count(*)::integer AS total
        FROM submission_feature_security
        WHERE submission_feature_id = ANY(${Object.values(fixture.features)}::integer[]);
      `,
      z.object({ total: z.number() })
    );

    return result.rows[0].total;
  }

  /**
   * Build the fixture. Closure first, then the assignments (rows and bitmaps), then the scope of the user with a
   * grant, so its bitmap is built from the finished assignments.
   */
  async function seed(): Promise<Fixture> {
    const featureType = await createFeatureType();

    const submissionId = await createTestSubmission(connection);
    const earlierUpload = { submissionId, submissionUploadId: await createTestUpload(connection, submissionId) };
    const upload = { submissionId, submissionUploadId: await createTestUpload(connection, submissionId) };
    const unbuiltSubmissionId = await createTestSubmission(connection);
    const unbuiltUpload = {
      submissionId: unbuiltSubmissionId,
      submissionUploadId: await createTestUpload(connection, unbuiltSubmissionId)
    };

    const superseded = await insertFeature(featureType, earlierUpload);
    const direct = await insertFeature(featureType, upload);
    const features: Record<FeatureLabel, number> = {
      direct,
      inherited: await insertFeature(featureType, upload, direct),
      several: await insertFeature(featureType, upload),
      futureDated: await insertFeature(featureType, upload),
      ended: await insertFeature(featureType, upload),
      unsecured: await insertFeature(featureType, upload),
      successor: await insertFeature(featureType, upload),
      superseded,
      noClosure: await insertFeature(featureType, unbuiltUpload)
    };
    const uploads: Record<FeatureLabel, { submissionId: number; submissionUploadId: string }> = {
      direct: upload,
      inherited: upload,
      several: upload,
      futureDated: upload,
      ended: upload,
      unsecured: upload,
      successor: upload,
      superseded: earlierUpload,
      noClosure: unbuiltUpload
    };

    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${features.successor},
          record_end_date = now()
      WHERE submission_feature_id = ${features.superseded};
    `);

    // The first submission's closure is built once its superseded feature is superseded; the second's never is.
    await new SubmissionFeatureClosureService(connection).computeClosureForUpload(upload.submissionUploadId);

    const ruleKeyword = `RDPAR${randomUUID().replaceAll('-', '')}`;
    const rules: Record<RuleLabel, number> = {
      direct: await createSecurityRule(ruleKeyword, 'direct'),
      severalA: await createSecurityRule(ruleKeyword, 'severalA'),
      severalB: await createSecurityRule(ruleKeyword, 'severalB'),
      futureDated: await createSecurityRule(ruleKeyword, 'futureDated'),
      ended: await createSecurityRule(ruleKeyword, 'ended'),
      superseded: await createSecurityRule(ruleKeyword, 'superseded')
    };

    for (const assignment of ASSIGNMENTS) {
      await assignRule(features[assignment.feature], rules[assignment.rule], assignment);
    }

    const noGrantUserId = await createUserWithoutGrant();
    const grantUserId = await createUserWithoutGrant();
    for (const grantedSubmissionId of [submissionId, unbuiltSubmissionId]) {
      await setupFullAccess(
        connection,
        new SecurityScopeRepository(connection),
        `urn:${grantedSubmissionId}:*:*`,
        grantUserId,
        `read-parity-${randomUUID()}`
      );
    }

    const fixture: Fixture = {
      featureType,
      submissionIds: [submissionId, unbuiltSubmissionId],
      features,
      uploads,
      rules,
      ruleKeyword,
      noGrantUserId,
      grantUserId
    };

    // Fixture checks: the closure is in the state described, and every assignment has its row.
    for (const label of FEATURE_LABELS) {
      const closureRows = await countClosureRows(features[label]);
      if (label === 'superseded' || label === 'noClosure') {
        expect(closureRows, `closure rows of ${label}`).to.equal(0);
      } else {
        expect(closureRows, `closure rows of ${label}`).to.be.greaterThan(0);
      }
    }
    expect(await countSecurityRows(fixture), 'submission_feature_security rows of the fixture').to.equal(
      ASSIGNMENTS.length
    );

    return fixture;
  }

  function resolveCaller(fixture: Fixture, kind: CallerKind): Caller {
    switch (kind) {
      case 'anonymous':
        return { kind, systemUserId: null, searchContext: { type: 'anonymous' }, filterUserId: null };
      case 'noGrant':
        return {
          kind,
          systemUserId: fixture.noGrantUserId,
          searchContext: { type: 'user', systemUserId: fixture.noGrantUserId },
          filterUserId: fixture.noGrantUserId
        };
      case 'grant':
        return {
          kind,
          systemUserId: fixture.grantUserId,
          searchContext: { type: 'user', systemUserId: fixture.grantUserId },
          filterUserId: fixture.grantUserId
        };
      case 'administrator':
        return { kind, systemUserId: null, searchContext: { type: 'unrestricted' }, filterUserId: undefined };
    }
  }

  const labelOfFeature = (fixture: Fixture, submissionFeatureId: number): FeatureLabel | undefined =>
    FEATURE_LABELS.find((label) => fixture.features[label] === submissionFeatureId);

  const labelOfRule = (fixture: Fixture, securityRuleId: number): RuleLabel | undefined =>
    RULE_LABELS.find((label) => fixture.rules[label] === securityRuleId);

  /** Feature ids as the labels of the fixture's features, in fixture order, so a failure names the feature state. */
  function labelled(fixture: Fixture, submissionFeatureIds: number[]): string[] {
    const outside = submissionFeatureIds.filter((id) => labelOfFeature(fixture, id) === undefined);

    return [
      ...FEATURE_LABELS.filter((label) => submissionFeatureIds.includes(fixture.features[label])),
      ...ascending(outside).map((id) => `not in the fixture: ${id}`)
    ];
  }

  // ── "Before": the old row-based definitions, kept here as SQL of this test's own ──────────────

  /**
   * The access check as it was before SIMSBIOHUB-1223, for every fixture feature and one caller.
   *
   * A current feature (`isEffectivelySecured` and `isAccessibleToUser` in `sql-fragments.ts` at 2d1db631):
   *
   * - Secured: the feature, or an ancestor through `submission_feature_closure` with `is_ancestor = true`, has an
   *   active `submission_feature_security` row; or the feature has no closure row for itself.
   * - Accessible: not secured, or the feature is in the union of the caller's scope bitmaps and has its closure row
   *   for itself.
   *
   * A superseded feature has no closure rows and is in no scope bitmap, and is read by id only (the feature page):
   *
   * - Secured: the feature, or an ancestor through its stored `parent_submission_feature_id` links, has an active
   *   `submission_feature_security` row.
   * - Accessible: not secured, or a scope held by one of the caller's active teams names the feature by its URN
   *   (submission, feature type and feature id, each exact or `*`). The fixture's superseded feature resolves to an
   *   unsecured current feature, so that feature's own access does not narrow this.
   *
   * The administrator's reads apply no access filter, so everything is accessible.
   */
  async function computeBeforeAccess(fixture: Fixture, caller: Caller): Promise<Record<FeatureLabel, BeforeAccess>> {
    const result = await connection.sql(
      SQL`
        WITH RECURSIVE caller_grants AS MATERIALIZED (
          SELECT rb_or_agg(caller_scope.feature_ids) AS feature_ids
          FROM security_scope caller_scope
          WHERE caller_scope.security_scope_id IN (
            SELECT caller_tss.security_scope_id
            FROM team_member caller_tm
            JOIN team caller_team
              ON caller_team.team_id = caller_tm.team_id
              AND caller_team.record_end_date IS NULL
            JOIN team_security_scope caller_tss ON caller_tss.team_id = caller_tm.team_id
            WHERE caller_tm.system_user_id = ${caller.systemUserId}::integer
              AND caller_tm.record_end_date IS NULL
          )
        ),
        w_stored_ancestry AS (
          SELECT
            sf.submission_feature_id,
            sf.submission_feature_id AS ancestor_id,
            sf.parent_submission_feature_id AS next_ancestor_id
          FROM submission_feature sf
          WHERE sf.submission_feature_id = ANY(${Object.values(fixture.features)}::integer[])
          UNION ALL
          SELECT w_stored_ancestry.submission_feature_id, parent.submission_feature_id, parent.parent_submission_feature_id
          FROM w_stored_ancestry
          JOIN submission_feature parent ON parent.submission_feature_id = w_stored_ancestry.next_ancestor_id
        ),
        w_feature AS (
          SELECT
            sf.submission_feature_id,
            sf.successor_submission_feature_id IS NULL AND sf.record_end_date IS NULL AS is_current,
            EXISTS (
              SELECT 1
              FROM w_stored_ancestry ancestry
              JOIN submission_feature_security sfs ON sfs.submission_feature_id = ancestry.ancestor_id
              WHERE ancestry.submission_feature_id = sf.submission_feature_id
                AND sfs.record_effective_date <= now()
                AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
            ) AS has_enforcing_row_on_stored_ancestry,
            EXISTS (
              SELECT 1
              FROM team_member scope_tm
              JOIN team scope_team
                ON scope_team.team_id = scope_tm.team_id
                AND scope_team.record_end_date IS NULL
              JOIN team_security_scope scope_tss ON scope_tss.team_id = scope_tm.team_id
              JOIN security_scope scope ON scope.security_scope_id = scope_tss.security_scope_id
              JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
              WHERE scope_tm.system_user_id = ${caller.systemUserId}::integer
                AND scope_tm.record_end_date IS NULL
                AND scope.urn_submission_id::text IN ('*', sf.submission_id::text)
                AND scope.urn_feature_type::text IN ('*', ft.name::text)
                AND scope.urn_feature_id::text IN ('*', sf.submission_feature_id::text)
            ) AS is_named_by_caller_scope,
            EXISTS (
              SELECT 1
              FROM submission_feature_closure self_loop
              WHERE self_loop.source_submission_feature_id = sf.submission_feature_id
                AND self_loop.target_submission_feature_id = sf.submission_feature_id
            ) AS has_self_loop,
            EXISTS (
              SELECT 1
              FROM submission_feature_closure c
              JOIN submission_feature_security sfs ON sfs.submission_feature_id = c.target_submission_feature_id
              WHERE c.source_submission_feature_id = sf.submission_feature_id
                AND c.is_ancestor = true
                AND sfs.record_effective_date <= now()
                AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
            ) AS has_enforcing_row
          FROM submission_feature sf
          WHERE sf.submission_feature_id = ANY(${Object.values(fixture.features)}::integer[])
        )
        SELECT
          submission_feature_id,
          is_current,
          has_self_loop,
          CASE
            WHEN is_current THEN (has_enforcing_row OR NOT has_self_loop)
            ELSE has_enforcing_row_on_stored_ancestry
          END AS secured,
          CASE
            WHEN is_current THEN (
              NOT (has_enforcing_row OR NOT has_self_loop)
              OR (
                COALESCE(rb_contains((SELECT feature_ids FROM caller_grants), submission_feature_id), false)
                AND has_self_loop
              )
            )
            ELSE (NOT has_enforcing_row_on_stored_ancestry OR is_named_by_caller_scope)
          END AS accessible
        FROM w_feature;
      `,
      z.object({
        submission_feature_id: z.number(),
        is_current: z.boolean(),
        has_self_loop: z.boolean(),
        secured: z.boolean(),
        accessible: z.boolean()
      })
    );

    const byId = new Map(result.rows.map((row) => [row.submission_feature_id, row]));
    const before = {} as Record<FeatureLabel, BeforeAccess>;

    for (const label of FEATURE_LABELS) {
      const row = byId.get(fixture.features[label]);
      if (row === undefined) {
        return expect.fail(`the row-based check returned no row for ${label}`);
      }
      before[label] = {
        isCurrent: row.is_current,
        hasSelfLoop: row.has_self_loop,
        secured: row.secured,
        accessible: caller.kind === 'administrator' ? true : row.accessible
      };
    }

    return before;
  }

  /**
   * The fixture's features a search, download or map shows the caller: current, accessible, and with a closure row
   * for itself. The last only narrows the administrator's lists; for every other caller access already needs it.
   */
  const beforeVisibleLabels = (before: Record<FeatureLabel, BeforeAccess>): FeatureLabel[] =>
    FEATURE_LABELS.filter((label) => before[label].isCurrent && before[label].accessible && before[label].hasSelfLoop);

  /**
   * Which rule is on which fixture feature according to the rows: directly (a row on the feature) or by inheritance
   * (a row on an ancestor reached through `parent_submission_feature_id` inside the feature's upload). A rule held
   * both ways is direct. Only rows whose dates are active today count, as in the review lists.
   */
  async function computeBeforeRuleProvenance(fixture: Fixture): Promise<Record<FeatureLabel, RuleProvenance[]>> {
    const result = await connection.sql(
      SQL`
        WITH RECURSIVE w_ancestry AS (
          SELECT
            sf.submission_feature_id,
            sf.submission_upload_id,
            sf.submission_feature_id AS ancestor_id,
            sf.parent_submission_feature_id AS next_ancestor_id,
            0 AS depth
          FROM submission_feature sf
          WHERE sf.submission_feature_id = ANY(${Object.values(fixture.features)}::integer[])
          UNION ALL
          SELECT
            w_ancestry.submission_feature_id,
            w_ancestry.submission_upload_id,
            parent.submission_feature_id,
            parent.parent_submission_feature_id,
            w_ancestry.depth + 1
          FROM w_ancestry
          JOIN submission_feature parent
            ON parent.submission_feature_id = w_ancestry.next_ancestor_id
            AND parent.submission_upload_id = w_ancestry.submission_upload_id
        )
        SELECT
          w_ancestry.submission_feature_id,
          sfs.security_rule_id,
          bool_or(w_ancestry.depth = 0) AS is_direct
        FROM w_ancestry
        JOIN submission_feature_security sfs ON sfs.submission_feature_id = w_ancestry.ancestor_id
        WHERE sfs.record_effective_date <= now()
          AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
        GROUP BY w_ancestry.submission_feature_id, sfs.security_rule_id;
      `,
      z.object({ submission_feature_id: z.number(), security_rule_id: z.number(), is_direct: z.boolean() })
    );

    const before = {} as Record<FeatureLabel, RuleProvenance[]>;
    for (const label of FEATURE_LABELS) {
      before[label] = sortRules(
        result.rows
          .filter((row) => row.submission_feature_id === fixture.features[label])
          .map((row) => ({
            rule: requireRuleLabel(fixture, row.security_rule_id),
            provenance: row.is_direct ? ('direct' as const) : ('inherited' as const)
          }))
      );
    }

    return before;
  }

  /** The fixture features whose `record_end_date` is set. */
  async function getEndedFeatureIds(fixture: Fixture): Promise<number[]> {
    const result = await connection.sql(
      SQL`
        SELECT submission_feature_id
        FROM submission_feature
        WHERE submission_feature_id = ANY(${Object.values(fixture.features)}::integer[])
          AND record_end_date IS NOT NULL;
      `,
      z.object({ submission_feature_id: z.number() })
    );

    return result.rows.map((row) => row.submission_feature_id);
  }

  function requireRuleLabel(fixture: Fixture, securityRuleId: number): RuleLabel {
    const label = labelOfRule(fixture, securityRuleId);
    if (label === undefined) {
      return expect.fail(`security rule ${securityRuleId} is on a fixture feature and is not a fixture rule`);
    }

    return label;
  }

  const sortRules = (rules: RuleProvenance[]): RuleProvenance[] =>
    [...rules].sort((a, b) => RULE_LABELS.indexOf(a.rule) - RULE_LABELS.indexOf(b.rule));

  /** Delete the fixture's rows, leaving the bitmaps as the only record of its assignments. */
  async function deleteSecurityRows(fixture: Fixture): Promise<void> {
    await connection.sql(SQL`
      DELETE FROM submission_feature_security
      WHERE submission_feature_id = ANY(${Object.values(fixture.features)}::integer[]);
    `);

    expect(await countSecurityRows(fixture), 'submission_feature_security rows left on the fixture').to.equal(0);
  }

  // ── Readers ──────────────────────────────────────────────────────────

  /** The stored feature set of a download the user requested, built by the pipeline over the fixture's type. */
  async function storeDownloadFeatureSet(fixture: Fixture, requestedBy: number): Promise<number[]> {
    const policyId = await createPolicy(connection, `Read parity download policy ${randomUUID()}`);
    await createPolicyStatement(connection, policyId, `urn:*:${fixture.featureType}:*`);

    const { download_id } = await new DownloadService(connection).createDownload({
      policyId,
      format: 'parquet',
      requestedBy
    });
    const version = await new DownloadVersionRepository(connection).createDownloadVersion(
      download_id,
      null,
      'approved'
    );
    const source = await new DownloadRepository(connection).getDownloadSource(download_id);
    const pipelineService = new DownloadPipelineService(connection);
    const { statements } = await pipelineService.resolveParquetSchema(source);

    await pipelineService.storeDownloadVersionFeatureSet({
      downloadVersionId: version.download_version_id,
      source,
      statements
    });

    const stored = await connection.sql(
      SQL`
        SELECT rb_to_array(feature_ids) AS ids
        FROM download_version
        WHERE download_version_id = ${version.download_version_id};
      `,
      z.object({ ids: z.array(z.number()).nullable() })
    );
    const ids = stored.rows[0].ids;
    if (ids === null) {
      return expect.fail('the download version has no stored feature set after the build');
    }

    return ids;
  }

  /** The ids a feature id builder returns. */
  async function runFeatureIdsSubquery(subquery: ReturnType<typeof buildBroadFeatureTypeSubquery>): Promise<number[]> {
    const result = await connection.knex(subquery, z.object({ submission_feature_id: z.number() }));

    return result.rows.map((row) => row.submission_feature_id);
  }

  // ── AC11, per caller ─────────────────────────────────────────────────

  /** What each kind of caller is shown by the row-based check, by the fixture's design. Guards "before" itself. */
  const DESIGNED_VISIBLE: Record<CallerKind, FeatureLabel[]> = {
    anonymous: ['futureDated', 'ended', 'unsecured', 'successor'],
    noGrant: ['futureDated', 'ended', 'unsecured', 'successor'],
    grant: ['direct', 'inherited', 'several', 'futureDated', 'ended', 'unsecured', 'successor'],
    administrator: ['direct', 'inherited', 'several', 'futureDated', 'ended', 'unsecured', 'successor']
  };

  /** Build the fixture, compute "before" for the caller from the rows, then delete the rows. */
  async function arrange(
    kind: CallerKind
  ): Promise<{ fixture: Fixture; caller: Caller; before: Record<FeatureLabel, BeforeAccess> }> {
    const fixture = await seed();
    const caller = resolveCaller(fixture, kind);
    const before = await computeBeforeAccess(fixture, caller);

    expect(beforeVisibleLabels(before), `"before" for ${CALLER_TITLES[kind]}, from the rows`).to.deep.equal(
      DESIGNED_VISIBLE[kind]
    );
    expect(
      FEATURE_LABELS.filter((label) => before[label].secured),
      'features secured "before", from the rows'
    ).to.deep.equal(['direct', 'inherited', 'several', 'superseded', 'noClosure']);

    await deleteSecurityRows(fixture);

    return { fixture, caller, before };
  }

  for (const kind of CALLER_KINDS) {
    describe(`AC11 — ${CALLER_TITLES[kind]}`, () => {
      it(`AC11 search page, ${CALLER_TITLES[kind]}: the features on the page, and is_secured of each, equal "before"`, async () => {
        const { fixture, caller, before } = await arrange(kind);

        const page = await new SearchFeatureRepository(connection).searchFeaturesByExpressionTree(
          fixture.featureType,
          null,
          undefined,
          caller.searchContext,
          { submissionIds: fixture.submissionIds }
        );

        expect(
          labelled(
            fixture,
            page.map((row) => row.submission_feature_id)
          ),
          'features on the search page'
        ).to.deep.equal(beforeVisibleLabels(before));
        expect(
          page
            .map((row) => ({
              feature: labelOfFeature(fixture, row.submission_feature_id),
              is_secured: row.is_secured
            }))
            .sort((a, b) => String(a.feature).localeCompare(String(b.feature))),
          'is_secured of each feature on the search page'
        ).to.deep.equal(
          beforeVisibleLabels(before)
            .map((label) => ({ feature: label, is_secured: before[label].secured }))
            .sort((a, b) => a.feature.localeCompare(b.feature))
        );
      });

      it(`AC11 search count, ${CALLER_TITLES[kind]}: the count equals "before"`, async () => {
        const { fixture, caller, before } = await arrange(kind);

        const total = await new SearchFeatureRepository(connection).countFeaturesByExpressionTree(
          fixture.featureType,
          null,
          caller.searchContext,
          { submissionIds: fixture.submissionIds }
        );

        expect(total, 'search count').to.equal(beforeVisibleLabels(before).length);
      });

      it(`AC11 feature page, ${CALLER_TITLES[kind]}: each feature is returned or refused, and secured, as "before"`, async () => {
        const { fixture, caller, before } = await arrange(kind);

        const gate = new TeamAuthorizationRepository(connection);
        const repository = new SubmissionFeatureRepository(connection);
        const pages: Record<string, { returned: boolean; secured: boolean | null }> = {};

        for (const label of FEATURE_LABELS) {
          const featureId = fixture.features[label];
          // The route asks the access gate first; an administrator's read is not gated.
          const returned =
            caller.kind === 'administrator'
              ? true
              : await gate.isSubmissionFeatureAccessibleToUser(caller.systemUserId, featureId);

          pages[label] = {
            returned,
            secured: returned ? (await repository.getSubmissionFeatureById(featureId)).secured : null
          };
        }

        const expected: Record<string, { returned: boolean; secured: boolean | null }> = {};
        for (const label of FEATURE_LABELS) {
          expected[label] = {
            returned: before[label].accessible,
            secured: before[label].accessible ? before[label].secured : null
          };
        }

        expect(pages, 'feature pages: returned or refused, and secured').to.deep.equal(expected);
      });

      it(`AC11 download feature set, ${CALLER_TITLES[kind]}: the set equals "before"`, async () => {
        const { fixture, caller, before } = await arrange(kind);

        // A download belongs to a signed-in user, whose set the pipeline stores on the version. No download is
        // built for an anonymous caller, and an administrator's unfiltered set is a data release on a ticket; for
        // those two the set is read from the builder the pipeline selects a feature type's features with.
        const ids =
          caller.kind === 'noGrant' || caller.kind === 'grant'
            ? await storeDownloadFeatureSet(fixture, caller.systemUserId ?? expect.fail('a signed-in caller'))
            : await runFeatureIdsSubquery(buildBroadFeatureTypeSubquery(fixture.featureType, caller.filterUserId));

        expect(labelled(fixture, ids), 'download feature set').to.deep.equal(beforeVisibleLabels(before));
      });

      it(`AC11 map feature set, ${CALLER_TITLES[kind]}: the set equals "before"`, async () => {
        const { fixture, caller, before } = await arrange(kind);

        let ids: number[];
        if (caller.kind === 'administrator') {
          // A map session is minted for a user id or for an anonymous caller; it has no unrestricted form. The
          // unrestricted set is read from the subquery a session's feature set is built from.
          ids = await runFeatureIdsSubquery(
            buildSearchFeatureIdsSubquery(fixture.featureType, null, undefined, {
              submissionIds: fixture.submissionIds
            })
          );
        } else {
          const session = await new MartinContextService(connection).createOrReuseMartinContext(
            fixture.featureType,
            undefined,
            caller.systemUserId,
            fixture.submissionIds
          );
          const stored = await connection.sql(
            SQL`
              SELECT COALESCE(public.rb_to_array(feature_ids), '{}'::integer[]) AS ids
              FROM martin_context
              WHERE martin_context_id = ${session.martinContextId};
            `,
            z.object({ ids: z.array(z.number()) })
          );
          ids = stored.rows[0].ids;
        }

        expect(labelled(fixture, ids), "map session's feature set").to.deep.equal(beforeVisibleLabels(before));
      });
    });
  }

  // ── AC11, review lists (the same for every caller: they are an administrator's) ────────────────

  describe('AC11 — review lists', () => {
    it('AC11 review rule list (getSubmissionFeatureSecurityRules): each feature\'s rules and provenance equal "before"', async () => {
      const fixture = await seed();
      const before = await computeBeforeRuleProvenance(fixture);

      expect(before.direct, '"before" for the directly assigned feature, from the rows').to.deep.equal([
        { rule: 'direct', provenance: 'direct' }
      ]);
      expect(before.inherited, '"before" for the child, from the rows').to.deep.equal([
        { rule: 'direct', provenance: 'inherited' }
      ]);
      expect(before.several, '"before" for the feature under several rules, from the rows').to.deep.equal([
        { rule: 'severalA', provenance: 'direct' },
        { rule: 'severalB', provenance: 'direct' }
      ]);

      await deleteSecurityRows(fixture);

      const repository = new SubmissionFeatureSecurityRepository(connection);
      const after: Record<string, RuleProvenance[]> = {};
      const totals: Record<string, number> = {};
      for (const label of FEATURE_LABELS) {
        const result = await repository.getSubmissionFeatureSecurityRules(
          fixture.uploads[label].submissionUploadId,
          [fixture.features[label]],
          { keyword: fixture.ruleKeyword },
          REVIEW_PAGINATION
        );
        after[label] = sortRules(
          result.rules.map((rule) => ({
            rule: requireRuleLabel(fixture, rule.security_rule_id),
            provenance: rule.provenance
          }))
        );
        totals[label] = result.total;
      }

      expect(after, 'rules on each feature, with provenance').to.deep.equal(before);
      expect(totals, 'total rules on each feature').to.deep.equal(
        Object.fromEntries(FEATURE_LABELS.map((label) => [label, before[label].length]))
      );
    });

    it('AC11 review applied state (getSubmissionFeatureSecuritySelectedRules): the rules applied to each selected feature equal "before"', async () => {
      const fixture = await seed();
      // A rule reads as applied to a selected feature when the feature itself holds an active row for it. The state
      // is computed over the features a rule assignment can change, which an ended feature is not: selecting only
      // the superseded feature selects nothing, and no rule reads as applied.
      const provenance = await computeBeforeRuleProvenance(fixture);
      const endedFeatureIds = await getEndedFeatureIds(fixture);
      const before: Record<string, SelectedRules> = {};
      for (const label of FEATURE_LABELS) {
        before[label] = {
          listed: [...RULE_LABELS],
          applied: endedFeatureIds.includes(fixture.features[label])
            ? []
            : provenance[label].filter((rule) => rule.provenance === 'direct').map((rule) => rule.rule)
        };
      }
      expect(before.superseded.applied, '"before" for the superseded feature, from the rows').to.deep.equal([]);

      expect(before.direct.applied, '"before" for the directly assigned feature, from the rows').to.deep.equal([
        'direct'
      ]);
      expect(before.inherited.applied, '"before" for the child, from the rows').to.deep.equal([]);
      expect(before.several.applied, '"before" for the feature under several rules, from the rows').to.deep.equal([
        'severalA',
        'severalB'
      ]);

      await deleteSecurityRows(fixture);

      const repository = new SubmissionFeatureSecurityRepository(connection);
      const after: Record<string, SelectedRules> = {};
      for (const label of FEATURE_LABELS) {
        const result = await repository.getSubmissionFeatureSecuritySelectedRules(
          fixture.uploads[label].submissionId,
          fixture.uploads[label].submissionUploadId,
          { submissionFeatureIds: [fixture.features[label]], keyword: fixture.ruleKeyword },
          REVIEW_PAGINATION
        );
        const sorted = (rules: RuleLabel[]): RuleLabel[] =>
          [...rules].sort((a, b) => RULE_LABELS.indexOf(a) - RULE_LABELS.indexOf(b));

        after[label] = {
          listed: sorted(result.rules.map((rule) => requireRuleLabel(fixture, rule.security_rule_id))),
          applied: sorted(
            result.rules.filter((rule) => rule.applied).map((rule) => requireRuleLabel(fixture, rule.security_rule_id))
          )
        };
      }

      expect(after, 'the fixture rules listed, and those applied, for each selected feature').to.deep.equal(before);
    });
  });
});
