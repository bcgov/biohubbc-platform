import SQL from 'sql-template-strings';
import { IDBConnection } from '../../database/db';
import {
  isSecurityAssignmentActive,
  isSubmissionFeatureCurrent,
  mergeIntoSecurityAssignmentBitmap
} from '../../repositories/sql-fragments';
import { SubmissionFeatureSecurityRepository } from '../../repositories/submission-feature-security-repository';

/**
 * Assignments a test stores directly, without a writer service: which features get which rules, from which source
 * and with which dates.
 */
export interface SecurityAssignmentFixture {
  /** Features to assign the rules to. They may be in different uploads. */
  submissionFeatureIds: number[];
  securityRuleIds: number[];
  /** Review recorded as the source. Defaults to none. */
  submissionUploadReviewId?: string | null;
  /** Screening event recorded as the source. Defaults to none. */
  submissionUploadSecurityId?: number | null;
  /** Days from today to the effective date; negative is in the past. Defaults to 0, today. */
  effectiveInDays?: number;
  /** Days from today to the end date; negative is in the past. Defaults to null, no end date. */
  endInDays?: number | null;
}

/**
 * One rule a feature is assigned by an active assignment row, with the row's source and dates.
 */
export interface ActiveSecurityAssignment {
  submission_feature_id: number;
  security_rule_id: number;
  submission_upload_review_id: string | null;
  submission_upload_security_id: number | null;
  /** `YYYY-MM-DD`. */
  record_effective_date: string;
  /** `YYYY-MM-DD`, or null. */
  record_end_date: string | null;
}

/**
 * Store assignments directly in `submission_upload_security_assignment`, for a fixture that needs a source or
 * dates no writer service produces, then recompute the coverage of each upload it touched.
 *
 * Each feature is added to the row of its upload, the rule and the source. A feature that a row of its upload
 * already holds for the rule, under any source, is left where it is, so a feature stays in one source per rule.
 * A row has one date pair: features added to an existing row take that row's dates, which are never changed.
 *
 * @param {IDBConnection} connection The test's connection.
 * @param {SecurityAssignmentFixture} input Features, rules, source and dates.
 * @returns {Promise<void>}
 */
export async function insertSecurityAssignments(
  connection: IDBConnection,
  input: SecurityAssignmentFixture
): Promise<void> {
  const reviewId = input.submissionUploadReviewId ?? null;
  const eventId = input.submissionUploadSecurityId ?? null;
  const effectiveInDays = input.effectiveInDays ?? 0;
  const endInDays = input.endInDays ?? null;

  await connection.sql(
    SQL`
      WITH w_selected AS (
        SELECT sf.submission_upload_id, rule.security_rule_id, rb_build_agg(sf.submission_feature_id) AS feature_ids
        FROM submission_feature sf
        CROSS JOIN (SELECT DISTINCT unnest(${input.securityRuleIds}::integer[]) AS security_rule_id) rule
        WHERE sf.submission_feature_id = ANY(${input.submissionFeatureIds}::integer[])
        GROUP BY sf.submission_upload_id, rule.security_rule_id
      ),
      w_missing AS (
        SELECT
          selected.submission_upload_id,
          selected.security_rule_id,
          rb_andnot(
            selected.feature_ids,
            COALESCE(
              (
                SELECT rb_or_agg(held.assigned_feature_ids)
                FROM submission_upload_security_assignment held
                WHERE held.submission_upload_id = selected.submission_upload_id
                  AND held.security_rule_id = selected.security_rule_id
              ),
              rb_build('{}'::integer[])
            )
          ) AS feature_ids
        FROM w_selected selected
      )
      INSERT INTO submission_upload_security_assignment AS t (
        submission_upload_id,
        security_rule_id,
        submission_upload_review_id,
        submission_upload_security_id,
        assigned_feature_ids,
        coverage_feature_ids,
        record_effective_date,
        record_end_date
      )
      SELECT
        missing.submission_upload_id,
        missing.security_rule_id,
        ${reviewId}::uuid,
        ${eventId}::integer,
        rb_runoptimize(missing.feature_ids),
        -- Empty until the recompute below.
        rb_build('{}'::integer[]),
        (now() + make_interval(days => ${effectiveInDays}::integer))::date,
        (now() + make_interval(days => ${endInDays}::integer))::date
      FROM w_missing missing
      WHERE NOT rb_is_empty(missing.feature_ids)
    `.append(mergeIntoSecurityAssignmentBitmap('t'))
  );

  const uploads = await connection.sql<{ submission_id: number; submission_upload_id: string }>(SQL`
    SELECT DISTINCT submission_id, submission_upload_id
    FROM submission_feature
    WHERE submission_feature_id = ANY(${input.submissionFeatureIds}::integer[]);
  `);
  const repository = new SubmissionFeatureSecurityRepository(connection);

  for (const upload of uploads.rows) {
    await repository.updateSecurityCoverage(upload.submission_id, { submissionUploadId: upload.submission_upload_id });
  }
}

/**
 * Change the dates of the assignment rows that hold a feature for a rule. A row has one date pair, so every other
 * feature in those rows gets the dates too. Coverage does not depend on dates and is left as it is.
 *
 * @param {IDBConnection} connection The test's connection.
 * @param {number} submissionFeatureId A feature the rows hold.
 * @param {number} securityRuleId The rule of the rows.
 * @param {{ effectiveInDays?: number; endInDays: number | null }} dates Days from today to each date. The effective
 *   date is left as it is when omitted; a null end is no end date.
 * @returns {Promise<void>}
 */
export async function setSecurityAssignmentDates(
  connection: IDBConnection,
  submissionFeatureId: number,
  securityRuleId: number,
  dates: { effectiveInDays?: number; endInDays: number | null }
): Promise<void> {
  const effectiveInDays = dates.effectiveInDays ?? null;

  await connection.sql(SQL`
    UPDATE submission_upload_security_assignment assignment
    SET
      record_effective_date = COALESCE(
        (now() + make_interval(days => ${effectiveInDays}::integer))::date,
        assignment.record_effective_date
      ),
      record_end_date = (now() + make_interval(days => ${dates.endInDays}::integer))::date
    WHERE assignment.submission_upload_id = (
        SELECT submission_upload_id FROM submission_feature WHERE submission_feature_id = ${submissionFeatureId}
      )
      AND assignment.security_rule_id = ${securityRuleId}
      AND rb_contains(assignment.assigned_feature_ids, ${submissionFeatureId}::integer);
  `);
}

/**
 * Read the rules that active assignment rows assign to features directly, one entry per feature and row, ordered
 * by feature and then rule. Inherited rules and rows that are ended or not yet effective are not returned.
 *
 * @param {IDBConnection} connection An open connection.
 * @param {number[]} submissionFeatureIds The features to read.
 * @returns {Promise<ActiveSecurityAssignment[]>} The features' active direct assignments.
 */
export async function getActiveSecurityAssignments(
  connection: IDBConnection,
  submissionFeatureIds: number[]
): Promise<ActiveSecurityAssignment[]> {
  const response = await connection.sql<ActiveSecurityAssignment>(
    SQL`
      SELECT
        assigned.submission_feature_id,
        assignment.security_rule_id,
        assignment.submission_upload_review_id,
        assignment.submission_upload_security_id,
        assignment.record_effective_date::text AS record_effective_date,
        assignment.record_end_date::text AS record_end_date
      FROM submission_upload_security_assignment assignment
      CROSS JOIN LATERAL rb_iterate(
        rb_and(assignment.assigned_feature_ids, rb_build(${submissionFeatureIds}::integer[]))
      ) AS assigned(submission_feature_id)
      WHERE assignment.submission_upload_id IN (
          SELECT submission_upload_id
          FROM submission_feature
          WHERE submission_feature_id = ANY(${submissionFeatureIds}::integer[])
        )
        AND `.append(isSecurityAssignmentActive('assignment')).append(SQL`
      ORDER BY assigned.submission_feature_id, assignment.security_rule_id;
    `)
  );

  return response.rows;
}

/**
 * One feature that the bitmaps and the per-feature rows disagree about.
 */
export interface SecurityAssignmentParityMismatch {
  submission_upload_id: string;
  security_rule_id: number;
  submission_upload_review_id: string | null;
  submission_upload_security_id: number | null;
  submission_feature_id: number;
  /** `YYYY-MM-DD`. */
  record_effective_date: string;
  /** `YYYY-MM-DD`, or null. */
  record_end_date: string | null;
  /** The side that has the feature: `bitmap` means no row matches it, `rows` means no bitmap holds it. */
  side: 'bitmap' | 'rows';
}

/**
 * The parity query: every feature that the bitmaps in `submission_upload_security_assignment` and the rows
 * in `submission_feature_security` disagree about.
 *
 * Parity holds when each feature a bitmap row names has a `submission_feature_security` row with that bitmap row's
 * upload (through the feature's upload), rule, source and dates, and each row has such a bitmap row. Sources and end
 * dates are compared null-safely. This is what every writer leaves behind. It is stricter than checks C and D of
 * `database/scripts/SIMSBIOHUB-1223-postdeploy.sql`, which let two dates differ when both are past; a feature
 * whose row and bitmap row differ only in dates is returned once for each side.
 *
 * @param {IDBConnection} connection An open connection.
 * @param {string} [submissionUploadId] Limit the comparison to one upload. Omit to compare every upload.
 * @returns {Promise<SecurityAssignmentParityMismatch[]>} The mismatching tuples. Empty when parity holds.
 */
export async function getSecurityAssignmentParityMismatches(
  connection: IDBConnection,
  submissionUploadId?: string
): Promise<SecurityAssignmentParityMismatch[]> {
  const uploadId = submissionUploadId ?? null;

  const response = await connection.sql<SecurityAssignmentParityMismatch>(SQL`
    WITH w_bitmap_side AS (
      SELECT
        assignment.submission_upload_id,
        assignment.security_rule_id,
        assignment.submission_upload_review_id,
        assignment.submission_upload_security_id,
        assigned.submission_feature_id,
        assignment.record_effective_date::text AS record_effective_date,
        assignment.record_end_date::text AS record_end_date
      FROM submission_upload_security_assignment assignment
      CROSS JOIN LATERAL rb_iterate(assignment.assigned_feature_ids) AS assigned(submission_feature_id)
      WHERE ${uploadId}::uuid IS NULL
        OR assignment.submission_upload_id = ${uploadId}::uuid
    ),
    w_row_side AS (
      SELECT
        sf.submission_upload_id,
        sfs.security_rule_id,
        sfs.submission_upload_review_id,
        sfs.submission_upload_security_id,
        sfs.submission_feature_id,
        sfs.record_effective_date::text AS record_effective_date,
        sfs.record_end_date::text AS record_end_date
      FROM submission_feature_security sfs
      JOIN submission_feature sf
        ON sf.submission_feature_id = sfs.submission_feature_id
      WHERE ${uploadId}::uuid IS NULL
        OR sf.submission_upload_id = ${uploadId}::uuid
    )
    SELECT b.*, 'bitmap' AS side
    FROM w_bitmap_side b
    WHERE NOT EXISTS (
      SELECT 1
      FROM w_row_side r
      WHERE r.submission_upload_id = b.submission_upload_id
        AND r.security_rule_id = b.security_rule_id
        AND r.submission_feature_id = b.submission_feature_id
        AND r.submission_upload_review_id IS NOT DISTINCT FROM b.submission_upload_review_id
        AND r.submission_upload_security_id IS NOT DISTINCT FROM b.submission_upload_security_id
        AND r.record_effective_date = b.record_effective_date
        AND r.record_end_date IS NOT DISTINCT FROM b.record_end_date
    )
    UNION ALL
    SELECT r.*, 'rows' AS side
    FROM w_row_side r
    WHERE NOT EXISTS (
      SELECT 1
      FROM w_bitmap_side b
      WHERE b.submission_upload_id = r.submission_upload_id
        AND b.security_rule_id = r.security_rule_id
        AND b.submission_feature_id = r.submission_feature_id
        AND b.submission_upload_review_id IS NOT DISTINCT FROM r.submission_upload_review_id
        AND b.submission_upload_security_id IS NOT DISTINCT FROM r.submission_upload_security_id
        AND b.record_effective_date = r.record_effective_date
        AND b.record_end_date IS NOT DISTINCT FROM r.record_end_date
    )
    ORDER BY submission_upload_id, security_rule_id, submission_feature_id, side;
  `);

  return response.rows;
}

/**
 * One `submission_upload_security_assignment` row, with its bitmap expanded.
 */
export interface SecurityAssignmentBitmapRow {
  submission_upload_id: string;
  security_rule_id: number;
  submission_upload_review_id: string | null;
  submission_upload_security_id: number | null;
  feature_ids: number[];
  revision_count: number;
  /** Whether the stored bitmap is byte-identical to its run-optimised form. */
  is_run_optimised: boolean;
}

/**
 * Features of one upload that two assignment rows of the same rule both hold.
 */
export interface SecurityAssignmentSourceOverlap {
  security_rule_id: number;
  /** The features both rows hold, sorted. */
  feature_ids: number[];
}

/**
 * Read every pair of an upload's assignment rows of one rule that share a feature. A feature belongs in one
 * source's bitmap per rule, whatever the rows' dates; the writers keep it so under the upload's assignment lock.
 *
 * @param {IDBConnection} connection An open connection.
 * @param {string} submissionUploadId The upload whose rows to compare.
 * @returns {Promise<SecurityAssignmentSourceOverlap[]>} The overlapping pairs. Empty when the invariant holds.
 */
export async function getSecurityAssignmentSourceOverlaps(
  connection: IDBConnection,
  submissionUploadId: string
): Promise<SecurityAssignmentSourceOverlap[]> {
  const response = await connection.sql<SecurityAssignmentSourceOverlap>(SQL`
    SELECT
      first.security_rule_id,
      rb_to_array(rb_and(first.assigned_feature_ids, second.assigned_feature_ids)) AS feature_ids
    FROM submission_upload_security_assignment first
    JOIN submission_upload_security_assignment second
      ON second.submission_upload_id = first.submission_upload_id
      AND second.security_rule_id = first.security_rule_id
      AND second.submission_upload_security_assignment_id > first.submission_upload_security_assignment_id
    WHERE first.submission_upload_id = ${submissionUploadId}::uuid
      AND rb_intersect(first.assigned_feature_ids, second.assigned_feature_ids)
    ORDER BY first.security_rule_id, first.submission_upload_security_assignment_id;
  `);

  return response.rows;
}

/**
 * Read the bitmap rows of one upload, ordered by rule and then source.
 *
 * @param {IDBConnection} connection An open connection.
 * @param {string} submissionUploadId The upload whose rows to read.
 * @returns {Promise<SecurityAssignmentBitmapRow[]>} The upload's rows, with each bitmap as a sorted id array.
 */
export async function getSecurityAssignmentBitmapRows(
  connection: IDBConnection,
  submissionUploadId: string
): Promise<SecurityAssignmentBitmapRow[]> {
  const response = await connection.sql(SQL`
    SELECT
      submission_upload_id,
      security_rule_id,
      submission_upload_review_id,
      submission_upload_security_id,
      rb_to_array(assigned_feature_ids) AS feature_ids,
      revision_count,
      assigned_feature_ids::bytea = rb_runoptimize(assigned_feature_ids)::bytea AS is_run_optimised
    FROM submission_upload_security_assignment
    WHERE submission_upload_id = ${submissionUploadId}::uuid
    ORDER BY security_rule_id, submission_upload_review_id, submission_upload_security_id;
  `);

  return response.rows;
}

/**
 * One available feature whose coverage disagrees with the assigned features and the closure.
 */
export interface SecurityCoverageParityMismatch {
  submission_feature_id: number;
  /** The side that says secured: `coverage` means only active coverage does, `closure` means only the closure walk does. */
  secured_by: 'coverage' | 'closure';
}

/**
 * One `submission_upload_security_assignment` row, with its stored coverage beside a fresh computation of it.
 */
export interface SecurityCoverageRow {
  submission_upload_security_assignment_id: number;
  submission_upload_id: string;
  security_rule_id: number;
  submission_upload_review_id: string | null;
  submission_upload_security_id: number | null;
  /** The stored coverage, sorted. */
  coverage_feature_ids: number[];
  /** Every closure source that has an assigned feature as an ancestor (itself included), sorted. */
  expected_feature_ids: number[];
  revision_count: number;
  /** Whether the stored coverage is byte-identical to its run-optimised form. */
  is_run_optimised: boolean;
}

/**
 * The coverage parity query: every available feature (current, with its closure self-loop) where being in the
 * coverage of at least one assignment row whose dates are active differs from a walk of the closure: the feature or
 * a closure ancestor is in the assigned features of an active assignment row. Coverage is stored and the walk is
 * computed here, so a difference is a coverage that was not recomputed.
 *
 * The active coverage is always the union over every row, even when the features are limited to one submission, so a
 * feature wrongly covered by another submission's row is also reported.
 *
 * @param {IDBConnection} connection An open connection.
 * @param {number} [submissionId] Limit the features to one submission. Omit to compare every submission.
 * @returns {Promise<SecurityCoverageParityMismatch[]>} The mismatching features. Empty when parity holds.
 */
export async function getSecurityCoverageParityMismatches(
  connection: IDBConnection,
  submissionId?: number
): Promise<SecurityCoverageParityMismatch[]> {
  const submissionIdFilter = submissionId ?? null;

  const response = await connection.sql(
    SQL`
    WITH w_active_coverage AS MATERIALIZED (
      SELECT rb_iterate(rb_or_agg(assignment.coverage_feature_ids)) AS submission_feature_id
      FROM submission_upload_security_assignment assignment
      WHERE assignment.record_effective_date <= now()
        AND (assignment.record_end_date IS NULL OR now() < assignment.record_end_date)
    ),
    w_active_assigned AS MATERIALIZED (
      SELECT rb_or_agg(assignment.assigned_feature_ids) AS feature_ids
      FROM submission_upload_security_assignment assignment
      WHERE assignment.record_effective_date <= now()
        AND (assignment.record_end_date IS NULL OR now() < assignment.record_end_date)
    ),
    w_available_feature AS MATERIALIZED (
      SELECT sf.submission_feature_id
      FROM submission_feature sf
      JOIN submission_feature_closure self_loop
        ON self_loop.source_submission_feature_id = sf.submission_feature_id
        AND self_loop.target_submission_feature_id = sf.submission_feature_id
      WHERE (${submissionIdFilter}::integer IS NULL OR sf.submission_id = ${submissionIdFilter}::integer)
        AND `
      .append(isSubmissionFeatureCurrent('sf'))
      .append(
        SQL`
    ),
    w_compared AS (
      SELECT
        feature.submission_feature_id,
        coverage.submission_feature_id IS NOT NULL AS is_covered,
        -- The features compared all have their closure self-loop, so the access check's fail-closed branch is not
        -- part of the comparison.
        EXISTS (
          SELECT 1
          FROM submission_feature_closure c
          WHERE c.source_submission_feature_id = feature.submission_feature_id
            AND c.is_ancestor = true
            AND rb_contains((SELECT feature_ids FROM w_active_assigned), c.target_submission_feature_id)
        ) AS is_secured
      FROM w_available_feature feature
      LEFT JOIN w_active_coverage coverage
        ON coverage.submission_feature_id = feature.submission_feature_id
    )
    SELECT
      submission_feature_id,
      CASE WHEN is_covered THEN 'coverage' ELSE 'closure' END AS secured_by
    FROM w_compared
    WHERE is_covered <> is_secured
    ORDER BY submission_feature_id;
  `
      )
  );

  return response.rows;
}

/**
 * Read the assignment rows of one submission, across its uploads, each with its stored coverage and the coverage
 * computed afresh from its assigned set and `submission_feature_closure`.
 *
 * @param {IDBConnection} connection An open connection.
 * @param {number} submissionId The submission whose rows to read.
 * @returns {Promise<SecurityCoverageRow[]>} The submission's rows, ordered by id.
 */
export async function getSecurityCoverageRows(
  connection: IDBConnection,
  submissionId: number
): Promise<SecurityCoverageRow[]> {
  const response = await connection.sql(SQL`
    WITH w_assignment AS MATERIALIZED (
      SELECT assignment.*
      FROM submission_upload_security_assignment assignment
      JOIN submission_upload su
        ON su.submission_upload_id = assignment.submission_upload_id
      WHERE su.submission_id = ${submissionId}
    ),
    w_assigned_feature AS (
      SELECT
        submission_upload_security_assignment_id,
        rb_iterate(assigned_feature_ids) AS submission_feature_id
      FROM w_assignment
    ),
    w_expected AS (
      SELECT
        assigned.submission_upload_security_assignment_id,
        array_agg(
          DISTINCT closure.source_submission_feature_id ORDER BY closure.source_submission_feature_id
        ) AS feature_ids
      FROM w_assigned_feature assigned
      JOIN submission_feature_closure closure
        ON closure.target_submission_feature_id = assigned.submission_feature_id
        AND closure.is_ancestor = true
      GROUP BY assigned.submission_upload_security_assignment_id
    )
    SELECT
      assignment.submission_upload_security_assignment_id,
      assignment.submission_upload_id,
      assignment.security_rule_id,
      assignment.submission_upload_review_id,
      assignment.submission_upload_security_id,
      rb_to_array(assignment.coverage_feature_ids) AS coverage_feature_ids,
      COALESCE(expected.feature_ids, ARRAY[]::integer[]) AS expected_feature_ids,
      assignment.revision_count,
      assignment.coverage_feature_ids::bytea
        = rb_runoptimize(assignment.coverage_feature_ids)::bytea AS is_run_optimised
    FROM w_assignment assignment
    LEFT JOIN w_expected expected
      ON expected.submission_upload_security_assignment_id = assignment.submission_upload_security_assignment_id
    ORDER BY assignment.submission_upload_security_assignment_id;
  `);

  return response.rows;
}
