import SQL from 'sql-template-strings';
import { IDBConnection } from '../../database/db';
import { isEffectivelySecured, isSubmissionFeatureCurrent } from '../../repositories/sql-fragments';

/**
 * One feature that the bitmaps and the per-feature rows disagree about.
 */
export interface SecurityAssignmentParityMismatch {
  submission_upload_id: string;
  security_rule_id: number;
  submission_upload_review_id: string | null;
  submission_upload_security_id: number | null;
  submission_feature_id: number;
  /** The side that has the feature: `bitmap` means no row matches it, `rows` means no bitmap holds it. */
  side: 'bitmap' | 'rows';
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
 * The parity query: every feature that the bitmaps in `submission_upload_security_assignment` and the rows
 * in `submission_feature_security` disagree about.
 *
 * Parity holds when, for each upload, rule and source, the union of the bitmaps equals the set of features
 * that have a `submission_feature_security` row for that upload (through the feature's upload), rule and
 * source, whatever the row's dates. Sources are compared null-safely, so rows with neither source pair with
 * a bitmap row with neither source.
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

  const response = await connection.sql(SQL`
    WITH w_bitmap_side AS (
      SELECT DISTINCT
        assignment.submission_upload_id,
        assignment.security_rule_id,
        assignment.submission_upload_review_id,
        assignment.submission_upload_security_id,
        rb_iterate(assignment.assigned_feature_ids) AS submission_feature_id
      FROM submission_upload_security_assignment assignment
      WHERE ${uploadId}::uuid IS NULL
        OR assignment.submission_upload_id = ${uploadId}::uuid
    ),
    w_row_side AS (
      SELECT
        sf.submission_upload_id,
        sfs.security_rule_id,
        sfs.submission_upload_review_id,
        sfs.submission_upload_security_id,
        sfs.submission_feature_id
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
        AND r.submission_upload_review_id IS NOT DISTINCT FROM b.submission_upload_review_id
        AND r.submission_upload_security_id IS NOT DISTINCT FROM b.submission_upload_security_id
        AND r.submission_feature_id = b.submission_feature_id
    )
    UNION ALL
    SELECT r.*, 'rows' AS side
    FROM w_row_side r
    WHERE NOT EXISTS (
      SELECT 1
      FROM w_bitmap_side b
      WHERE b.submission_upload_id = r.submission_upload_id
        AND b.security_rule_id = r.security_rule_id
        AND b.submission_upload_review_id IS NOT DISTINCT FROM r.submission_upload_review_id
        AND b.submission_upload_security_id IS NOT DISTINCT FROM r.submission_upload_security_id
        AND b.submission_feature_id = r.submission_feature_id
    )
    ORDER BY submission_upload_id, security_rule_id, submission_feature_id, side;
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
 * One available feature whose coverage disagrees with `isEffectivelySecured`.
 */
export interface SecurityCoverageParityMismatch {
  submission_feature_id: number;
  /** The side that says secured: `coverage` means only an active bitmap does, `closure` means only the check does. */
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
  /** The stored coverage, sorted. Null when the column is NULL. */
  coverage_feature_ids: number[] | null;
  /** Every closure source that has an assigned feature as an ancestor (itself included), sorted. */
  expected_feature_ids: number[];
  revision_count: number;
  /** Whether the stored coverage is byte-identical to its run-optimised form. Null when the column is NULL. */
  is_run_optimised: boolean | null;
}

/**
 * The coverage parity query: every available feature (current, with its closure self-loop) where being in the
 * coverage of at least one assignment row whose dates are active differs from `isEffectivelySecured`.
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
        `
      )
      .append(isEffectivelySecured('feature.submission_feature_id')).append(SQL` AS is_secured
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
  `)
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
