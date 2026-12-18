// Integration test for the cascaded coverage recomputed by the closure job.
//
// Approving an upload publishes its features and deletes the submission's closure; the closure job then rebuilds
// it. The job must recompute the coverage of every assignment row of the submission in the same transaction, so a
// new child under a secured parent is covered from the moment it is available, and a failed recompute leaves it
// hidden. These tests publish uploads through reconciliation, approval and the real job handler.
//
// The handler runs on the test's own transaction, inside a savepoint that stands in for its own transaction, so
// its commit and rollback behave as in production and everything is rolled back after each test.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import { randomBytes, randomUUID } from 'node:crypto';
import PgBoss from 'pg-boss';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import {
  dbDependencies,
  defaultPoolConfig,
  getAPIUserDBConnection,
  IDBConnection,
  initDBPool
} from '../../database/db';
import { SearchFeatureSecurityContext } from '../../models/search';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import {
  computeSubmissionFeatureClosureJobHandler,
  IComputeSubmissionFeatureClosureJobData
} from '../../queue/jobs/compute-submission-feature-closure-job';
import { TeamAuthorizationRepository } from '../../repositories/authorization/team-authorization-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { isEffectivelySecured } from '../../repositories/sql-fragments';
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionUploadReconciliationService } from '../../services/reconciliation/submission-upload-reconciliation-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionValidationService } from '../../services/submission-validation-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { featureTypeIdByName } from '../helpers/test-feature-property-helpers';
import { addTestGeometry, findSpatialAssignmentId } from '../helpers/test-martin-tile-helpers';
import {
  getSecurityCoverageParityMismatches,
  getSecurityCoverageRows
} from '../helpers/test-security-assignment-helpers';
import {
  createTestFeature,
  createTestSubmission,
  createTestUploadWithFeatures
} from '../helpers/test-submission-helpers';

/** The feature type searched, counted and drawn on tiles. */
const SEARCHED_TYPE = 'species_observation';

/** One feature of an upload, as submitted. */
interface UploadedFeature {
  /** The fixture's name for the feature. Also its source id, unless `sourceId` is set. */
  name: string;
  type: string;
  /** Source id of the parent, in this upload or published by an earlier one. */
  parent?: string;
  /** Set to the source id of a published feature to replace it. */
  sourceId?: string;
}

/** Feature names held by each assignment row of the submission, keyed by the name of the row's rule. */
type NamesByRule = Record<string, string[]>;

/** What one caller gets back from each read path, as feature names. */
interface VisibleFeatures {
  search: string[];
  count: number;
  byId: string[];
  tiles: string[];
}

describe('Submission upload security coverage kept by the closure job (integration)', function () {
  this.timeout(60000);

  let connection: IDBConnection;
  let submissionId: number;
  /** Feature ids of the fixture by name, and the reverse. */
  let featureIds: Map<string, number>;
  let featureNames: Map<number, string>;
  let ruleIds: Map<string, number>;
  let ruleNames: Map<number, string>;
  let reviewIds: Map<string, string>;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // No queue runs in these tests. The closure job is run by the tests themselves.
    const published = { status: 'published' as const, jobId: 'stub-job-id' };
    sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob').resolves(published);
    sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob').resolves(published);
    sinon.stub(SubmissionUploadService.dependencies, 'publishApproveSubmissionUploadJob').resolves(published);
    sinon.stub(SubmissionUploadService.dependencies, 'publishComputeSubmissionFeatureClosureJob').resolves(published);

    connection = getAPIUserDBConnection();
    await connection.open();

    featureIds = new Map();
    featureNames = new Map();
    ruleIds = new Map();
    ruleNames = new Map();
    reviewIds = new Map();
    submissionId = await createTestSubmission(connection);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /** The id of a fixture feature. */
  function idOf(name: string): number {
    const id = featureIds.get(name);
    if (id === undefined) {
      throw new Error(`No fixture feature named ${name}`);
    }
    return id;
  }

  /** The sorted fixture names of feature ids. An id outside the fixture is kept as a number in the text. */
  function namesOf(ids: number[]): string[] {
    return ids.map((id) => featureNames.get(id) ?? `unknown ${id}`).sort();
  }

  function rememberFeature(name: string, id: number): void {
    featureIds.set(name, id);
    featureNames.set(id, name);
  }

  /**
   * Create an upload that is ready for approval: its features are reconciled against the published ones, the rules
   * of the features they replace are copied, as the reconcile job does, and its validation is completed.
   */
  async function createReconciledUpload(features: UploadedFeature[]): Promise<string> {
    const uploadId = await createTestUploadWithFeatures(connection, submissionId, SEARCHED_TYPE, [], 'indexed');

    for (const feature of features) {
      const sourceId = feature.sourceId ?? feature.name;
      const data = JSON.stringify({ id: sourceId, type: feature.type, properties: {}, parent: feature.parent });
      const result = await connection.sql(SQL`
        INSERT INTO submission_feature
          (submission_id, submission_upload_id, feature_type_id, source_id, content_hash, data, data_byte_size)
        VALUES (
          ${submissionId},
          ${uploadId}::uuid,
          ${await featureTypeIdByName(connection, feature.type)},
          ${sourceId},
          ${randomBytes(32).toString('hex')},
          ${data}::jsonb,
          500
        )
        RETURNING submission_feature_id;
      `);
      rememberFeature(feature.name, result.rows[0].submission_feature_id);
    }

    await new SubmissionUploadReconciliationService(connection).reconcileSubmissionFeatures(uploadId);
    await new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
      submissionId,
      uploadId
    );

    const validationService = new SubmissionValidationService(connection);
    const validationJobId = randomUUID();
    await validationService.createSubmissionValidation(uploadId, submissionId, validationJobId);
    await validationService.updateSubmissionValidationStatus(validationJobId, 'completed', {});

    return uploadId;
  }

  /** Approve an upload: record the decision, then apply it as the approval job does. */
  async function approve(uploadId: string): Promise<void> {
    const service = new SubmissionUploadService(connection);
    await service.updateSubmissionUploadDecision(uploadId, { decision: 'approved' });
    await service.applySubmissionUploadApproval(uploadId);
  }

  /**
   * Run the closure job handler once, as pg-boss does. Its transaction is a savepoint of the test's transaction.
   */
  async function runClosureJob(uploadId: string): Promise<void> {
    const jobConnection: IDBConnection = {
      ...connection,
      open: async () => {
        await connection.sql(SQL`SAVEPOINT closure_job;`);
      },
      commit: async () => {
        await connection.sql(SQL`RELEASE SAVEPOINT closure_job;`);
      },
      rollback: async () => {
        await connection.sql(SQL`ROLLBACK TO SAVEPOINT closure_job;`);
      },
      release: () => undefined
    };
    const connectionStub = sinon.stub(dbDependencies, 'getAPIUserDBConnection').returns(jobConnection);

    try {
      await computeSubmissionFeatureClosureJobHandler([
        {
          id: randomUUID(),
          name: 'compute-submission-feature-closure',
          data: { submissionUploadId: uploadId }
        } as PgBoss.Job<IComputeSubmissionFeatureClosureJobData>
      ]);
      expect(connectionStub.called, 'the job ran on the test transaction').to.equal(true);
    } finally {
      connectionStub.restore();
    }
  }

  /** Publish an upload in full: approval, then a closure job that succeeds. */
  async function publishUpload(features: UploadedFeature[]): Promise<string> {
    const uploadId = await createReconciledUpload(features);
    await approve(uploadId);
    await runClosureJob(uploadId);
    return uploadId;
  }

  /** Assign a rule to features of one upload through its security review, creating the rule on first use. */
  async function assignRule(ruleName: string, uploadId: string, names: string[]): Promise<void> {
    let ruleId = ruleIds.get(ruleName);
    if (ruleId === undefined) {
      const result = await connection.sql(SQL`
        INSERT INTO security_rule (name, description, security_category_id, is_active)
        VALUES (
          ${`Coverage closure job test ${randomUUID()}`},
          'Coverage closure job test rule',
          (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
          true
        )
        RETURNING security_rule_id;
      `);
      ruleId = result.rows[0].security_rule_id as number;
      ruleIds.set(ruleName, ruleId);
      ruleNames.set(ruleId, ruleName);
    }

    let reviewId = reviewIds.get(uploadId);
    if (reviewId === undefined) {
      const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(submissionId, {
        submission_upload_id: uploadId,
        name: 'Manual review',
        description: null,
        scope: SubmissionUploadReviewScope.SECURITY,
        status: SubmissionUploadReviewStatus.IN_PROGRESS,
        requested_by: null
      });
      reviewId = review.submission_upload_review_id;
      reviewIds.set(uploadId, reviewId);
    }

    await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      uploadId,
      reviewId,
      ruleId,
      names.map(idOf)
    );
  }

  /**
   * Move a rule's assignments to other dates, given in days from today, on the bitmap row and on the per-feature
   * rows alike. No code writes these dates.
   */
  async function setRuleDates(ruleName: string, effectiveInDays: number, endInDays: number | null): Promise<void> {
    const ruleId = ruleIds.get(ruleName);
    const bitmapRows = await connection.sql(SQL`
      UPDATE submission_upload_security_assignment
      SET record_effective_date = current_date + ${effectiveInDays}::integer,
          record_end_date = current_date + ${endInDays}::integer
      WHERE security_rule_id = ${ruleId};
    `);
    const featureRows = await connection.sql(SQL`
      UPDATE submission_feature_security
      SET record_effective_date = current_date + ${effectiveInDays}::integer,
          record_end_date = current_date + ${endInDays}::integer
      WHERE security_rule_id = ${ruleId};
    `);
    expect(bitmapRows.rowCount, `bitmap rows of rule ${ruleName}`).to.equal(1);
    expect(featureRows.rowCount, `per-feature rows of rule ${ruleName}`).to.be.greaterThan(0);
  }

  /** Read the stored coverage of every row of the submission, by rule and feature name. */
  async function getStoredCoverage(): Promise<NamesByRule> {
    const rows = await getSecurityCoverageRows(connection, submissionId);
    return Object.fromEntries(
      rows.map((row) => [ruleNames.get(row.security_rule_id), namesOf(row.coverage_feature_ids ?? [])])
    );
  }

  /**
   * Assert that every row of the submission stores the expected coverage, which is also what a fresh computation
   * gives. The fresh one is compared first: a failure there is a wrong fixture, not a wrong coverage.
   */
  async function expectCoverage(expected: NamesByRule): Promise<void> {
    const rows = await getSecurityCoverageRows(connection, submissionId);
    expect(rows, 'number of assignment rows').to.have.lengthOf(Object.keys(expected).length);
    expect(
      Object.fromEntries(rows.map((row) => [ruleNames.get(row.security_rule_id), namesOf(row.expected_feature_ids)])),
      'fresh coverage'
    ).to.eql(expected);
    expect(await getStoredCoverage(), 'stored coverage').to.eql(expected);
  }

  /** Count the closure rows whose source is a feature of the submission. */
  async function countClosureRows(): Promise<number> {
    const result = await connection.sql(SQL`
      SELECT count(*)::integer AS count
      FROM submission_feature_closure closure
      JOIN submission_feature sf ON sf.submission_feature_id = closure.source_submission_feature_id
      WHERE sf.submission_id = ${submissionId};
    `);
    return result.rows[0].count;
  }

  /** Whether the closure holds an ancestor row from one feature to another. */
  async function hasAncestorRow(source: string, target: string): Promise<boolean> {
    const result = await connection.sql(SQL`
      SELECT 1 FROM submission_feature_closure
      WHERE source_submission_feature_id = ${idOf(source)}
        AND target_submission_feature_id = ${idOf(target)}
        AND is_ancestor = true;
    `);
    return result.rows.length === 1;
  }

  /** The named features that today's check calls secured. */
  async function getEffectivelySecured(names: string[]): Promise<string[]> {
    const result = await connection.sql(
      SQL`
        SELECT sf.submission_feature_id
        FROM submission_feature sf
        WHERE sf.submission_feature_id = ANY(${names.map(idOf)}::integer[])
          AND `
        .append(isEffectivelySecured('sf.submission_feature_id'))
        .append(SQL`;`)
    );
    return namesOf(result.rows.map((row) => row.submission_feature_id));
  }

  describe('AC4 — coverage is ready with the closure', () => {
    let laterUploadId: string;

    /** The fresh coverage of each row once the later upload is available. */
    const expectedCoverage: NamesByRule = {
      active: ['child', 'grandchild', 'parent', 'sibling'],
      future: ['child', 'grandchild', 'parent', 'sibling'],
      ended: ['child', 'grandchild', 'parent', 'sibling'],
      secondUpload: ['site', 'siteChild'],
      laterUpload: ['own', 'ownChild']
    };

    // Three uploads. The first two are published and have secured features; the later one, which the job runs for,
    // is reconciled only. It adds descendants to secured features of both earlier uploads and has a row of its own.
    beforeEach(async () => {
      const firstUploadId = await publishUpload([
        { name: 'parent', type: 'survey' },
        { name: 'sibling', type: SEARCHED_TYPE, parent: 'parent' },
        { name: 'unsecured', type: 'survey' }
      ]);
      await assignRule('active', firstUploadId, ['parent']);
      await assignRule('future', firstUploadId, ['parent']);
      await assignRule('ended', firstUploadId, ['parent']);
      await setRuleDates('future', 30, null);
      await setRuleDates('ended', -10, -5);

      const secondUploadId = await publishUpload([{ name: 'site', type: 'sample_site' }]);
      await assignRule('secondUpload', secondUploadId, ['site']);

      laterUploadId = await createReconciledUpload([
        { name: 'child', type: SEARCHED_TYPE, parent: 'parent' },
        { name: 'grandchild', type: 'measurement', parent: 'child' },
        { name: 'siteChild', type: SEARCHED_TYPE, parent: 'site' },
        { name: 'own', type: 'survey' },
        { name: 'ownChild', type: 'measurement', parent: 'own' }
      ]);
      await assignRule('laterUpload', laterUploadId, ['own']);
    });

    /** Store a coverage that both lacks features it should hold and holds one it should not, on every row. */
    async function makeCoverageOutOfDate(): Promise<void> {
      await connection.sql(SQL`
        UPDATE submission_upload_security_assignment assignment
        SET coverage_feature_ids = rb_build(ARRAY[${idOf('unsecured')}]::integer[])
        FROM submission_upload su
        WHERE su.submission_upload_id = assignment.submission_upload_id
          AND su.submission_id = ${submissionId};
      `);
      const stored = await getStoredCoverage();
      expect(stored).to.eql(Object.fromEntries(Object.keys(expectedCoverage).map((rule) => [rule, ['unsecured']])));
    }

    it('AC4 new child: its closure rows and its place in the coverage are both there when the scope refresh is triggered', async () => {
      await approve(laterUploadId);
      expect(await countClosureRows(), 'closure rows after approval').to.equal(0);
      expect((await getStoredCoverage()).active, 'coverage before the job').to.not.include('child');

      const atTrigger: Array<{ selfLoop: boolean; underParent: boolean; coverage: NamesByRule }> = [];
      const triggerStub = sinon
        .stub(SecurityScopeService.prototype, 'triggerAnchorComputationForSubmission')
        .callsFake(async () => {
          atTrigger.push({
            selfLoop: await hasAncestorRow('child', 'child'),
            underParent: await hasAncestorRow('child', 'parent'),
            coverage: await getStoredCoverage()
          });
        });

      await runClosureJob(laterUploadId);

      expect(triggerStub.args, 'scope refreshes triggered').to.eql([[submissionId]]);
      expect(atTrigger[0].selfLoop, 'self-loop of the child at the trigger').to.equal(true);
      expect(atTrigger[0].underParent, 'closure row from the child to the parent at the trigger').to.equal(true);
      expect(atTrigger[0].coverage, 'stored coverage at the trigger').to.eql(expectedCoverage);
      await expectCoverage(expectedCoverage);
    });

    it('AC4 dates: out-of-date ended and future-dated rows hold the same fresh coverage as the active row', async () => {
      await approve(laterUploadId);
      await makeCoverageOutOfDate();

      await runClosureJob(laterUploadId);

      const { active, future, ended } = await getStoredCoverage();
      expect({ active, future, ended }, 'stored coverage').to.eql({
        active: expectedCoverage.active,
        future: expectedCoverage.active,
        ended: expectedCoverage.active
      });
    });

    it('AC4 every row: out-of-date rows of the earlier uploads and of the approved upload are all recomputed', async () => {
      await approve(laterUploadId);
      await makeCoverageOutOfDate();

      await runClosureJob(laterUploadId);

      await expectCoverage(expectedCoverage);
    });
  });

  describe('AC5 — a failed recompute fails closed', () => {
    const recomputeError = new Error('Injected coverage recompute failure');

    let laterUploadId: string;
    let otherSubmissionId: number;
    /** A signed-in user who is on no team and so holds no grant. */
    let ungrantedUserId: number;
    /** The tile context each caller's map uses, created before the child exists and kept throughout. */
    let tileContextIds: Map<string, string>;
    /** Each searched feature has a point on a map tile of its own, so a tile tells which feature was drawn. */
    const points: Record<string, { lng: number; lat: number }> = {
      child: { lng: -123.36, lat: 48.43 },
      control: { lng: -122.36, lat: 49.43 },
      otherControl: { lng: -121.36, lat: 50.43 }
    };

    const callers: Array<{ name: string; userId: () => number | null }> = [
      { name: 'anonymous', userId: () => null },
      { name: 'signed in without a grant', userId: () => ungrantedUserId }
    ];

    // Two unsecured controls of the child's type, with a point, prove that each path returns features to each caller.
    // - `otherControl` is in another submission, whose closure this approval does not touch. It is expected at all
    //   three points: after approval, after the failed job and after the retry.
    // - `control` is uploaded together with the child. It is expected only after the retry: until the closure is
    //   rebuilt, every feature of the submission is treated as secured. From then on it differs from the child only
    //   in having no secured parent.
    const onlyOtherControl: VisibleFeatures = {
      search: ['otherControl'],
      count: 1,
      byId: ['otherControl'],
      tiles: ['otherControl']
    };
    const bothControls: VisibleFeatures = {
      search: ['control', 'otherControl'],
      count: 2,
      byId: ['control', 'otherControl'],
      tiles: ['control', 'otherControl']
    };

    beforeEach(async () => {
      const userGuid = randomUUID();
      const user = await connection.sql(SQL`
        INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, record_effective_date, create_user)
        SELECT user_identity_source_id, ${userGuid}, ${userGuid}, now(), ${connection.systemUserId()}
        FROM user_identity_source
        WHERE record_end_date IS NULL
        LIMIT 1
        RETURNING system_user_id;
      `);
      ungrantedUserId = user.rows[0].system_user_id;

      otherSubmissionId = await createTestSubmission(connection);
      rememberFeature('otherControl', await createTestFeature(connection, otherSubmissionId, SEARCHED_TYPE, {}));
      await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(otherSubmissionId);

      tileContextIds = new Map();
      for (const caller of callers) {
        tileContextIds.set(caller.name, await createTileContext(caller.userId()));
      }

      const firstUploadId = await publishUpload([{ name: 'parent', type: 'survey' }]);
      await assignRule('active', firstUploadId, ['parent']);

      laterUploadId = await createReconciledUpload([
        { name: 'child', type: SEARCHED_TYPE, parent: 'parent' },
        { name: 'control', type: SEARCHED_TYPE }
      ]);

      const spatialAssignmentId = await findSpatialAssignmentId(
        connection,
        await featureTypeIdByName(connection, SEARCHED_TYPE)
      );
      if (spatialAssignmentId === null) {
        throw new Error(`No spatial property seeded for ${SEARCHED_TYPE}`);
      }
      for (const [name, { lng, lat }] of Object.entries(points)) {
        await addTestGeometry(connection, idOf(name), spatialAssignmentId, `POINT(${lng} ${lat})`);
      }

      await approve(laterUploadId);
    });

    /** Store the search a caller's map draws: every feature of the searched type in the two submissions. */
    async function createTileContext(systemUserId: number | null): Promise<string> {
      const result = await connection.sql(SQL`
        INSERT INTO martin_context
          (context_hash, expression_id, feature_type_id, system_user_id, submission_ids, record_end_date, create_user)
        VALUES (
          'coverage-closure-job-test',
          NULL,
          ${await featureTypeIdByName(connection, SEARCHED_TYPE)},
          ${systemUserId},
          ${[submissionId, otherSubmissionId]},
          now() + interval '1 hour',
          ${connection.systemUserId()}
        )
        RETURNING martin_context_id;
      `);
      return result.rows[0].martin_context_id;
    }

    /** Whether the search tile that contains a point draws anything for a context. */
    async function isTileDrawn(contextId: string, point: { lng: number; lat: number }): Promise<boolean> {
      const result = await connection.sql(
        SQL`
          WITH w_point AS (
            SELECT public.ST_Transform(
              public.ST_SetSRID(public.ST_MakePoint(${point.lng}, ${point.lat}), 4326), 3857
            ) AS geom
          ),
          w_tile AS (
            SELECT
              floor((public.ST_X(geom) + 20037508.342789244) / 40075016.685578488 * (2 ^ 12))::integer AS x,
              floor((20037508.342789244 - public.ST_Y(geom)) / 40075016.685578488 * (2 ^ 12))::integer AS y
            FROM w_point
          )
          SELECT biohub.martin_search(12, x, y, ${JSON.stringify({ context: contextId })}::json) AS tile
          FROM w_tile;
        `,
        z.object({ tile: z.instanceof(Buffer).nullable() })
      );
      return result.rows[0].tile !== null;
    }

    /** Read the searched features through all four paths as one caller. */
    async function getVisibleFeatures(caller: (typeof callers)[number]): Promise<VisibleFeatures> {
      const systemUserId = caller.userId();
      const securityContext: SearchFeatureSecurityContext =
        systemUserId === null ? { type: 'anonymous' } : { type: 'user', systemUserId };
      const filters = { submissionIds: [submissionId, otherSubmissionId] };
      const searchRepository = new SearchFeatureRepository(connection);
      const authorizationRepository = new TeamAuthorizationRepository(connection);

      const found = await searchRepository.searchFeaturesByExpressionTree(
        SEARCHED_TYPE,
        null,
        undefined,
        securityContext,
        filters
      );
      const count = await searchRepository.countFeaturesByExpressionTree(SEARCHED_TYPE, null, securityContext, filters);

      const contextId = tileContextIds.get(caller.name);
      if (contextId === undefined) {
        throw new Error(`No tile context for the ${caller.name} caller`);
      }
      const byId: string[] = [];
      const tiles: string[] = [];
      for (const name of Object.keys(points)) {
        if (await authorizationRepository.isSubmissionFeatureAccessibleToUser(systemUserId, idOf(name))) {
          byId.push(name);
        }
        if (await isTileDrawn(contextId, points[name])) {
          tiles.push(name);
        }
      }

      return {
        search: namesOf(found.map((feature) => feature.submission_feature_id)),
        count,
        byId: byId.sort(),
        tiles: tiles.sort()
      };
    }

    /** Run the job with a recompute that fails, and assert that the handler passes the error on to pg-boss. */
    async function runFailingClosureJob(): Promise<void> {
      const recomputeStub = sinon
        .stub(SubmissionFeatureSecurityRepository.prototype, 'updateSecurityCoverage')
        .rejects(recomputeError);
      let rejection: unknown = null;

      try {
        await runClosureJob(laterUploadId);
      } catch (error) {
        rejection = error;
      } finally {
        recomputeStub.restore();
      }

      expect(recomputeStub.called, 'the job recomputes coverage').to.equal(true);
      expect(rejection, 'what the handler rejects with').to.equal(recomputeError);
    }

    for (const caller of callers) {
      it(`AC5 after approval, ${caller.name}: the new child is not visible through any path`, async () => {
        expect(await getVisibleFeatures(caller)).to.eql(onlyOtherControl);
      });

      it(`AC5 after a failed job, ${caller.name}: the new child is not visible through any path`, async () => {
        await runFailingClosureJob();

        expect(await getVisibleFeatures(caller)).to.eql(onlyOtherControl);
      });

      it(`AC5 after the successful retry, ${caller.name}: the new child is covered and not visible through any path`, async () => {
        await runFailingClosureJob();

        await runClosureJob(laterUploadId);

        expect(await getVisibleFeatures(caller)).to.eql(bothControls);
        await expectCoverage({ active: ['child', 'parent'] });
      });
    }

    it('AC5 failed job: it leaves no closure rows and the coverage unchanged, and the child is still treated as secured', async () => {
      const before = await getSecurityCoverageRows(connection, submissionId);
      expect(before.map((row) => namesOf(row.coverage_feature_ids ?? []))).to.eql([['parent']]);

      await runFailingClosureJob();

      expect(await countClosureRows(), 'closure rows').to.equal(0);
      expect(await getSecurityCoverageRows(connection, submissionId), 'assignment rows').to.eql(before);
      expect(await getEffectivelySecured(['child'])).to.eql(['child']);
    });
  });

  describe("AC6 — coverage agrees with today's check", () => {
    /** Every available feature of the submission once the second upload is published. */
    const availableNames = [
      'active',
      'activeChild',
      'activeGrandchild',
      'activeLateChild',
      'ended',
      'endedChild',
      'endedAndActive',
      'future',
      'futureChild',
      'futureLateChild',
      'replacement',
      'replacementChild',
      'several',
      'severalChild',
      'unsecured',
      'unsecuredLateChild'
    ];

    const securedNames = [
      'active',
      'activeChild',
      'activeGrandchild',
      'activeLateChild',
      'endedAndActive',
      'replacement',
      'replacementChild',
      'several',
      'severalChild'
    ];

    beforeEach(async () => {
      const firstUploadId = await publishUpload([
        { name: 'active', type: 'survey' },
        { name: 'activeChild', type: SEARCHED_TYPE, parent: 'active' },
        { name: 'activeGrandchild', type: 'measurement', parent: 'activeChild' },
        { name: 'several', type: 'survey' },
        { name: 'severalChild', type: 'measurement', parent: 'several' },
        { name: 'future', type: 'survey' },
        { name: 'futureChild', type: 'measurement', parent: 'future' },
        { name: 'ended', type: 'survey' },
        { name: 'endedChild', type: 'measurement', parent: 'ended' },
        { name: 'endedAndActive', type: 'survey' },
        { name: 'unsecured', type: 'survey' },
        { name: 'superseded', type: 'survey' }
      ]);
      // A row holds one date pair, so the future-dated and the ended assignments each have their own rule.
      await assignRule('rule1', firstUploadId, ['active', 'several', 'superseded']);
      await assignRule('rule2', firstUploadId, ['several', 'endedAndActive']);
      await assignRule('futureRule', firstUploadId, ['future']);
      await assignRule('endedRule', firstUploadId, ['ended', 'endedAndActive']);
      await setRuleDates('futureRule', 30, null);
      await setRuleDates('endedRule', -10, -5);

      await publishUpload([
        { name: 'replacement', type: 'survey', sourceId: 'superseded' },
        { name: 'replacementChild', type: 'measurement', parent: 'superseded' },
        { name: 'activeLateChild', type: 'measurement', parent: 'active' },
        { name: 'futureLateChild', type: 'measurement', parent: 'future' },
        { name: 'unsecuredLateChild', type: 'measurement', parent: 'unsecured' }
      ]);

      // The comparison is only worth something if the features are available and the check tells them apart.
      const available = await connection.sql(SQL`
        SELECT closure.source_submission_feature_id AS submission_feature_id
        FROM submission_feature_closure closure
        JOIN submission_feature sf ON sf.submission_feature_id = closure.source_submission_feature_id
        WHERE sf.submission_id = ${submissionId}
          AND closure.source_submission_feature_id = closure.target_submission_feature_id;
      `);
      expect(namesOf(available.rows.map((row) => row.submission_feature_id)), 'available features').to.eql(
        [...availableNames].sort()
      );
      expect(await getEffectivelySecured(availableNames), 'features the check calls secured').to.eql(
        [...securedNames].sort()
      );
    });

    it('AC6 parity: no available feature differs between the active coverage and isEffectivelySecured', async () => {
      const mismatches = await getSecurityCoverageParityMismatches(connection, submissionId);

      expect(
        mismatches.map((mismatch) => `${featureNames.get(mismatch.submission_feature_id)}: ${mismatch.secured_by} only`)
      ).to.eql([]);
    });

    it('AC6 superseded feature: it is in no coverage, and its current successor is covered and secured', async () => {
      const superseded = await connection.sql(SQL`
        SELECT successor_submission_feature_id
        FROM submission_feature
        WHERE submission_feature_id = ${idOf('superseded')};
      `);
      expect(superseded.rows[0].successor_submission_feature_id, 'successor set by approval').to.equal(
        idOf('replacement')
      );

      const covering = await connection.sql(SQL`
        SELECT
          rb_contains(coverage_feature_ids, ${idOf('superseded')}::integer) AS has_superseded,
          rb_contains(coverage_feature_ids, ${idOf('replacement')}::integer) AS has_successor
        FROM submission_upload_security_assignment
        WHERE rb_contains(coverage_feature_ids, ${idOf('superseded')}::integer)
          OR rb_contains(coverage_feature_ids, ${idOf('replacement')}::integer);
      `);
      // The one row is the successor's own, copied from the superseded feature's rule.
      expect(covering.rows, 'rows whose coverage holds either feature').to.eql([
        { has_superseded: false, has_successor: true }
      ]);
      expect(await getEffectivelySecured(['replacement'])).to.eql(['replacement']);
    });
  });
});
