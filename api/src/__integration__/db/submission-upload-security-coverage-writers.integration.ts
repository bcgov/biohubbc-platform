// Integration test for the cascaded coverage kept by every writer of security assignments.
//
// Each `submission_upload_security_assignment` row stores its coverage: the assigned features plus every
// current feature below them in the closure, across the submission's uploads. Review add, remove and reset,
// screening and the successor copy each change an assigned set, and must leave the coverage matching it in the
// same transaction. These tests drive those writers against the real database, on a submission whose closure is
// built, and compare the stored coverage with ids named by the fixture and with a fresh computation.
//
// Every fixture and write is rolled back, including the seeded rules this suite deactivates so that only its
// own rules are screened.
//
// Run: make test-db
// Requires: database container running with seed data

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadSecurityService } from '../../services/submission-upload-security-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import {
  createAssignedFeatureProperty,
  createBlueprintFeatureTypeProperty,
  createTestUpload
} from '../helpers/test-feature-property-helpers';
import { getSecurityCoverageRows } from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/**
 * Every method in api/src whose SQL writes security assignments (`submission_upload_security_assignment`), as
 * `<file>: <method>`. A write to the per-feature table (`submission_feature_security`) is found too: the same
 * statements keep it in step with the bitmaps until SIMSBIOHUB-1269 removes it, and no other method may write it.
 *
 * A new entry is a new writer. Its caller must take the submission's coverage lock and then the upload's
 * assignment lock before it first reads or writes assignments, and recompute the coverage it changes, as the
 * methods of `SubmissionFeatureSecurityService` do. A writer without the coverage lock can store coverage
 * computed from a closure the closure job has since rebuilt, which leaves secured features out; one without the
 * assignment lock can write back a bitmap another writer has changed since it read it. Give it a test here before
 * listing it.
 */
const ASSIGNMENT_WRITER_METHODS = [
  'repositories/submission-feature-security-repository.ts: copySubmissionFeatureSecurityToSuccessors',
  'repositories/submission-feature-security-repository.ts: deleteEmptySubmissionUploadSecurityAssignments',
  'repositories/submission-feature-security-repository.ts: deleteSubmissionFeatureSecurity',
  'repositories/submission-feature-security-repository.ts: deleteSubmissionFeatureSecurityRules',
  'repositories/submission-feature-security-repository.ts: insertScreenedSubmissionFeatureSecurity',
  'repositories/submission-feature-security-repository.ts: insertSubmissionFeatureSecurity',
  'repositories/submission-feature-security-repository.ts: updateSecurityCoverage'
];

/**
 * Every production call of a method with one of those names, as `<file>: <receiver>.<method>`. The service's methods
 * share the repository's names, so its callers are listed too.
 *
 * The repository is called only by `SubmissionFeatureSecurityService`, which takes the coverage lock first. A new
 * entry on the repository is a writer that may skip the lock: route it through the service, or take the lock before
 * its first write, then list it.
 */
const ASSIGNMENT_WRITER_CALLS = [
  'queue/jobs/reconcile-submission-features-job.ts: submissionFeatureSecurityService.copySubmissionFeatureSecurityToSuccessors',
  'services/submission-feature-security-service.ts: submissionFeatureSecurityRepository.copySubmissionFeatureSecurityToSuccessors',
  'services/submission-feature-security-service.ts: submissionFeatureSecurityRepository.deleteEmptySubmissionUploadSecurityAssignments',
  'services/submission-feature-security-service.ts: submissionFeatureSecurityRepository.deleteSubmissionFeatureSecurity',
  'services/submission-feature-security-service.ts: submissionFeatureSecurityRepository.deleteSubmissionFeatureSecurityRules',
  'services/submission-feature-security-service.ts: submissionFeatureSecurityRepository.insertScreenedSubmissionFeatureSecurity',
  'services/submission-feature-security-service.ts: submissionFeatureSecurityRepository.insertSubmissionFeatureSecurity',
  'services/submission-feature-security-service.ts: submissionFeatureSecurityRepository.updateSecurityCoverage',
  'services/submission-upload-security-service.ts: submissionFeatureSecurityService.insertScreenedSubmissionFeatureSecurity',
  'services/upload/submission-upload-review-security-service.ts: submissionFeatureSecurityService.deleteSubmissionFeatureSecurity',
  'services/upload/submission-upload-review-security-service.ts: submissionFeatureSecurityService.deleteSubmissionFeatureSecurityRules',
  'services/upload/submission-upload-review-security-service.ts: submissionFeatureSecurityService.insertSubmissionFeatureSecurity',
  'services/upload/submission-upload-service.ts: submissionFeatureSecurityService.copySubmissionFeatureSecurityToSuccessors'
];

/** Feature ids held by each assignment row, keyed `<upload>:<rule>` with the fixture's names for both. */
type IdsByRow = Record<string, number[]>;

/** One call that changes assigned sets, run on the fixture's starting assignments. */
interface WriterCase {
  name: string;
  /** Set up what only this writer needs, before it runs. */
  prepare?: () => Promise<void>;
  run: () => Promise<void>;
  /** The coverage every row of the submission must hold afterwards. */
  expected: () => IdsByRow;
}

describe('Submission upload security coverage kept by the assignment writers (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let reviewSecurityService: SubmissionUploadReviewSecurityService;
  let submissionId: number;
  /** The upload that is reviewed and screened. */
  let earlyUploadId: string;
  /** A later, published upload that adds a child under a feature of the early upload. */
  let lateUploadId: string;
  /** An unpublished upload that receives the successor copy. */
  let successorUploadId: string;
  let earlyReviewId: string;
  let lateReviewId: string;
  let ruleOneId: number;
  let ruleTwoId: number;
  let uploadNames: Map<string, string>;
  let ruleNames: Map<number, string>;

  // grandparent > parent > child > grandchild, all in the early upload, and parent > lateChild in the late one.
  let grandparentId: number;
  let parentId: number;
  let childId: number;
  let grandchildId: number;
  let lateChildId: number;
  // A separate tree in the early upload: other > otherChild.
  let otherId: number;
  let otherChildId: number;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    // Security assignment changes queue scope recomputation; no queue runs in these tests.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();
    reviewSecurityService = new SubmissionUploadReviewSecurityService(connection);

    submissionId = await createTestSubmission(connection);
    earlyUploadId = await createTestUpload(connection, submissionId);
    lateUploadId = await createTestUpload(connection, submissionId);
    successorUploadId = await createTestUpload(connection, submissionId);
    uploadNames = new Map([
      [earlyUploadId, 'early'],
      [lateUploadId, 'late'],
      [successorUploadId, 'successor']
    ]);
    earlyReviewId = await insertReview(earlyUploadId);
    lateReviewId = await insertReview(lateUploadId);

    await connection.sql(SQL`UPDATE security_rule SET is_active = false WHERE is_active`);
    ruleNames = new Map();
    ruleOneId = await createRule('rule1');
    ruleTwoId = await createRule('rule2');

    grandparentId = await insertFeature({ uploadId: earlyUploadId, type: 'survey' });
    parentId = await insertFeature({ uploadId: earlyUploadId, type: 'species_observation', parentId: grandparentId });
    childId = await insertFeature({ uploadId: earlyUploadId, type: 'mortality', parentId });
    grandchildId = await insertFeature({ uploadId: earlyUploadId, type: 'measurement', parentId: childId });
    lateChildId = await insertFeature({ uploadId: lateUploadId, type: 'sample_site', parentId });
    otherId = await insertFeature({ uploadId: earlyUploadId, type: 'survey' });
    otherChildId = await insertFeature({ uploadId: earlyUploadId, type: 'measurement', parentId: otherId });
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /** Open an in-progress security review of one upload. */
  async function insertReview(uploadId: string): Promise<string> {
    const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(submissionId, {
      submission_upload_id: uploadId,
      name: 'Manual review',
      description: null,
      scope: SubmissionUploadReviewScope.SECURITY,
      status: SubmissionUploadReviewStatus.IN_PROGRESS,
      requested_by: null
    });
    return review.submission_upload_review_id;
  }

  /** Create an active rule with no expression, known to the assertions by `name`. */
  async function createRule(name: string): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO security_rule (name, description, security_category_id, is_active)
      VALUES (
        ${`Coverage writers test ${randomUUID()}`},
        'Coverage writers test rule',
        (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
        true
      )
      RETURNING security_rule_id;
    `);
    const securityRuleId = result.rows[0].security_rule_id as number;
    ruleNames.set(securityRuleId, name);
    return securityRuleId;
  }

  /**
   * Insert one feature of the fixture submission. It is published unless `unpublished` is set.
   *
   * @param {object} feature Its upload, feature type and optional parent, successor and lifecycle state.
   * @returns {Promise<number>} The new submission_feature_id.
   */
  async function insertFeature(feature: {
    uploadId: string;
    type: string;
    parentId?: number;
    successorId?: number;
    unpublished?: boolean;
  }): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature
        (submission_id, submission_upload_id, feature_type_id, source_id, parent_submission_feature_id,
         successor_submission_feature_id, data, data_byte_size, record_effective_date)
      VALUES (
        ${submissionId},
        ${feature.uploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = ${feature.type} AND record_end_date IS NULL),
        ${`coverage-writers-${randomUUID()}`},
        ${feature.parentId ?? null},
        ${feature.successorId ?? null},
        '{}'::jsonb,
        2,
        CASE WHEN ${feature.unpublished ?? false}::boolean THEN NULL ELSE now() END
      )
      RETURNING submission_feature_id;
    `);
    return result.rows[0].submission_feature_id;
  }

  /** Build the closure over every current feature of the submission, as the closure job does. */
  async function buildClosure(): Promise<void> {
    await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);
  }

  /** Add a rule to features of the early upload, as the PUT handler does. */
  async function addRule(ruleId: number, ids: number[]): Promise<void> {
    await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      earlyUploadId,
      earlyReviewId,
      ruleId,
      ids
    );
  }

  /** Remove a rule from features of the early upload, as the DELETE rule handler does. */
  async function removeRule(ruleId: number, ids: number[]): Promise<void> {
    await reviewSecurityService.deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      earlyUploadId,
      earlyReviewId,
      ruleId,
      ids
    );
  }

  /** Sort ids, so fixtures can name them in any order. */
  function ids(...values: number[]): number[] {
    return [...values].sort((a, b) => a - b);
  }

  /** Read the whole of every assignment row of the submission that a writer may change, ordered by id. */
  async function getStoredRows(): Promise<Array<{ assigned: number[]; coverage: number[] | null }>> {
    const result = await connection.sql(SQL`
      SELECT
        assignment.submission_upload_security_assignment_id,
        rb_to_array(assignment.assigned_feature_ids) AS assigned,
        rb_to_array(assignment.coverage_feature_ids) AS coverage,
        assignment.record_effective_date::text AS record_effective_date,
        assignment.record_end_date::text AS record_end_date,
        assignment.revision_count
      FROM submission_upload_security_assignment assignment
      JOIN submission_upload su ON su.submission_upload_id = assignment.submission_upload_id
      WHERE su.submission_id = ${submissionId}
      ORDER BY assignment.submission_upload_security_assignment_id;
    `);
    return result.rows;
  }

  /**
   * Assert that the submission has exactly the expected rows, and that each stores the expected coverage, which
   * is also what a fresh computation gives.
   *
   * The fresh computation is compared first: a failure there is a wrong fixture or a wrong assigned set, not a
   * wrong coverage.
   */
  async function expectCoverage(expected: IdsByRow, step: string): Promise<void> {
    const rows = (await getSecurityCoverageRows(connection, submissionId)).map((row) => ({
      ...row,
      key: `${uploadNames.get(row.submission_upload_id)}:${ruleNames.get(row.security_rule_id)}`
    }));
    expect(
      Object.fromEntries(rows.map((row) => [row.key, row.expected_feature_ids])),
      `fresh coverage after ${step}`
    ).to.eql(expected);
    expect(rows, `number of rows after ${step}`).to.have.lengthOf(Object.keys(expected).length);
    expect(
      Object.fromEntries(rows.map((row) => [row.key, row.coverage_feature_ids])),
      `stored coverage after ${step}`
    ).to.eql(expected);
  }

  describe('AC1 — what coverage holds', () => {
    let unpublishedId: number;
    let supersededId: number;
    /** The current feature that replaced the superseded one, under the same parent. */
    let replacementId: number;
    /** A feature that references the parent by a property and is not below it. */
    let linkedId: number;

    beforeEach(async () => {
      unpublishedId = await insertFeature({
        uploadId: earlyUploadId,
        type: 'measurement',
        parentId,
        unpublished: true
      });
      replacementId = await insertFeature({ uploadId: lateUploadId, type: 'measurement', parentId });
      supersededId = await insertFeature({
        uploadId: earlyUploadId,
        type: 'measurement',
        parentId,
        successorId: replacementId
      });
      linkedId = await insertFeature({ uploadId: earlyUploadId, type: 'mortality' });
      const { blueprintFeatureTypePropertyId } = await createBlueprintFeatureTypeProperty(
        connection,
        'mortality',
        'species_observation'
      );
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_feature
          (submission_feature_id, blueprint_feature_type_property_id, referenced_submission_feature_id)
        VALUES (${linkedId}, ${blueprintFeatureTypePropertyId}, ${parentId});
      `);
    });

    /** Read the features assigned in the one row of the submission. */
    async function getAssignedIds(): Promise<number[]> {
      const rows = await getStoredRows();
      expect(rows, 'assignment rows').to.have.lengthOf(1);
      return rows[0].assigned;
    }

    it('AC1 contents: coverage is the parent and its current descendants of any type and upload, not a property-linked, unpublished or superseded feature', async () => {
      await buildClosure();
      const link = await connection.sql(SQL`
        SELECT is_ancestor FROM submission_feature_closure
        WHERE source_submission_feature_id = ${linkedId} AND target_submission_feature_id = ${parentId};
      `);
      expect(link.rows, 'the closure reaches the parent from the linked feature by property only').to.eql([
        { is_ancestor: false }
      ]);

      await addRule(ruleOneId, [parentId, unpublishedId, supersededId]);

      expect(await getAssignedIds(), 'assigned features').to.eql(ids(parentId, unpublishedId, supersededId));
      await expectCoverage(
        { 'early:rule1': ids(parentId, childId, grandchildId, lateChildId, replacementId) },
        'assigning the parent, an unpublished and a superseded feature'
      );
    });

    it('AC1 dates: coverage is unchanged when the row is future-dated or ended and a further write recomputes it', async () => {
      await buildClosure();
      const expected = { 'early:rule1': ids(parentId, childId, grandchildId, lateChildId, replacementId) };
      await addRule(ruleOneId, [parentId, childId, grandchildId]);
      await expectCoverage(expected, 'the first add');

      // Each removal takes out a feature the parent still covers: the assigned set shrinks, the coverage does not.
      await connection.sql(SQL`
        UPDATE submission_upload_security_assignment
        SET record_effective_date = current_date + 30, record_end_date = NULL
        WHERE submission_upload_id = ${earlyUploadId}::uuid;
      `);
      await removeRule(ruleOneId, [childId]);
      expect(await getAssignedIds()).to.eql(ids(parentId, grandchildId));
      await expectCoverage(expected, 'a removal from the future-dated row');

      await connection.sql(SQL`
        UPDATE submission_upload_security_assignment
        SET record_effective_date = current_date - 10, record_end_date = current_date - 5
        WHERE submission_upload_id = ${earlyUploadId}::uuid;
      `);
      await removeRule(ruleOneId, [grandchildId]);
      expect(await getAssignedIds()).to.eql(ids(parentId));
      await expectCoverage(expected, 'a removal from the ended row');
    });

    it('AC1 dates: an add to a future-dated or ended row of its own review is refused and leaves assigned and coverage as they were', async () => {
      // A row has one date pair, so an add cannot join a row that is not open without changing what the row's
      // dates mean for the features already in it (SIMSBIOHUB-1223 fix round 1).
      await buildClosure();
      const expected = { 'early:rule1': ids(parentId, childId, grandchildId, lateChildId, replacementId) };
      await addRule(ruleOneId, [parentId]);

      for (const [label, effective, end] of [
        ['future-dated', 'current_date + 30', 'NULL'],
        ['ended', 'current_date - 10', 'current_date - 5']
      ]) {
        await connection.query(
          `UPDATE submission_upload_security_assignment
           SET record_effective_date = ${effective}, record_end_date = ${end}
           WHERE submission_upload_id = $1::uuid`,
          [earlyUploadId]
        );

        let thrown: unknown;
        try {
          await addRule(ruleOneId, [childId]);
        } catch (error) {
          thrown = error;
        }

        expect(thrown, `an add to the ${label} row`).to.be.instanceOf(ApiConflictError);
        expect(await getAssignedIds(), `assigned after the refused add to the ${label} row`).to.eql(ids(parentId));
        await expectCoverage(expected, `the refused add to the ${label} row`);
      }
    });

    it('AC1 storage: coverage is stored run-optimised', async () => {
      // A long consecutive range, so the run-optimised bytes differ from the bytes of a plain build.
      const range = await connection.sql(SQL`
        INSERT INTO submission_feature
          (submission_id, submission_upload_id, feature_type_id, parent_submission_feature_id, data, data_byte_size,
           record_effective_date)
        SELECT
          ${submissionId},
          ${lateUploadId}::uuid,
          (SELECT feature_type_id FROM feature_type WHERE name = 'measurement' AND record_end_date IS NULL),
          ${parentId},
          '{}'::jsonb,
          2,
          now()
        FROM generate_series(1, 300)
        RETURNING submission_feature_id;
      `);
      const rangeIds = range.rows.map((row) => row.submission_feature_id as number);
      await buildClosure();

      await addRule(ruleOneId, [parentId]);

      await expectCoverage(
        { 'early:rule1': ids(parentId, childId, grandchildId, lateChildId, replacementId, ...rangeIds) },
        'assigning the parent of a long range'
      );
      const rows = await getSecurityCoverageRows(connection, submissionId);
      expect(rows.map((row) => row.is_run_optimised)).to.eql([true]);
    });
  });

  describe('AC2 — coverage follows the assigned set', () => {
    /** The coverage of the starting assignments. */
    function startingCoverage(): IdsByRow {
      return {
        'early:rule1': ids(parentId, childId, grandchildId, lateChildId, otherId, otherChildId),
        'early:rule2': ids(childId, grandchildId, otherId, otherChildId),
        'late:rule2': [lateChildId]
      };
    }

    beforeEach(async () => {
      await buildClosure();
      await addRule(ruleOneId, [parentId, otherId]);
      await addRule(ruleTwoId, [childId, otherId]);
      await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        lateUploadId,
        lateReviewId,
        ruleTwoId,
        [lateChildId]
      );
    });

    /**
     * Create a third rule whose one expression matches a value on the child. With the closure built, an expression
     * also matches the features above and below the one holding the value, so screening assigns the rule to the
     * four features of the child's tree that are in the early upload.
     */
    async function createScreenedRule(): Promise<void> {
      const screenedRuleId = await createRule('screened');
      const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'string', [
        'mortality'
      ]);
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (${childId}, ${assignments['mortality']}, 'sensitive');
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
        VALUES (${screenedRuleId}, ${expression_id}::uuid);
      `);
    }

    /**
     * Insert an unpublished successor of the parent and of the other tree's root into the successor upload, in the
     * state reconciliation leaves them.
     */
    async function insertSuccessors(): Promise<void> {
      await connection.sql(SQL`
        INSERT INTO submission_feature
          (submission_id, submission_upload_id, feature_type_id, source_id, data, data_byte_size,
           record_effective_date, reconciliation, baseline_submission_feature_id)
        SELECT
          baseline.submission_id, ${successorUploadId}::uuid, baseline.feature_type_id, baseline.source_id,
          '{}'::jsonb, 2, NULL, 'modified', baseline.submission_feature_id
        FROM submission_feature baseline
        WHERE baseline.submission_feature_id = ANY(${[parentId, otherId]}::integer[]);
      `);
    }

    const writers: WriterCase[] = [
      {
        name: 'review add',
        run: () => addRule(ruleOneId, [grandparentId]),
        expected: () => ({
          ...startingCoverage(),
          'early:rule1': ids(grandparentId, parentId, childId, grandchildId, lateChildId, otherId, otherChildId)
        })
      },
      {
        name: 'review remove',
        run: () => removeRule(ruleOneId, [parentId]),
        expected: () => ({ ...startingCoverage(), 'early:rule1': ids(otherId, otherChildId) })
      },
      {
        name: 'review reset of a selection',
        run: () =>
          reviewSecurityService.deleteSubmissionUploadReviewSecurityAssignments(
            submissionId,
            earlyUploadId,
            earlyReviewId,
            [parentId, childId]
          ),
        expected: () => ({
          'early:rule1': ids(otherId, otherChildId),
          'early:rule2': ids(otherId, otherChildId),
          'late:rule2': [lateChildId]
        })
      },
      {
        name: 'review reset of the whole upload',
        run: () =>
          reviewSecurityService.deleteSubmissionUploadReviewSecurityAssignments(
            submissionId,
            earlyUploadId,
            earlyReviewId
          ),
        expected: () => ({ 'late:rule2': [lateChildId] })
      },
      {
        name: 'screening',
        prepare: createScreenedRule,
        run: () =>
          new SubmissionUploadSecurityService(connection).screenSubmissionUpload(earlyUploadId, submissionId, null),
        expected: () => ({
          ...startingCoverage(),
          'early:screened': ids(grandparentId, parentId, childId, grandchildId, lateChildId)
        })
      },
      {
        // The successors are not published, so nothing is current to cover: empty, not NULL.
        name: 'successor copy',
        prepare: insertSuccessors,
        run: () =>
          new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
            submissionId,
            successorUploadId,
            'baseline'
          ),
        expected: () => ({ ...startingCoverage(), 'successor:rule1': [], 'successor:rule2': [] })
      }
    ];

    for (const writer of writers) {
      it(`AC2 ${writer.name}: every row of the submission equals fresh coverage and none is NULL`, async () => {
        await writer.prepare?.();

        await writer.run();

        await expectCoverage(writer.expected(), writer.name);
      });

      it(`AC2 ${writer.name} rolled back: the assigned sets and the coverage are as before`, async () => {
        await writer.prepare?.();
        await expectCoverage(startingCoverage(), 'the starting assignments');
        const before = await getStoredRows();

        await connection.sql(SQL`SAVEPOINT before_writer;`);
        await writer.run();
        await expectCoverage(writer.expected(), `${writer.name} inside the savepoint`);
        await connection.sql(SQL`ROLLBACK TO SAVEPOINT before_writer;`);

        expect(await getStoredRows()).to.eql(before);
      });
    }

    it('AC2 repeated add: the same call again leaves every row and its revision_count unchanged', async () => {
      const { expected } = writers[0];
      await writers[0].run();
      await expectCoverage(expected(), 'the first call');
      const before = await getStoredRows();

      await writers[0].run();

      expect(await getStoredRows()).to.eql(before);
      await expectCoverage(expected(), 'the repeated call');
    });
  });

  describe('AC3 — still under another assigned ancestor', () => {
    it('AC3 remove from the parent, then the grandparent: the descendants stay covered, then are not', async () => {
      await buildClosure();
      // The other tree keeps the row in place after both removals, so its coverage can still be read.
      await addRule(ruleOneId, [grandparentId, parentId, otherId]);

      await removeRule(ruleOneId, [parentId]);

      await expectCoverage(
        {
          'early:rule1': ids(grandparentId, parentId, childId, grandchildId, lateChildId, otherId, otherChildId)
        },
        'removing the rule from the parent'
      );

      await removeRule(ruleOneId, [grandparentId]);

      await expectCoverage({ 'early:rule1': ids(otherId, otherChildId) }, 'removing the rule from the grandparent');
    });
  });

  describe('Every assignment writer is known', () => {
    /** Every non-test `.ts` file under api/src, as a path relative to it, with its lines. */
    function sourceLines(): { file: string; lines: string[] }[] {
      const root = path.resolve(__dirname, '../..');

      return readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.includes('__integration__'))
        .map((file) => ({
          file: file.split(path.sep).join('/'),
          lines: readFileSync(path.resolve(root, file), 'utf8').split('\n')
        }));
    }

    /** `<file>: <method>` for every class method whose body holds SQL that writes an assignment table. */
    function assignmentWriterMethods(): string[] {
      const writes =
        /\b(INSERT INTO|UPDATE|DELETE FROM) (submission_feature_security|submission_upload_security_assignment)\b/;
      const methodStart = /^ {2}(?:(?:private|protected|public|static|async) )*(\w+)\(/;
      const found = new Set<string>();

      for (const { file, lines } of sourceLines()) {
        let method = '(no method)';
        for (const line of lines) {
          method = methodStart.exec(line)?.[1] ?? method;
          if (writes.test(line)) {
            found.add(`${file}: ${method}`);
          }
        }
      }

      return [...found].sort();
    }

    it('every method that writes security assignments is listed', () => {
      expect(
        assignmentWriterMethods(),
        'a new method writes security assignments: its caller takes the coverage lock first and recomputes coverage'
      ).to.eql([...ASSIGNMENT_WRITER_METHODS].sort());
    });

    it('every production call of a method that writes security assignments is listed', () => {
      const names = ASSIGNMENT_WRITER_METHODS.map((entry) => entry.split(': ')[1]);
      const call = new RegExp(`(\\w+)\\.(${names.join('|')})\\(`);
      const found = new Set<string>();

      for (const { file, lines } of sourceLines()) {
        for (const line of lines) {
          const match = /^\s*(\*|\/\/)/.test(line) ? null : call.exec(line);
          if (match) {
            found.add(`${file}: ${match[1]}.${match[2]}`);
          }
        }
      }

      expect(
        [...found].sort(),
        'a new call writes security assignments: it goes through SubmissionFeatureSecurityService or takes the coverage lock first'
      ).to.eql([...ASSIGNMENT_WRITER_CALLS].sort());
    });
  });
});
