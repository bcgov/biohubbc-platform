// Acceptance tests for SIMSBIOHUB-1223, AC10b: rows and bitmaps agree after every writer.
//
// The readers use the bitmaps of `submission_upload_security_assignment`; until the row table is dropped, every
// writer keeps the per-feature rows of `submission_feature_security` in step with them. After each writer (review
// add, remove and reset, automatic screening, the successor copy) the comparison the migration's checks C and D make
// holds for the uploads involved:
//
// - every (feature, rule) an assigned bitmap names, whatever the dates of its row, has a `submission_feature_security`
//   row with the same `record_effective_date` and `record_end_date`, and
// - every `submission_feature_security` row of the uploads' features is named by a bitmap.
//
// A refused write changes neither table.
//
// Each test prepares its upload in parity by storing the bitmaps and the rows directly, so what is compared
// afterwards is the work of the one writer the test runs.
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
import { ApiConflictError } from '../../errors/api-error';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadSecurityService } from '../../services/submission-upload-security-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { createAssignedFeatureProperty, createTestUpload } from '../helpers/test-feature-property-helpers';
import { insertSecurityAssignments, setSecurityAssignmentDates } from '../helpers/test-security-assignment-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** Every feature of the fixture is of this type. */
const FEATURE_TYPE = 'sample_site';

/** One (feature, rule) with its dates as `YYYY-MM-DD` text, from a bitmap's row or from a per-feature row. */
const AssignedPair = z.object({
  submission_feature_id: z.number(),
  security_rule_id: z.number(),
  record_effective_date: z.string(),
  record_end_date: z.string().nullable()
});
type AssignedPair = z.infer<typeof AssignedPair>;

/** The two directions of the comparison. Both are empty when rows and bitmaps agree. */
interface ParityDifference {
  /** Pairs a bitmap names that have no row with the same feature, rule and dates. */
  namedByBitmapWithoutMatchingRow: AssignedPair[];
  /** Rows whose feature no bitmap of the rule names. */
  rowsNotNamedByBitmap: AssignedPair[];
}

const IN_PARITY: ParityDifference = { namedByBitmapWithoutMatchingRow: [], rowsNotNamedByBitmap: [] };

describe('Security assignment rows and bitmaps (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let reviewSecurityService: SubmissionUploadReviewSecurityService;

  let submissionId: number;
  /** A published upload under a security review, with its closure built. */
  let uploadId: string;
  let reviewId: string;
  // parent > child, and a separate feature. All published, in the one upload.
  let parentId: number;
  let childId: number;
  let openId: number;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // Assignment changes queue scope bitmap refreshes; pg-boss is not running under make test-db.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();
    reviewSecurityService = new SubmissionUploadReviewSecurityService(connection);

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
      name: `Row parity review ${randomUUID()}`,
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
          ${`row-parity-${randomUUID()}`},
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
  async function createRule(): Promise<number> {
    const result = await connection.sql(
      SQL`
        INSERT INTO security_rule (name, description, security_category_id, is_active)
        VALUES (
          ${`Row parity test ${randomUUID()}`},
          'Row parity test rule',
          (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL),
          true
        )
        RETURNING security_rule_id;
      `,
      z.object({ security_rule_id: z.number() })
    );

    return result.rows[0].security_rule_id;
  }

  /**
   * Prepare an upload in parity without a writer: store the rule on the features in the bitmap of the fixture review,
   * then store one per-feature row for each, with the source and dates of the bitmap's row.
   */
  async function prepareAssignment(securityRuleId: number, submissionFeatureIds: number[]): Promise<void> {
    await insertSecurityAssignments(connection, {
      submissionFeatureIds,
      securityRuleIds: [securityRuleId],
      submissionUploadReviewId: reviewId
    });
    await connection.sql(SQL`
      INSERT INTO submission_feature_security
        (submission_feature_id, security_rule_id, submission_upload_review_id, submission_upload_security_id,
         record_effective_date, record_end_date)
      SELECT
        assigned.submission_feature_id,
        assignment.security_rule_id,
        assignment.submission_upload_review_id,
        assignment.submission_upload_security_id,
        assignment.record_effective_date,
        assignment.record_end_date
      FROM submission_upload_security_assignment assignment
      CROSS JOIN LATERAL rb_iterate(
        rb_and(assignment.assigned_feature_ids, rb_build(${submissionFeatureIds}::integer[]))
      ) AS assigned(submission_feature_id)
      WHERE assignment.security_rule_id = ${securityRuleId}
        AND assignment.submission_upload_id IN (
          SELECT submission_upload_id
          FROM submission_feature
          WHERE submission_feature_id = ANY(${submissionFeatureIds}::integer[])
        );
    `);
  }

  // ── The comparison ───────────────────────────────────────────────────

  /** Every (feature, rule) the assigned bitmaps of the uploads name, active or not, with the dates of its row. */
  async function pairsNamedByBitmaps(submissionUploadIds: string[]): Promise<AssignedPair[]> {
    const result = await connection.sql(
      SQL`
        SELECT
          assigned.submission_feature_id,
          assignment.security_rule_id,
          assignment.record_effective_date::text AS record_effective_date,
          assignment.record_end_date::text AS record_end_date
        FROM submission_upload_security_assignment assignment
        CROSS JOIN LATERAL rb_iterate(assignment.assigned_feature_ids) AS assigned(submission_feature_id)
        WHERE assignment.submission_upload_id = ANY(${submissionUploadIds}::uuid[])
        ORDER BY assigned.submission_feature_id, assignment.security_rule_id, assignment.record_effective_date;
      `,
      AssignedPair
    );

    return result.rows;
  }

  /** Every `submission_feature_security` row of the uploads' features, with its dates. */
  async function pairsOfRows(submissionUploadIds: string[]): Promise<AssignedPair[]> {
    const result = await connection.sql(
      SQL`
        SELECT
          sfs.submission_feature_id,
          sfs.security_rule_id,
          sfs.record_effective_date::text AS record_effective_date,
          sfs.record_end_date::text AS record_end_date
        FROM submission_feature_security sfs
        JOIN submission_feature sf
          ON sf.submission_feature_id = sfs.submission_feature_id
        WHERE sf.submission_upload_id = ANY(${submissionUploadIds}::uuid[])
        ORDER BY sfs.submission_feature_id, sfs.security_rule_id, sfs.record_effective_date;
      `,
      AssignedPair
    );

    return result.rows;
  }

  /** Compare the bitmaps and the rows of the uploads' features, in both directions. */
  async function parityDifference(submissionUploadIds: string[]): Promise<ParityDifference> {
    const named = await pairsNamedByBitmaps(submissionUploadIds);
    const rows = await pairsOfRows(submissionUploadIds);

    const pairKey = (pair: AssignedPair): string => `${pair.submission_feature_id}:${pair.security_rule_id}`;
    const datedKey = (pair: AssignedPair): string =>
      `${pairKey(pair)}:${pair.record_effective_date}:${pair.record_end_date}`;
    const datedRows = new Set(rows.map(datedKey));
    const namedPairs = new Set(named.map(pairKey));

    return {
      namedByBitmapWithoutMatchingRow: named.filter((pair) => !datedRows.has(datedKey(pair))),
      rowsNotNamedByBitmap: rows.filter((row) => !namedPairs.has(pairKey(row)))
    };
  }

  /** Assert rows and bitmaps agree for the uploads. */
  async function expectParity(submissionUploadIds: string[], step: string): Promise<void> {
    expect(await parityDifference(submissionUploadIds), `rows against bitmaps, ${step}`).to.deep.equal(IN_PARITY);
  }

  /** Whether a bitmap of the uploads names the feature for the rule. Guards a comparison from holding of nothing. */
  async function isNamedByBitmap(
    submissionUploadIds: string[],
    submissionFeatureId: number,
    securityRuleId: number
  ): Promise<boolean> {
    return (await pairsNamedByBitmaps(submissionUploadIds)).some(
      (pair) => pair.submission_feature_id === submissionFeatureId && pair.security_rule_id === securityRuleId
    );
  }

  /** Both tables as stored for one upload, to show that a refused write changed nothing. */
  async function storedState(submissionUploadId: string): Promise<{ bitmaps: unknown[]; rows: unknown[] }> {
    const bitmaps = await connection.sql(SQL`
      SELECT
        submission_upload_security_assignment_id,
        security_rule_id,
        submission_upload_review_id,
        submission_upload_security_id,
        rb_to_array(assigned_feature_ids) AS assigned_feature_ids,
        rb_to_array(coverage_feature_ids) AS coverage_feature_ids,
        record_effective_date::text AS record_effective_date,
        record_end_date::text AS record_end_date,
        revision_count
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid
      ORDER BY submission_upload_security_assignment_id;
    `);
    const rows = await connection.sql(SQL`
      SELECT
        sfs.submission_feature_security_id,
        sfs.submission_feature_id,
        sfs.security_rule_id,
        sfs.submission_upload_review_id,
        sfs.submission_upload_security_id,
        sfs.record_effective_date::text AS record_effective_date,
        sfs.record_end_date::text AS record_end_date,
        sfs.revision_count
      FROM submission_feature_security sfs
      JOIN submission_feature sf
        ON sf.submission_feature_id = sfs.submission_feature_id
      WHERE sf.submission_upload_id = ${submissionUploadId}::uuid
      ORDER BY sfs.submission_feature_security_id;
    `);

    return { bitmaps: bitmaps.rows, rows: rows.rows };
  }

  // ── AC10b ────────────────────────────────────────────────────────────

  describe('AC10b — rows and bitmaps agree after every writer', () => {
    it('AC10b review add: every feature and rule the bitmaps name has its row with the same dates, and no row lacks its bitmap id', async () => {
      const heldRuleId = await createRule();
      const newRuleId = await createRule();
      // The review already holds one rule on the separate feature.
      await prepareAssignment(heldRuleId, [openId]);
      await expectParity([uploadId], 'fixture, before the add');

      // One add into the bitmap the review already has, and one that starts a bitmap.
      await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        uploadId,
        reviewId,
        heldRuleId,
        [parentId]
      );
      await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        uploadId,
        reviewId,
        newRuleId,
        [parentId, childId]
      );

      expect(await isNamedByBitmap([uploadId], parentId, heldRuleId), 'a bitmap names the added feature').to.equal(
        true
      );
      await expectParity([uploadId], 'after the add');
    });

    it('AC10b review remove: every feature and rule the bitmaps name has its row with the same dates, and no row lacks its bitmap id', async () => {
      const ruleId = await createRule();
      await prepareAssignment(ruleId, [parentId, openId]);
      await expectParity([uploadId], 'fixture, before the remove');

      // The rule stays on the separate feature, so the comparison still has a pair to hold for.
      await reviewSecurityService.deleteSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        uploadId,
        reviewId,
        ruleId,
        [parentId]
      );

      await expectParity([uploadId], 'after the remove');
    });

    it('AC10b review reset: every feature and rule the bitmaps name has its row with the same dates, and no row lacks its bitmap id', async () => {
      const firstRuleId = await createRule();
      const secondRuleId = await createRule();
      await prepareAssignment(firstRuleId, [parentId, openId]);
      await prepareAssignment(secondRuleId, [childId]);
      await expectParity([uploadId], 'fixture, before the reset');

      await reviewSecurityService.deleteSubmissionUploadReviewSecurityAssignments(submissionId, uploadId, reviewId);

      await expectParity([uploadId], 'after the reset');
    });

    it('AC10b screening: every feature and rule the bitmaps name has its row with the same dates, and no row lacks its bitmap id', async () => {
      // Only this test's rule is screened; the seeded rules are deactivated for the transaction.
      await connection.sql(SQL`UPDATE security_rule SET is_active = false WHERE is_active;`);
      const ruleId = await createRule();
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
        VALUES (${ruleId}, ${expression_id}::uuid);
      `);
      await expectParity([uploadId], 'fixture, before screening');

      await new SubmissionUploadSecurityService(connection).screenSubmissionUpload(uploadId, submissionId, null);

      expect(await isNamedByBitmap([uploadId], parentId, ruleId), 'a bitmap names the screened feature').to.equal(true);
      await expectParity([uploadId], 'after screening');
    });

    it('AC10b successor copy: every feature and rule the bitmaps name has its row with the same dates, and no row lacks its bitmap id', async () => {
      const ruleId = await createRule();
      await prepareAssignment(ruleId, [parentId]);
      // An unpublished successor of the parent and of the separate feature in a replacement upload, in the state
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
      const parentSuccessorId = successors.rows.find(
        (row) => row.baseline_submission_feature_id === parentId
      )?.submission_feature_id;
      if (parentSuccessorId === undefined) {
        expect.fail('fixture: a successor was not inserted for the parent');
      }
      const uploadIds = [uploadId, successorUploadId];
      await expectParity(uploadIds, 'fixture, before the copy');

      await new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
        submissionId,
        successorUploadId,
        'baseline'
      );

      expect(
        await isNamedByBitmap([successorUploadId], parentSuccessorId, ruleId),
        "a bitmap of the replacement upload names the parent's successor"
      ).to.equal(true);
      await expectParity(uploadIds, 'after the copy');
    });

    it('AC10b refused write: an add into a bitmap row of the review that has an end date is refused with a conflict, and rows and bitmaps are unchanged', async () => {
      const ruleId = await createRule();
      await prepareAssignment(ruleId, [openId]);
      // The row of this upload, rule and review is ended yesterday by a direct UPDATE, and its per-feature row with it.
      await setSecurityAssignmentDates(connection, openId, ruleId, { endInDays: -1 });
      await connection.sql(SQL`
        UPDATE submission_feature_security
        SET record_end_date = (now() + make_interval(days => -1))::date
        WHERE submission_feature_id = ${openId}
          AND security_rule_id = ${ruleId};
      `);
      await expectParity([uploadId], 'fixture, before the refused add');
      const stateBefore = await storedState(uploadId);
      expect(stateBefore.bitmaps, 'fixture: the ended bitmap row').to.have.lengthOf(1);
      expect(stateBefore.rows, 'fixture: the ended per-feature row').to.have.lengthOf(1);

      let thrown: unknown;
      try {
        await reviewSecurityService.insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          uploadId,
          reviewId,
          ruleId,
          [parentId]
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown, 'the add is refused').to.be.instanceOf(ApiConflictError);
      expect(await storedState(uploadId), 'bitmaps and rows after the refused add').to.deep.equal(stateBefore);
      await expectParity([uploadId], 'after the refused add');
    });
  });
});
