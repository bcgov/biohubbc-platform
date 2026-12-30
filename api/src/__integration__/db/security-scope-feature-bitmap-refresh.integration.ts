// Integration test for the per-submission refresh of a security scope's feature bitmap
// (SecurityScopeService.refreshScopeFeatureBitmapForSubmission) against the real database.
//
// Every scope here is `urn:*:<type>:*` over a feature type created for the test, so a full build
// only ever spans the test's own features and no existing scope matches them.
//
// Closure rows for the fixtures are written by hand rather than through the closure recompute, so
// the spec can hold shapes the recompute never produces together: a non-current feature that still
// has closure rows, and a current feature with ancestry rows but no self-loop.
//
// The first six tests write their rows in a transaction that is ROLLED BACK. The two tests under
// "with two connections" need rows other connections can see, so they COMMIT their fixture and
// delete it again in `afterEach`. What stays behind from those two: the audit_log entries the
// journal triggers write for the committed inserts and deletes.
//
// Run: make test-db
// Requires: make web (database must be running, migrations applied)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SecurityScopeUrn } from '../../services/access-policy/security-scope-service.interface';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import {
  buildFullScopeFeatureBitmap,
  createPolicy,
  createPolicyStatement,
  createTeam,
  createTeamPolicy,
  recomputeSecurityCoverage,
  secureFeature
} from '../helpers/test-rbac-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/**
 * The refresh method under test.
 */
interface ScopeFeatureBitmapRefresher {
  refreshScopeFeatureBitmapForSubmission(
    securityScopeId: string,
    urn: SecurityScopeUrn,
    submissionId: number
  ): Promise<void>;
}

function hasBitmapRefresh<T extends object>(service: T): service is T & ScopeFeatureBitmapRefresher {
  return (
    'refreshScopeFeatureBitmapForSubmission' in service &&
    typeof service.refreshScopeFeatureBitmapForSubmission === 'function'
  );
}

/**
 * A SecurityScopeService on the connection, narrowed to the refresh method. Throws when the service
 * does not have the method.
 */
function refreshServiceFor(connection: IDBConnection): SecurityScopeService & ScopeFeatureBitmapRefresher {
  const service = new SecurityScopeService(connection);

  if (!hasBitmapRefresh(service)) {
    throw new TypeError('SecurityScopeService.refreshScopeFeatureBitmapForSubmission is not a function');
  }

  return service;
}

interface SeededSubmission {
  submissionId: number;
  submissionUploadId: string;
  featureTypeName: string;
  parentId: number;
  childId: number;
  secondParentId: number;
  /** Every feature of the submission the scope grants after the first build, ascending. */
  builtIds: number[];
}

interface BuiltScope {
  securityScopeId: string;
  urn: SecurityScopeUrn;
  policyId: string;
  featureTypeName: string;
  submissions: SeededSubmission[];
}

/** A scope added to an existing fixture: its own policy and statement, bitmap built. */
interface AddedScope {
  securityScopeId: string;
  urn: SecurityScopeUrn;
  policyId: string;
}

/**
 * A scope naming one submission (`urn:<submission>:<type>:*`) with its bitmap built, and a security
 * review of the submission's upload.
 *
 *   parent (secured by the seeded rule)
 *   └── child                                   covered only through the parent's rule
 *   secondParent (secured by the seeded rule)
 *   └── secondChild
 */
interface ReviewedSubmissionScope extends BuiltScope {
  submission: SeededSubmission;
  secondChildId: number;
  submissionUploadReviewId: string;
}

/** The fixture of the rule-removal tests: three scopes holding submission A's ids, and one that holds none. */
interface RemovalFixture {
  submissionA: SeededSubmission;
  submissionUploadReviewId: string;
  /** `urn:*:<type 1>:*`, no team linked. Holds ids of A and B. */
  unlinkedWildcardScope: AddedScope;
  /** `urn:*:<type 2>:*`, a team linked. Holds ids of A and B. */
  linkedWildcardScope: AddedScope;
  /** `urn:<A>:<type 1>:*`. Holds ids of A only. */
  scopeNamingA: AddedScope;
  /** `urn:<C>:<type 3>:*`. Holds ids of a third submission only. */
  scopeNamingC: AddedScope;
  /** Ids of submission B in each wildcard bitmap, ascending. */
  idsOfBInUnlinkedWildcard: number[];
  idsOfBInLinkedWildcard: number[];
  /** `feature_ids::bytea` of the scope naming C, before any removal. */
  hexOfScopeNamingC: string;
}

/** The rule `secureFeature` assigns. */
const SEEDED_SECURITY_RULE_ID = 1;

describe('Security scope feature bitmap refresh (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
  });

  // Removing rule assignments publishes bitmap jobs; pg-boss is not running under this suite.
  beforeEach(() => {
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
  });

  afterEach(() => {
    sinon.restore();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * Insert one submission_feature under the given upload. `ended` makes the feature non-current
   * (published, then ended a day ago); `successorFeatureId` makes it superseded.
   */
  async function insertFeatureRow(
    db: IDBConnection,
    params: {
      submissionId: number;
      submissionUploadId: string;
      featureTypeName: string;
      parentFeatureId?: number;
      ended?: boolean;
      successorFeatureId?: number;
    }
  ): Promise<number> {
    const result = await db.sql(SQL`
      INSERT INTO submission_feature (
        submission_id,
        submission_upload_id,
        feature_type_id,
        parent_submission_feature_id,
        successor_submission_feature_id,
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
        ${params.successorFeatureId ?? null},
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
  async function insertClosureRow(db: IDBConnection, descendantId: number, ancestorId: number): Promise<void> {
    await db.sql(SQL`
      INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
      VALUES (${descendantId}, ${ancestorId}, true);
    `);
  }

  /**
   * Add a secured root feature with a closure self-loop to the submission. `ended` or
   * `successorFeatureId` leave everything else in place, so only the lifecycle state can keep the
   * feature out of a bitmap.
   */
  async function insertSecuredFeature(
    db: IDBConnection,
    submission: SeededSubmission,
    lifecycle: { ended?: boolean; successorFeatureId?: number } = {}
  ): Promise<number> {
    const featureId = await insertFeatureRow(db, {
      submissionId: submission.submissionId,
      submissionUploadId: submission.submissionUploadId,
      featureTypeName: submission.featureTypeName,
      ...lifecycle
    });

    // The closure row first: securing computes coverage from the closure as it stands.
    await insertClosureRow(db, featureId, featureId);
    await secureFeature(db, featureId);

    return featureId;
  }

  /**
   * End a feature a day ago, making it non-current. Its closure rows and security rule stay.
   */
  async function endFeature(db: IDBConnection, submissionFeatureId: number): Promise<void> {
    await db.sql(SQL`
      UPDATE submission_feature
      SET record_end_date = now() - INTERVAL '1 day'
      WHERE submission_feature_id = ${submissionFeatureId};
    `);
  }

  /**
   * One submission holding two secured roots of the scope's feature type, one of them with a child.
   *
   *   parent (secured)            current, self-loop
   *   └── child                   current, self-loop
   *   secondParent (secured)      current, self-loop
   *
   * @param {IDBConnection} db Connection to write on.
   * @param {string} featureTypeName Feature type of every feature.
   * @return {*}  {Promise<SeededSubmission>} The submission and its feature ids.
   */
  async function seedSubmission(db: IDBConnection, featureTypeName: string): Promise<SeededSubmission> {
    const submissionId = await createTestSubmission(db);
    const submissionUploadId = await createTestUpload(db, submissionId);
    const base = { submissionId, submissionUploadId, featureTypeName };

    const parentId = await insertFeatureRow(db, base);
    const childId = await insertFeatureRow(db, { ...base, parentFeatureId: parentId });
    const secondParentId = await insertFeatureRow(db, base);

    for (const featureId of [parentId, childId, secondParentId]) {
      await insertClosureRow(db, featureId, featureId);
    }

    await insertClosureRow(db, childId, parentId);

    // After the closure rows: securing computes coverage from the closure as it stands.
    await secureFeature(db, parentId);
    await secureFeature(db, secondParentId);

    return {
      submissionId,
      submissionUploadId,
      featureTypeName,
      parentId,
      childId,
      secondParentId,
      builtIds: [parentId, childId, secondParentId].sort((a, b) => a - b)
    };
  }

  /**
   * Create a feature type of its own, `submissionCount` submissions holding features of it, and a
   * `urn:*:<type>:*` scope referenced by an active ALLOW statement of an approved policy; then
   * build its bitmap in full.
   *
   * @param {IDBConnection} db Connection to write on.
   * @param {number} submissionCount How many submissions to seed.
   * @return {*}  {Promise<BuiltScope>} The scope and its seeded submissions.
   */
  async function seedBuiltScope(db: IDBConnection, submissionCount: number): Promise<BuiltScope> {
    const featureTypeName = `bitmap_refresh_${randomUUID().replace(/-/g, '_')}`;

    await db.sql(SQL`
      INSERT INTO feature_type (name, display_name, create_user)
      VALUES (${featureTypeName}, 'Bitmap refresh test type', ${db.systemUserId()});
    `);

    const submissions: SeededSubmission[] = [];

    for (let index = 0; index < submissionCount; index++) {
      submissions.push(await seedSubmission(db, featureTypeName));
    }

    const policyId = await createPolicy(db, `Bitmap refresh policy ${featureTypeName}`);
    const statementId = await createPolicyStatement(db, policyId, `urn:*:${featureTypeName}:*`);
    const statement = await db.sql(SQL`
      SELECT security_scope_id
      FROM policy_statement
      WHERE policy_statement_id = ${statementId};
    `);
    const securityScopeId: string = statement.rows[0].security_scope_id;

    const scopeService = new SecurityScopeService(db);
    const urn = await scopeService.resolveUrnForScope(securityScopeId);

    if (!urn) {
      throw new Error(`Fixture scope ${securityScopeId} does not resolve to a URN`);
    }

    await buildFullScopeFeatureBitmap(scopeService, securityScopeId, urn);

    // Fixture check: the full build holds every seeded feature of every submission, and nothing else.
    const built = await getBitmap(db, securityScopeId);
    const seededIds = submissions.flatMap((submission) => submission.builtIds).sort((a, b) => a - b);

    expect(built.ids, 'fixture: feature_ids after the first full build').to.eql(seededIds);

    return { securityScopeId, urn, policyId, featureTypeName, submissions };
  }

  async function getBitmap(
    db: IDBConnection,
    securityScopeId: string
  ): Promise<{ ids: number[]; hex: string; isRunOptimised: boolean }> {
    const result = await db.sql(SQL`
      SELECT
        rb_to_array(feature_ids) AS ids,
        encode(feature_ids::bytea, 'hex') AS hex,
        feature_ids::bytea = rb_runoptimize(feature_ids)::bytea AS is_run_optimised
      FROM security_scope
      WHERE security_scope_id = ${securityScopeId};
    `);
    const row = result.rows[0];

    return {
      ids: [...row.ids].sort((a: number, b: number) => a - b),
      hex: row.hex,
      isRunOptimised: row.is_run_optimised
    };
  }

  /**
   * The ids in the scope's bitmap that belong to the given submission, ascending.
   */
  async function getBitmapIdsOfSubmission(
    db: IDBConnection,
    securityScopeId: string,
    submissionId: number
  ): Promise<number[]> {
    const result = await db.sql(SQL`
      SELECT feature.submission_feature_id
      FROM security_scope scope
      JOIN submission_feature feature
        ON feature.submission_feature_id = ANY(rb_to_array(scope.feature_ids))
      WHERE scope.security_scope_id = ${securityScopeId}
        AND feature.submission_id = ${submissionId}
      ORDER BY feature.submission_feature_id;
    `);

    return result.rows.map((row) => row.submission_feature_id);
  }

  async function getScopeRowVersion(
    db: IDBConnection,
    securityScopeId: string
  ): Promise<{ xmin: string; ctid: string }> {
    const result = await db.sql(SQL`
      SELECT xmin::text AS xmin, ctid::text AS ctid
      FROM security_scope
      WHERE security_scope_id = ${securityScopeId};
    `);

    return { xmin: result.rows[0].xmin, ctid: result.rows[0].ctid };
  }

  async function insertFeatureType(db: IDBConnection): Promise<string> {
    const featureTypeName = `bitmap_refresh_${randomUUID().replace(/-/g, '_')}`;

    await db.sql(SQL`
      INSERT INTO feature_type (name, display_name, create_user)
      VALUES (${featureTypeName}, 'Bitmap refresh test type', ${db.systemUserId()});
    `);

    return featureTypeName;
  }

  /**
   * Add a scope for the URN, referenced by an active ALLOW statement of an approved policy of its
   * own; build its bitmap in full. `teamLinked` links a new team to the policy.
   *
   * @param {IDBConnection} db Connection to write on.
   * @param {string} urnText The scope's URN.
   * @param {{ teamLinked?: boolean }} [options={}] Whether to link a new team to the policy.
   * @return {*}  {Promise<AddedScope>} The added scope.
   */
  async function addBuiltScope(
    db: IDBConnection,
    urnText: string,
    options: { teamLinked?: boolean } = {}
  ): Promise<AddedScope> {
    const policyId = await createPolicy(db, `Bitmap refresh policy ${randomUUID()}`);
    const statementId = await createPolicyStatement(db, policyId, urnText);
    const statement = await db.sql(SQL`
      SELECT security_scope_id
      FROM policy_statement
      WHERE policy_statement_id = ${statementId};
    `);
    const securityScopeId: string = statement.rows[0].security_scope_id;

    if (options.teamLinked) {
      const teamId = await createTeam(db, `Bitmap refresh team ${randomUUID()}`);
      await createTeamPolicy(db, teamId, policyId);
      await new SecurityScopeRepository(db).insertTeamSecurityScopesForPolicy(teamId, policyId);
    }

    const scopeService = new SecurityScopeService(db);
    const urn = await scopeService.resolveUrnForScope(securityScopeId);

    if (!urn) {
      throw new Error(`Fixture scope ${securityScopeId} does not resolve to a URN`);
    }

    await buildFullScopeFeatureBitmap(scopeService, securityScopeId, urn);

    return { securityScopeId, urn, policyId };
  }

  /**
   * Open a security review of the upload, in progress.
   */
  async function insertSecurityReview(
    db: IDBConnection,
    submissionId: number,
    submissionUploadId: string
  ): Promise<string> {
    const review = await new SubmissionUploadReviewService(db).insertSubmissionUploadReview(submissionId, {
      submission_upload_id: submissionUploadId,
      name: `Bitmap refresh review ${randomUUID()}`,
      description: null,
      scope: SubmissionUploadReviewScope.SECURITY,
      status: SubmissionUploadReviewStatus.IN_PROGRESS,
      requested_by: null
    });

    return review.submission_upload_review_id;
  }

  /**
   * The security rule assignments on the given features, as `<feature id>:<rule id>`, ascending. Read from the
   * assignment bitmaps, whatever the rows' dates.
   */
  async function getRuleAssignments(db: IDBConnection, submissionFeatureIds: number[]): Promise<string[]> {
    const result = await db.sql(SQL`
      SELECT DISTINCT assigned.submission_feature_id, assignment.security_rule_id
      FROM submission_upload_security_assignment assignment
      CROSS JOIN LATERAL rb_iterate(
        rb_and(assignment.assigned_feature_ids, rb_build(${submissionFeatureIds}::integer[]))
      ) AS assigned(submission_feature_id)
      ORDER BY assigned.submission_feature_id, assignment.security_rule_id;
    `);

    return result.rows.map((row) => `${row.submission_feature_id}:${row.security_rule_id}`);
  }

  /**
   * Three scopes whose bitmaps hold submission A's ids — a wildcard scope with no team, a wildcard
   * scope a team is linked to, and a scope naming A — and a scope naming a third submission C. Both
   * wildcard bitmaps also hold ids of a second submission B. Each wildcard scope has a feature type
   * of its own, and so does C, so every bitmap holds only what is listed here.
   */
  async function seedRemovalFixture(db: IDBConnection): Promise<RemovalFixture> {
    // Type 1: A and B, under `urn:*:<type 1>:*` with no team linked.
    const typeOne = await seedBuiltScope(db, 2);
    const [submissionA, submissionB] = typeOne.submissions;

    // Type 2: one secured root in each of A and B, under `urn:*:<type 2>:*` with a team linked.
    const typeTwoName = await insertFeatureType(db);
    const typeTwoIdOfA = await insertSecuredFeature(db, { ...submissionA, featureTypeName: typeTwoName });
    const typeTwoIdOfB = await insertSecuredFeature(db, { ...submissionB, featureTypeName: typeTwoName });
    const linkedWildcardScope = await addBuiltScope(db, `urn:*:${typeTwoName}:*`, { teamLinked: true });

    const scopeNamingA = await addBuiltScope(db, `urn:${submissionA.submissionId}:${typeOne.featureTypeName}:*`);

    // Type 3: a third submission, under a scope naming it.
    const typeThree = await seedBuiltScope(db, 1);
    const [submissionC] = typeThree.submissions;
    const scopeNamingC = await addBuiltScope(db, `urn:${submissionC.submissionId}:${typeThree.featureTypeName}:*`);

    const submissionUploadReviewId = await insertSecurityReview(
      db,
      submissionA.submissionId,
      submissionA.submissionUploadId
    );

    // Fixture checks: every bitmap holds what the tests say it holds before a removal.
    const linkedBitmap = await getBitmap(db, linkedWildcardScope.securityScopeId);
    const bitmapNamingA = await getBitmap(db, scopeNamingA.securityScopeId);
    const bitmapNamingC = await getBitmap(db, scopeNamingC.securityScopeId);

    expect(linkedBitmap.ids, 'fixture: feature_ids of the team-linked wildcard scope').to.eql(
      [typeTwoIdOfA, typeTwoIdOfB].sort((a, b) => a - b)
    );
    expect(bitmapNamingA.ids, 'fixture: feature_ids of the scope naming A').to.eql(submissionA.builtIds);
    expect(bitmapNamingC.ids, 'fixture: feature_ids of the scope naming C').to.eql(submissionC.builtIds);

    return {
      submissionA,
      submissionUploadReviewId,
      unlinkedWildcardScope: typeOne,
      linkedWildcardScope,
      scopeNamingA,
      scopeNamingC,
      idsOfBInUnlinkedWildcard: submissionB.builtIds,
      idsOfBInLinkedWildcard: [typeTwoIdOfB],
      hexOfScopeNamingC: bitmapNamingC.hex
    };
  }

  /**
   * Read the four bitmaps on the connection and expect: none of the three that held A's ids holds
   * one, both wildcard bitmaps hold exactly B's ids, and the scope naming C is as it was.
   */
  async function expectSubmissionARevoked(db: IDBConnection, fixture: RemovalFixture): Promise<void> {
    const submissionId = fixture.submissionA.submissionId;

    expect(
      await getBitmapIdsOfSubmission(db, fixture.unlinkedWildcardScope.securityScopeId, submissionId),
      'ids of submission A in the wildcard bitmap with no team linked'
    ).to.eql([]);
    expect(
      await getBitmapIdsOfSubmission(db, fixture.linkedWildcardScope.securityScopeId, submissionId),
      'ids of submission A in the team-linked wildcard bitmap'
    ).to.eql([]);
    expect(
      await getBitmapIdsOfSubmission(db, fixture.scopeNamingA.securityScopeId, submissionId),
      'ids of submission A in the bitmap of the scope naming A'
    ).to.eql([]);

    const unlinkedBitmap = await getBitmap(db, fixture.unlinkedWildcardScope.securityScopeId);
    const linkedBitmap = await getBitmap(db, fixture.linkedWildcardScope.securityScopeId);
    const bitmapNamingC = await getBitmap(db, fixture.scopeNamingC.securityScopeId);

    expect(unlinkedBitmap.ids, 'feature_ids of the wildcard scope with no team linked').to.eql(
      fixture.idsOfBInUnlinkedWildcard
    );
    expect(linkedBitmap.ids, 'feature_ids of the team-linked wildcard scope').to.eql(fixture.idsOfBInLinkedWildcard);
    expect(bitmapNamingC.hex, 'feature_ids::bytea of the scope naming a third submission').to.equal(
      fixture.hexOfScopeNamingC
    );
  }

  /**
   * Create a feature type of its own, one submission of two secured parents with a child each, a
   * `urn:<submission>:<type>:*` scope with its bitmap built in full, and a
   * security review of the submission's upload.
   *
   * @param {IDBConnection} db Connection to write on.
   * @return {*}  {Promise<ReviewedSubmissionScope>} The scope, its submission and the review.
   */
  async function seedReviewedSubmissionScope(db: IDBConnection): Promise<ReviewedSubmissionScope> {
    const featureTypeName = await insertFeatureType(db);
    const seeded = await seedSubmission(db, featureTypeName);

    const secondChildId = await insertFeatureRow(db, {
      submissionId: seeded.submissionId,
      submissionUploadId: seeded.submissionUploadId,
      featureTypeName,
      parentFeatureId: seeded.secondParentId
    });
    await insertClosureRow(db, secondChildId, secondChildId);
    await insertClosureRow(db, secondChildId, seeded.secondParentId);
    // The closure gained rows under a secured feature, so coverage is recomputed, as the closure job does.
    await recomputeSecurityCoverage(db, seeded.submissionId);

    const submission: SeededSubmission = {
      ...seeded,
      builtIds: [...seeded.builtIds, secondChildId].sort((a, b) => a - b)
    };

    const scope = await addBuiltScope(db, `urn:${submission.submissionId}:${featureTypeName}:*`);
    const submissionUploadReviewId = await insertSecurityReview(
      db,
      submission.submissionId,
      submission.submissionUploadId
    );

    // Fixture check: the full build holds both parents and both children, and nothing else.
    const built = await getBitmap(db, scope.securityScopeId);

    expect(built.ids, 'fixture: feature_ids after the first full build').to.eql(submission.builtIds);

    return {
      ...scope,
      featureTypeName,
      submissions: [submission],
      submission,
      secondChildId,
      submissionUploadReviewId
    };
  }

  // ── Tests ────────────────────────────────────────────────────────────

  // AC5
  it('refreshing one submission leaves the ids of another submission in the same bitmap exactly as they were', async () => {
    const scope = await seedBuiltScope(connection, 2);
    const [submissionA, submissionB] = scope.submissions;

    const idsOfBBefore = await getBitmapIdsOfSubmission(connection, scope.securityScopeId, submissionB.submissionId);

    // Fixture check: the bitmap holds B's features before the refresh.
    expect(idsOfBBefore, 'fixture: ids of submission B before the refresh').to.eql(submissionB.builtIds);

    await endFeature(connection, submissionA.secondParentId);
    await insertSecuredFeature(connection, submissionA);

    await refreshServiceFor(connection).refreshScopeFeatureBitmapForSubmission(
      scope.securityScopeId,
      scope.urn,
      submissionA.submissionId
    );

    const idsOfBAfter = await getBitmapIdsOfSubmission(connection, scope.securityScopeId, submissionB.submissionId);

    expect(idsOfBAfter, 'ids of submission B after refreshing submission A').to.eql(idsOfBBefore);
  });

  // AC6
  it('a refresh stores the same run-optimised bitmap as a full build, without superseded, ended or self-loop-less features', async () => {
    const scope = await seedBuiltScope(connection, 2);
    const [submissionA] = scope.submissions;

    const newCurrentId = await insertSecuredFeature(connection, submissionA);
    const supersededId = await insertSecuredFeature(connection, submissionA, { successorFeatureId: newCurrentId });
    const endedId = await insertSecuredFeature(connection, submissionA, { ended: true });
    const noSelfLoopId = await insertFeatureRow(connection, {
      submissionId: submissionA.submissionId,
      submissionUploadId: submissionA.submissionUploadId,
      featureTypeName: submissionA.featureTypeName,
      parentFeatureId: submissionA.parentId
    });
    await insertClosureRow(connection, noSelfLoopId, submissionA.parentId);

    const service = refreshServiceFor(connection);

    await service.refreshScopeFeatureBitmapForSubmission(scope.securityScopeId, scope.urn, submissionA.submissionId);
    const refreshed = await getBitmap(connection, scope.securityScopeId);

    await buildFullScopeFeatureBitmap(service, scope.securityScopeId, scope.urn);
    const fullyBuilt = await getBitmap(connection, scope.securityScopeId);

    // Fixture check: the data change reaches a full build, so the comparison below is not between
    // two bitmaps that both missed it.
    expect(fullyBuilt.ids, 'fixture: full build holds the new current secured feature').to.include(newCurrentId);

    expect(refreshed.hex, 'feature_ids::bytea after the refresh vs after a full build').to.equal(fullyBuilt.hex);
    expect(refreshed.isRunOptimised, 'feature_ids::bytea = rb_runoptimize(feature_ids)::bytea after the refresh').to.be
      .true;
    expect(refreshed.ids, 'superseded feature').to.not.include(supersededId);
    expect(refreshed.ids, 'ended feature').to.not.include(endedId);
    expect(refreshed.ids, 'feature with ancestry rows but no closure self-loop').to.not.include(noSelfLoopId);
  });

  // AC7
  it('a refresh on unchanged data does not rewrite the scope row, and a refresh after a data change does', async () => {
    const scope = await seedBuiltScope(connection, 1);
    const [submissionA] = scope.submissions;
    const service = refreshServiceFor(connection);

    const before = await getScopeRowVersion(connection, scope.securityScopeId);

    await service.refreshScopeFeatureBitmapForSubmission(scope.securityScopeId, scope.urn, submissionA.submissionId);

    const afterUnchanged = await getScopeRowVersion(connection, scope.securityScopeId);

    expect(afterUnchanged.xmin, 'xmin after a refresh on unchanged data').to.equal(before.xmin);
    expect(afterUnchanged.ctid, 'ctid after a refresh on unchanged data').to.equal(before.ctid);

    // Control: the same read does see a row that the refresh writes.
    await insertSecuredFeature(connection, submissionA);

    await service.refreshScopeFeatureBitmapForSubmission(scope.securityScopeId, scope.urn, submissionA.submissionId);

    const afterChanged = await getScopeRowVersion(connection, scope.securityScopeId);

    expect(afterChanged.ctid, 'ctid after a refresh on changed data').to.not.equal(before.ctid);
  });

  // AC8
  it('running the same refresh twice stores the same bytes as running it once', async () => {
    const scope = await seedBuiltScope(connection, 2);
    const [submissionA] = scope.submissions;

    await endFeature(connection, submissionA.secondParentId);
    await insertSecuredFeature(connection, submissionA);

    const service = refreshServiceFor(connection);

    await service.refreshScopeFeatureBitmapForSubmission(scope.securityScopeId, scope.urn, submissionA.submissionId);
    const first = await getBitmap(connection, scope.securityScopeId);

    await service.refreshScopeFeatureBitmapForSubmission(scope.securityScopeId, scope.urn, submissionA.submissionId);
    const second = await getBitmap(connection, scope.securityScopeId);

    expect(second.hex, 'feature_ids::bytea after the second refresh').to.equal(first.hex);
  });

  // Discovery: the full build owns the first build.
  it('a refresh leaves a bitmap that was never built NULL', async () => {
    const scope = await seedBuiltScope(connection, 1);
    const [submissionA] = scope.submissions;

    await connection.sql(SQL`
      UPDATE security_scope
      SET feature_ids = NULL
      WHERE security_scope_id = ${scope.securityScopeId};
    `);

    await refreshServiceFor(connection).refreshScopeFeatureBitmapForSubmission(
      scope.securityScopeId,
      scope.urn,
      submissionA.submissionId
    );

    const result = await connection.sql(SQL`
      SELECT feature_ids IS NULL AS is_null
      FROM security_scope
      WHERE security_scope_id = ${scope.securityScopeId};
    `);

    expect(result.rows[0].is_null, 'feature_ids IS NULL after the refresh').to.be.true;
  });

  it('a full build starts a bitmap that was never built as empty, and leaves a built bitmap as it is', async () => {
    const scope = await seedBuiltScope(connection, 1);
    const service = new SecurityScopeService(connection);
    const built = await getBitmap(connection, scope.securityScopeId);

    await service.startScopeFeatureBitmapBuild(scope.securityScopeId);
    const afterStartOnBuilt = await getBitmap(connection, scope.securityScopeId);

    // A scope in use keeps what it grants while it is rebuilt.
    expect(afterStartOnBuilt.hex, 'feature_ids after starting a build of a built bitmap').to.equal(built.hex);

    await connection.sql(SQL`
      UPDATE security_scope
      SET feature_ids = NULL
      WHERE security_scope_id = ${scope.securityScopeId};
    `);
    await service.startScopeFeatureBitmapBuild(scope.securityScopeId);
    const afterStartOnNull = await getBitmap(connection, scope.securityScopeId);

    expect(afterStartOnNull.ids, 'feature_ids after starting a build of a NULL bitmap').to.eql([]);
  });

  it("a full build's batch replaces only the submissions after its cursor", async () => {
    const scope = await seedBuiltScope(connection, 2);
    const [submissionA, submissionB] = scope.submissions;
    expect(submissionA.submissionId, 'fixture: A is paged before B').to.be.lessThan(submissionB.submissionId);

    const newInA = await insertSecuredFeature(connection, submissionA);
    const newInB = await insertSecuredFeature(connection, submissionB);

    // The batch derives what the scope grants from its URN; no full build runs first.
    const lastSubmissionId = await new SecurityScopeService(connection).buildScopeFeatureBitmapBatch(
      scope.securityScopeId,
      scope.urn,
      submissionA.submissionId
    );
    const afterBatch = await getBitmap(connection, scope.securityScopeId);

    expect(lastSubmissionId, 'cursor after the batch').to.be.at.least(submissionB.submissionId);
    expect(afterBatch.ids, 'new feature of B, which is after the cursor').to.include(newInB);
    expect(afterBatch.ids, 'new feature of A, which is not after the cursor').to.not.include(newInA);
    expect(afterBatch.ids, "A's ids are left as they were").to.include.members(submissionA.builtIds);
  });

  // Discovery: zero rows updated is a normal result for the refresh.
  it('a refresh of a scope id that does not exist resolves and writes no other scope', async () => {
    const scope = await seedBuiltScope(connection, 1);
    const [submissionA] = scope.submissions;
    const missingScopeId = randomUUID();

    const before = await getScopeRowVersion(connection, scope.securityScopeId);

    await refreshServiceFor(connection).refreshScopeFeatureBitmapForSubmission(
      missingScopeId,
      scope.urn,
      submissionA.submissionId
    );

    const missing = await connection.sql(SQL`
      SELECT 1 FROM security_scope WHERE security_scope_id = ${missingScopeId};
    `);
    const after = await getScopeRowVersion(connection, scope.securityScopeId);

    expect(missing.rows, 'rows for the missing scope id').to.have.length(0);
    expect(after.ctid, 'ctid of the existing scope').to.equal(before.ctid);
  });

  // AC3
  it('removing one rule from a feature clears the submission from every matching bitmap before the change commits', async () => {
    const fixture = await seedRemovalFixture(connection);
    const { submissionA } = fixture;

    await new SubmissionUploadReviewSecurityService(connection).deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionA.submissionId,
      submissionA.submissionUploadId,
      fixture.submissionUploadReviewId,
      SEEDED_SECURITY_RULE_ID,
      [submissionA.parentId]
    );

    // Fixture check: the rule is gone from the selected feature and from no other.
    expect(
      await getRuleAssignments(connection, [submissionA.parentId, submissionA.secondParentId]),
      'fixture: rule assignments after the removal'
    ).to.eql([`${submissionA.secondParentId}:${SEEDED_SECURITY_RULE_ID}`]);

    await expectSubmissionARevoked(connection, fixture);
  });

  // AC3
  it("resetting a review's rule assignments clears the submission from every matching bitmap before the change commits", async () => {
    const fixture = await seedRemovalFixture(connection);
    const { submissionA } = fixture;

    await new SubmissionUploadReviewSecurityService(connection).deleteSubmissionUploadReviewSecurityAssignments(
      submissionA.submissionId,
      submissionA.submissionUploadId,
      fixture.submissionUploadReviewId
    );

    // Fixture check: the reset removed every assignment of the upload.
    expect(
      await getRuleAssignments(connection, [submissionA.parentId, submissionA.secondParentId]),
      'fixture: rule assignments after the reset'
    ).to.eql([]);

    await expectSubmissionARevoked(connection, fixture);
  });

  // AC4
  it('after the only rule covering a child is removed, the bitmap grants nothing the scope no longer covers, and a refresh restores what the scope still grants', async () => {
    const scope = await seedReviewedSubmissionScope(connection);
    const { submission } = scope;

    await new SubmissionUploadReviewSecurityService(connection).deleteSubmissionUploadReviewSecurityRuleAssignments(
      submission.submissionId,
      submission.submissionUploadId,
      scope.submissionUploadReviewId,
      SEEDED_SECURITY_RULE_ID,
      [submission.parentId]
    );

    // The scope still covers the second parent and its child; the first parent and its child are no longer
    // secured, so the scope grants neither.
    const stillGranted = [submission.secondParentId, scope.secondChildId].sort((a, b) => a - b);

    const afterRemoval = await getBitmap(connection, scope.securityScopeId);

    expect(
      afterRemoval.ids.filter((id) => !stillGranted.includes(id)),
      'ids in feature_ids that the scope no longer covers, after the removal and before the refresh'
    ).to.eql([]);
    expect(afterRemoval.ids, 'child covered only through the removed rule, before the refresh').to.not.include(
      submission.childId
    );

    await refreshServiceFor(connection).refreshScopeFeatureBitmapForSubmission(
      scope.securityScopeId,
      scope.urn,
      submission.submissionId
    );

    const afterRefresh = await getBitmap(connection, scope.securityScopeId);

    expect(afterRefresh.ids, 'feature_ids after the refresh vs features the scope still covers').to.eql(stillGranted);
  });

  describe('with two connections', function () {
    // Long enough for a lock wait that ends when the first connection commits; short enough that a
    // call that never returns fails the test instead of hanging the suite.
    this.timeout(30000);

    /** How long the second connection's call is left running before the first connection commits. */
    const OVERLAP_MS = 500;

    let firstConnection: IDBConnection | null;
    let secondConnection: IDBConnection | null;
    let committedScope: BuiltScope | null;

    beforeEach(() => {
      firstConnection = null;
      secondConnection = null;
      committedScope = null;
    });

    afterEach(async () => {
      // The first connection goes first: ending its transaction releases anything the second waits on.
      for (const openConnection of [firstConnection, secondConnection]) {
        if (openConnection) {
          await openConnection.rollback();
          openConnection.release();
        }
      }

      if (committedScope) {
        await deleteCommittedScope(committedScope);
      }
    });

    /**
     * Run `write` in a transaction of its own and commit it.
     */
    async function commitRows<T>(write: (db: IDBConnection) => Promise<T>): Promise<T> {
      const db = getAPIUserDBConnection();
      await db.open();

      try {
        const result = await write(db);
        await db.commit();

        return result;
      } catch (error) {
        await db.rollback();
        throw error;
      } finally {
        db.release();
      }
    }

    /**
     * Delete every row a committed `seedBuiltScope` fixture wrote, and every feature later added to
     * its submissions, in foreign-key order. The shared 'SIMS' contributor and 'Integration Ticket
     * Team' the submission helpers reuse are not the fixture's and are left alone.
     */
    async function deleteCommittedScope(scope: BuiltScope): Promise<void> {
      const submissionIds = scope.submissions.map((submission) => submission.submissionId);

      await commitRows(async (db) => {
        const uploads = await db.sql(SQL`
          SELECT upload_id, team_id, ticket_id
          FROM submission_upload
          WHERE submission_id = ANY(${submissionIds}::integer[]);
        `);
        const submissionTeams = await db.sql(SQL`
          SELECT team_id
          FROM submission
          WHERE submission_id = ANY(${submissionIds}::integer[]);
        `);
        const uploadIds: string[] = uploads.rows.map((row) => row.upload_id);
        const ticketIds: string[] = uploads.rows.map((row) => row.ticket_id);
        const teamIds: string[] = [...uploads.rows, ...submissionTeams.rows].map((row) => row.team_id);

        await db.sql(SQL`DELETE FROM policy_statement WHERE policy_id = ${scope.policyId};`);
        await db.sql(SQL`DELETE FROM policy WHERE policy_id = ${scope.policyId};`);
        await db.sql(SQL`DELETE FROM security_scope WHERE security_scope_id = ${scope.securityScopeId};`);

        await db.sql(SQL`
          DELETE FROM submission_upload_security_assignment
          WHERE submission_upload_id IN (
            SELECT submission_upload_id FROM submission_upload WHERE submission_id = ANY(${submissionIds}::integer[])
          );
        `);
        await db.sql(SQL`
          DELETE FROM submission_feature_security
          WHERE submission_feature_id IN (
            SELECT submission_feature_id FROM submission_feature WHERE submission_id = ANY(${submissionIds}::integer[])
          );
        `);
        await db.sql(SQL`
          DELETE FROM submission_feature_closure
          WHERE source_submission_feature_id IN (
            SELECT submission_feature_id FROM submission_feature WHERE submission_id = ANY(${submissionIds}::integer[])
          );
        `);
        await db.sql(SQL`
          UPDATE submission_feature
          SET parent_submission_feature_id = NULL, successor_submission_feature_id = NULL
          WHERE submission_id = ANY(${submissionIds}::integer[]);
        `);
        await db.sql(SQL`DELETE FROM submission_feature WHERE submission_id = ANY(${submissionIds}::integer[]);`);
        await db.sql(SQL`DELETE FROM submission_upload WHERE submission_id = ANY(${submissionIds}::integer[]);`);
        await db.sql(SQL`DELETE FROM submission WHERE submission_id = ANY(${submissionIds}::integer[]);`);

        await db.sql(SQL`DELETE FROM ticket_status WHERE ticket_id = ANY(${ticketIds}::uuid[]);`);
        await db.sql(SQL`DELETE FROM ticket WHERE ticket_id = ANY(${ticketIds}::uuid[]);`);
        await db.sql(SQL`DELETE FROM upload WHERE upload_id = ANY(${uploadIds}::uuid[]);`);
        await db.sql(SQL`DELETE FROM team_member WHERE team_id = ANY(${teamIds}::uuid[]);`);
        await db.sql(SQL`DELETE FROM team WHERE team_id = ANY(${teamIds}::uuid[]);`);
        await db.sql(SQL`DELETE FROM feature_type WHERE name = ${scope.featureTypeName};`);
      });
    }

    /**
     * Open a connection with a transaction of its own.
     */
    async function openConnection(): Promise<IDBConnection> {
      const db = getAPIUserDBConnection();
      await db.open();

      return db;
    }

    // AC9
    it('refreshes of two submissions on one scope from overlapping transactions leave both submissions refreshed ids in the bitmap', async () => {
      const scope = await commitRows((db) => seedBuiltScope(db, 2));
      committedScope = scope;
      const [submissionA, submissionB] = scope.submissions;

      const added = await commitRows(async (db) => {
        const newIdOfA = await insertSecuredFeature(db, submissionA);
        const newIdOfB = await insertSecuredFeature(db, submissionB);

        return { newIdOfA, newIdOfB };
      });

      firstConnection = await openConnection();
      secondConnection = await openConnection();

      // Connection 1 refreshes A and stays open.
      await refreshServiceFor(firstConnection).refreshScopeFeatureBitmapForSubmission(
        scope.securityScopeId,
        scope.urn,
        submissionA.submissionId
      );

      // Connection 2 starts refreshing B while connection 1's transaction is still open.
      const pending = refreshServiceFor(secondConnection).refreshScopeFeatureBitmapForSubmission(
        scope.securityScopeId,
        scope.urn,
        submissionB.submissionId
      );
      // Awaited below; this only keeps an early rejection from being reported as unhandled.
      pending.catch(() => undefined);

      await delay(OVERLAP_MS);
      await firstConnection.commit();
      await pending;
      await secondConnection.commit();

      const bitmap = await getBitmap(connection, scope.securityScopeId);

      expect(bitmap.ids, 'new id of submission A').to.include(added.newIdOfA);
      expect(bitmap.ids, 'new id of submission B').to.include(added.newIdOfB);
    });

    // AC11
    it('a full build started while a refresh is uncommitted does not undo the refresh', async () => {
      const scope = await commitRows((db) => seedBuiltScope(db, 1));
      committedScope = scope;
      const [submissionA] = scope.submissions;

      firstConnection = await openConnection();
      secondConnection = await openConnection();

      // Connection 1: change A's features and refresh A, uncommitted.
      const newId = await insertSecuredFeature(firstConnection, submissionA);
      const endedId = submissionA.secondParentId;
      await endFeature(firstConnection, endedId);

      await refreshServiceFor(firstConnection).refreshScopeFeatureBitmapForSubmission(
        scope.securityScopeId,
        scope.urn,
        submissionA.submissionId
      );

      // Connection 2: start a full build of the same scope.
      const pending = buildFullScopeFeatureBitmap(
        new SecurityScopeService(secondConnection),
        scope.securityScopeId,
        scope.urn
      );
      // Awaited below; this only keeps an early rejection from being reported as unhandled.
      pending.catch(() => undefined);

      await delay(OVERLAP_MS);
      await firstConnection.commit();
      await pending;
      await secondConnection.commit();

      const afterBoth = await getBitmap(connection, scope.securityScopeId);

      expect(afterBoth.ids, 'new id of submission A').to.include(newId);
      expect(afterBoth.ids, 'ended id of submission A').to.not.include(endedId);

      // One more full build on the same data, on a connection that is rolled back before the cleanup
      // hook runs: the build holds the scope's row lock, which the hook's DELETE would wait on.
      const rebuildConnection = getAPIUserDBConnection();
      await rebuildConnection.open();
      let rebuilt: Awaited<ReturnType<typeof getBitmap>>;

      try {
        await buildFullScopeFeatureBitmap(
          new SecurityScopeService(rebuildConnection),
          scope.securityScopeId,
          scope.urn
        );
        rebuilt = await getBitmap(rebuildConnection, scope.securityScopeId);
      } finally {
        await rebuildConnection.rollback();
        rebuildConnection.release();
      }

      expect(afterBoth.hex, 'feature_ids::bytea after both commits vs after one more full build').to.equal(rebuilt.hex);
    });

    // AC12
    it('a refresh started while a rule removal is uncommitted does not put the revoked parent or child back', async () => {
      const scope = await commitRows((db) => seedReviewedSubmissionScope(db));
      committedScope = scope;
      const { submission } = scope;

      try {
        firstConnection = await openConnection();
        secondConnection = await openConnection();

        // Connection 1: remove the rule from the parent, uncommitted.
        await new SubmissionUploadReviewSecurityService(
          firstConnection
        ).deleteSubmissionUploadReviewSecurityRuleAssignments(
          submission.submissionId,
          submission.submissionUploadId,
          scope.submissionUploadReviewId,
          SEEDED_SECURITY_RULE_ID,
          [submission.parentId]
        );

        // Connection 2: start a refresh of the same submission.
        const pending = refreshServiceFor(secondConnection).refreshScopeFeatureBitmapForSubmission(
          scope.securityScopeId,
          scope.urn,
          submission.submissionId
        );
        // Awaited below; this only keeps an early rejection from being reported as unhandled.
        pending.catch(() => undefined);

        await delay(OVERLAP_MS);
        await firstConnection.commit();
        await pending;
        await secondConnection.commit();

        const bitmap = await getBitmap(connection, scope.securityScopeId);

        expect(bitmap.ids, 'every id but the parent the rule was removed from and its child').to.eql(
          submission.builtIds.filter((id) => id !== submission.parentId && id !== submission.childId)
        );
      } finally {
        // The review is this test's own committed row, and the cleanup hook's delete of the upload
        // would fail on it. Both transactions end first, the first connection's before the second's,
        // so nothing holds a lock on the scope or waits on one when the rows are deleted.
        for (const openedConnection of [firstConnection, secondConnection]) {
          if (openedConnection) {
            await openedConnection.rollback();
            openedConnection.release();
          }
        }

        firstConnection = null;
        secondConnection = null;

        await commitRows((db) =>
          db.sql(SQL`
            DELETE FROM submission_upload_review
            WHERE submission_upload_review_id = ${scope.submissionUploadReviewId}::uuid;
          `)
        );
      }
    });

    // Discovery: a removal waits for a scope's first full build, then clears what the build wrote.
    it('a rule removal started while the first full build of a scope is uncommitted clears the revoked parent and child from the bitmap that build writes', async () => {
      const scope = await commitRows(async (db) => {
        const seeded = await seedReviewedSubmissionScope(db);

        // A scope that was never built: other connections see a NULL bitmap until the build commits.
        await db.sql(SQL`
          UPDATE security_scope
          SET feature_ids = NULL
          WHERE security_scope_id = ${seeded.securityScopeId};
        `);

        return seeded;
      });
      committedScope = scope;
      const { submission } = scope;

      try {
        firstConnection = await openConnection();
        secondConnection = await openConnection();

        // Connection 1: the scope's first full build, uncommitted.
        await buildFullScopeFeatureBitmap(new SecurityScopeService(firstConnection), scope.securityScopeId, scope.urn);

        // Fixture checks: the build wrote the parent and the child, and nobody else sees them yet.
        const built = await getBitmap(firstConnection, scope.securityScopeId);
        const committed = await connection.sql(SQL`
          SELECT feature_ids IS NULL AS is_null
          FROM security_scope
          WHERE security_scope_id = ${scope.securityScopeId};
        `);

        expect(built.ids, 'fixture: feature_ids written by the uncommitted full build').to.eql(submission.builtIds);
        expect(committed.rows[0].is_null, 'fixture: committed feature_ids IS NULL while the build is open').to.be.true;

        // Connection 2: start removing the rule that is the only cover of the child.
        const pending = new SubmissionUploadReviewSecurityService(
          secondConnection
        ).deleteSubmissionUploadReviewSecurityRuleAssignments(
          submission.submissionId,
          submission.submissionUploadId,
          scope.submissionUploadReviewId,
          SEEDED_SECURITY_RULE_ID,
          [submission.parentId]
        );
        // Awaited below; this only keeps an early rejection from being reported as unhandled.
        pending.catch(() => undefined);

        await delay(OVERLAP_MS);
        await firstConnection.commit();
        await pending;
        await secondConnection.commit();

        const bitmap = await getBitmap(connection, scope.securityScopeId);

        expect(
          bitmap.ids.filter((id) => id === submission.parentId || id === submission.childId),
          'the parent the rule was removed from and its child, in feature_ids'
        ).to.eql([]);
      } finally {
        // As in the test above: both transactions end, the first connection's before the second's, so
        // nothing holds a lock on the scope when the review and then the fixture rows are deleted.
        for (const openedConnection of [firstConnection, secondConnection]) {
          if (openedConnection) {
            await openedConnection.rollback();
            openedConnection.release();
          }
        }

        firstConnection = null;
        secondConnection = null;

        await commitRows((db) =>
          db.sql(SQL`
            DELETE FROM submission_upload_review
            WHERE submission_upload_review_id = ${scope.submissionUploadReviewId}::uuid;
          `)
        );
      }
    });
  });
});
