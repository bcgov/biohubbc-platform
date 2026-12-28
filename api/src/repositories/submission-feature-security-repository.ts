import type { Knex } from 'knex';
import SQL, { SQLStatement } from 'sql-template-strings';
import {
  SECURITY_ASSIGNMENT_UPLOAD_LOCK_PREFIX,
  SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED,
  SECURITY_COVERAGE_LOCK_PREFIX,
  SECURITY_COVERAGE_LOCK_SEED
} from '../constants/database-lock-keys';
import { SECURITY_COVERAGE_LOCK_TIMEOUT } from '../constants/security';
import { getKnex } from '../database/db';
import {
  NormalizedDeleteSubmissionFeatureSecurity,
  NormalizedDeleteSubmissionFeatureSecurityRules,
  NormalizedInsertScreenedSubmissionFeatureSecurity,
  NormalizedInsertSubmissionFeatureSecurity,
  NormalizedSubmissionFeatureSecurityFeatureScope,
  NormalizedSubmissionFeatureSecurityRulesFilters,
  SubmissionFeatureSecurityCopyFrom,
  SubmissionFeatureSecurityCopyLockUpload,
  SubmissionFeatureSecurityCoverageScope,
  SubmissionFeatureSecurityReplacedState,
  SubmissionFeatureSecurityRule,
  SubmissionFeatureSecurityRulesFilters,
  SubmissionFeatureSecurityRulesResult,
  SubmissionFeatureSecurityScreeningWrite,
  SubmissionFeatureSecuritySelectedRulesResult
} from '../models/submission-feature-security';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import {
  isSecurityAssignmentActive,
  isSecurityAssignmentOpen,
  isSubmissionFeatureCurrent,
  mergeIntoSecurityAssignmentBitmap,
  mergeIntoSubmissionFeatureSecurityRow
} from './sql-fragments';
import { buildSubmissionUploadFeatureIdsSubquery } from './submission-upload-feature-search';

export class SubmissionFeatureSecurityRepository extends BaseRepository {
  /**
   * Copy current rules to each occurrence of a pending upload from the feature it follows: its reconciliation
   * baseline, or the published feature it replaces (`copyFrom`). That feature is called its baseline below.
   *
   * Reads what reconciliation stored on each occurrence, so it must run after classification. For each
   * active assignment row of the submission's other uploads, the successors of the baselines it holds are added to
   * the successor upload's assignment row for the same rule and source, effective now and with the predecessor
   * row's end date. A successor an active row of the upload already holds under the rule, in any source, is left
   * where it is, so a retry rewrites no row. A successor held only by a row that has ended is
   * not secured by the rule: it is copied, and leaves that row, as a review add reactivates a feature. A row left
   * empty stays until {@link deleteEmptySubmissionUploadSecurityAssignments} runs. Predecessor rows are left
   * unchanged.
   *
   * Also writes the per-feature rows (`submission_feature_security`), in the same statement and from the same
   * bitmaps: one row for each feature the upload's bitmaps gain, with the rule and source of the bitmap row it joins
   * and that row's dates. The readers of this release do not read them; a pod of the release before it, and a
   * rollback to it, do. The rows' unique key is the feature and the rule, whatever the source, so a row that already
   * exists for a feature this statement assigns is rewritten to the source and dates of the feature's bitmap row.
   *
   * The upload's baselines are built into one bitmap and intersected with each predecessor row, and only the
   * intersection is expanded, so the cost follows the upload's features and the submission's assignment rows.
   * Bitmaps are stored run-optimised.
   *
   * A row has one date pair for all its features, and no write changes the dates of an existing row
   * ({@link mergeIntoSecurityAssignmentBitmap}). So the statement writes nothing at all, and returns the rules
   * concerned, when the successors of one rule and source would need two date pairs: the predecessor rows they come
   * from have different end dates, or the upload already has a row for the rule and source that is not yet in effect
   * or has another end date. Predecessor rows read here are all active, so their effective dates do not matter: the
   * successor row is effective now. The caller refuses the copy when a rule is returned.
   *
   * A rule that is not yet in effect refuses the copy too: a row of another upload that holds a baseline from a
   * later date, which the copy cannot carry; and a row of the successor upload that holds, from a later date, a
   * successor the copy secures, which the copy would drop.
   *
   * The caller holds the upload's assignment lock ({@link lockSecurityAssignmentUpload}): this reads the upload's
   * bitmaps and writes them back. A feature stays in one source's bitmap per rule only because its baseline is, and
   * a baseline is one feature. The caller also holds the assignment lock of every upload that holds a baseline
   * ({@link getSubmissionFeatureSecurityCopyLockUploads}): this reads their bitmaps, and a rule a review added to a
   * baseline after this statement's snapshot would not reach the successor.
   *
   * @param {string} submissionUploadId Pending successor upload identifier.
   * @param {SubmissionFeatureSecurityCopyFrom} copyFrom Which feature each occurrence takes its rules from
   *   ({@link getSubmissionFeatureSecurityCopyPairsSql}): its stored baseline, or the published feature it replaces.
   * @returns {Promise<Pick<SubmissionFeatureSecurityRule, 'security_rule_id'>[]>} Empty when the copy was made. Else
   *   the rule of each successor row that would need two date pairs, and each rule that is not yet in effect;
   *   nothing was written. A rule can repeat.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async copySubmissionFeatureSecurityToSuccessors(
    submissionUploadId: string,
    copyFrom: SubmissionFeatureSecurityCopyFrom
  ): Promise<Pick<SubmissionFeatureSecurityRule, 'security_rule_id'>[]> {
    const sqlStatement = SQL`
      WITH incoming AS MATERIALIZED (`
      .append(this.getSubmissionFeatureSecurityCopyPairsSql(submissionUploadId, copyFrom))
      .append(
        SQL`
      ), baselines AS MATERIALIZED (
        SELECT rb_build_agg(incoming.baseline_submission_feature_id) AS feature_ids
        FROM incoming
      ), held AS MATERIALIZED (
        -- What an active row of the successor upload already holds per rule, in any source. A successor held only
        -- by a row that has ended is not secured by the rule, so it is copied.
        SELECT own.security_rule_id, rb_or_agg(own.assigned_feature_ids) AS feature_ids
        FROM submission_upload_security_assignment own
        WHERE own.submission_upload_id = ${submissionUploadId}::uuid
          AND `
      )
      .append(isSecurityAssignmentActive('own', 'statement_timestamp()'))
      .append(
        SQL`
        GROUP BY own.security_rule_id
      ), predecessor AS MATERIALIZED (
        SELECT
          assignment.submission_upload_security_assignment_id,
          assignment.security_rule_id,
          assignment.submission_upload_review_id,
          assignment.submission_upload_security_id,
          assignment.record_end_date,
          rb_and(assignment.assigned_feature_ids, baselines.feature_ids) AS baseline_feature_ids
        FROM submission_upload successor_upload
        JOIN submission_upload predecessor_upload
          ON predecessor_upload.submission_id = successor_upload.submission_id
         AND predecessor_upload.submission_upload_id <> successor_upload.submission_upload_id
        JOIN submission_upload_security_assignment assignment
          ON assignment.submission_upload_id = predecessor_upload.submission_upload_id
        CROSS JOIN baselines
        WHERE successor_upload.submission_upload_id = ${submissionUploadId}::uuid
          -- Judged at this statement's start, not the transaction's: the copy waits for the baseline uploads' locks,
          -- and a rule added meanwhile on the far side of midnight must not read as not yet in effect.
          AND `
      )
      .append(isSecurityAssignmentActive('assignment', 'statement_timestamp()'))
      .append(
        SQL`
          -- No baseline at all compares as NULL and selects no row.
          AND rb_intersect(assignment.assigned_feature_ids, baselines.feature_ids)
      ), mapped AS (
        -- Each predecessor row's baselines, as their successors in this upload.
        SELECT
          predecessor.submission_upload_security_assignment_id,
          predecessor.security_rule_id,
          predecessor.submission_upload_review_id,
          predecessor.submission_upload_security_id,
          predecessor.record_end_date,
          rb_build_agg(incoming.submission_feature_id) AS feature_ids
        FROM predecessor
        CROSS JOIN LATERAL rb_iterate(predecessor.baseline_feature_ids) AS baseline(submission_feature_id)
        JOIN incoming
          ON incoming.baseline_submission_feature_id = baseline.submission_feature_id
        GROUP BY
          predecessor.submission_upload_security_assignment_id,
          predecessor.security_rule_id,
          predecessor.submission_upload_review_id,
          predecessor.submission_upload_security_id,
          predecessor.record_end_date
      ), missing AS (
        SELECT
          mapped.security_rule_id,
          mapped.submission_upload_review_id,
          mapped.submission_upload_security_id,
          mapped.record_end_date,
          rb_andnot(mapped.feature_ids, COALESCE(held.feature_ids, rb_build('{}'::integer[]))) AS feature_ids
        FROM mapped
        LEFT JOIN held
          ON held.security_rule_id = mapped.security_rule_id
      ), incoming_rows AS MATERIALIZED (
        -- One row per rule and source: the row the upload gains or the features its existing row gains.
        SELECT
          missing.security_rule_id,
          missing.submission_upload_review_id,
          missing.submission_upload_security_id,
          rb_runoptimize(rb_or_agg(missing.feature_ids)) AS feature_ids,
          max(missing.record_end_date) AS record_end_date,
          count(DISTINCT COALESCE(missing.record_end_date, 'infinity'::date)) AS end_date_count
        FROM missing
        -- Only the predecessor rows that give the upload a feature set the dates.
        WHERE NOT rb_is_empty(missing.feature_ids)
        GROUP BY missing.security_rule_id, missing.submission_upload_review_id, missing.submission_upload_security_id
      ), gained AS MATERIALIZED (
        SELECT incoming_rows.security_rule_id, rb_or_agg(incoming_rows.feature_ids) AS feature_ids
        FROM incoming_rows
        GROUP BY incoming_rows.security_rule_id
      ), refused AS MATERIALIZED (
        -- The rows that would need two date pairs. One is enough to write nothing.
        SELECT incoming_rows.security_rule_id
        FROM incoming_rows
        LEFT JOIN submission_upload_security_assignment target
          ON target.submission_upload_id = ${submissionUploadId}::uuid
         AND target.security_rule_id = incoming_rows.security_rule_id
         AND target.submission_upload_review_id IS NOT DISTINCT FROM incoming_rows.submission_upload_review_id
         AND target.submission_upload_security_id IS NOT DISTINCT FROM incoming_rows.submission_upload_security_id
        WHERE incoming_rows.end_date_count > 1
          OR target.record_effective_date > statement_timestamp()
          OR (
            target.submission_upload_security_assignment_id IS NOT NULL
            AND target.record_end_date IS DISTINCT FROM incoming_rows.record_end_date
          )
        UNION ALL
        -- A rule a baseline holds from a later date. The copy writes rows that are effective now, so it cannot
        -- carry the date, and the baseline is about to be replaced or superseded: left behind, the rule would not
        -- reach the successor when its date comes.
        SELECT assignment.security_rule_id
        FROM submission_upload successor_upload
        JOIN submission_upload predecessor_upload
          ON predecessor_upload.submission_id = successor_upload.submission_id
         AND predecessor_upload.submission_upload_id <> successor_upload.submission_upload_id
        JOIN submission_upload_security_assignment assignment
          ON assignment.submission_upload_id = predecessor_upload.submission_upload_id
        CROSS JOIN baselines
        WHERE successor_upload.submission_upload_id = ${submissionUploadId}::uuid
          AND assignment.record_effective_date > statement_timestamp()
          AND rb_intersect(assignment.assigned_feature_ids, baselines.feature_ids)
        UNION ALL
        -- A successor the copy secures that a row of the upload holds for the rule from a later date. Taking it out
        -- of that row would drop the later assignment, and leaving it would put it in two rows for the rule.
        SELECT gained.security_rule_id
        FROM gained
        JOIN submission_upload_security_assignment scheduled
          ON scheduled.submission_upload_id = ${submissionUploadId}::uuid
         AND scheduled.security_rule_id = gained.security_rule_id
        WHERE scheduled.record_effective_date > statement_timestamp()
          AND rb_intersect(scheduled.assigned_feature_ids, gained.feature_ids)
      ), moved AS (
        -- A successor the copy secures again leaves every ended row of the upload that holds it for the rule, so it
        -- stays in one source's bitmap per rule. An active row does not hold it (held), and a row not yet in effect
        -- that holds it refuses the copy.
        UPDATE submission_upload_security_assignment other
        SET assigned_feature_ids = rb_runoptimize(rb_andnot(other.assigned_feature_ids, gained.feature_ids))
        FROM gained
        WHERE other.submission_upload_id = ${submissionUploadId}::uuid
          AND other.security_rule_id = gained.security_rule_id
          AND other.record_end_date <= statement_timestamp()
          AND rb_intersect(other.assigned_feature_ids, gained.feature_ids)
          AND NOT EXISTS (SELECT 1 FROM refused)
      ), copied_rows AS (
        -- The per-feature rows of the features the bitmaps gain below, with the dates their bitmap row has after
        -- this statement: the dates of the row the upload already has for the rule and source, else from now to the
        -- predecessor rows' end date.
        INSERT INTO submission_feature_security AS feature_row (
          submission_feature_id,
          security_rule_id,
          submission_upload_review_id,
          submission_upload_security_id,
          record_effective_date,
          record_end_date
        )
        SELECT
          feature.submission_feature_id,
          incoming_rows.security_rule_id,
          incoming_rows.submission_upload_review_id,
          incoming_rows.submission_upload_security_id,
          COALESCE(target.record_effective_date, now()::date),
          incoming_rows.record_end_date
        FROM incoming_rows
        CROSS JOIN LATERAL rb_iterate(incoming_rows.feature_ids) AS feature(submission_feature_id)
        LEFT JOIN submission_upload_security_assignment target
          ON target.submission_upload_id = ${submissionUploadId}::uuid
         AND target.security_rule_id = incoming_rows.security_rule_id
         AND target.submission_upload_review_id IS NOT DISTINCT FROM incoming_rows.submission_upload_review_id
         AND target.submission_upload_security_id IS NOT DISTINCT FROM incoming_rows.submission_upload_security_id
        WHERE NOT EXISTS (SELECT 1 FROM refused)
        `
      )
      .append(mergeIntoSubmissionFeatureSecurityRow('feature_row'))
      .append(
        SQL`
      ), written AS (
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
          ${submissionUploadId}::uuid,
          incoming_rows.security_rule_id,
          incoming_rows.submission_upload_review_id,
          incoming_rows.submission_upload_security_id,
          incoming_rows.feature_ids,
          -- Empty until updateSecurityCoverage recomputes it, in this transaction.
          rb_build('{}'::integer[]),
          now(),
          -- The one end date of the predecessor rows: refused above when they have several.
          incoming_rows.record_end_date
        FROM incoming_rows
        WHERE NOT EXISTS (SELECT 1 FROM refused)
    `
      )
      .append(mergeIntoSecurityAssignmentBitmap('t')).append(`
      )
      SELECT refused.security_rule_id FROM refused
    `);

    const response = await this.connection.sql(
      sqlStatement,
      SubmissionFeatureSecurityRule.pick({ security_rule_id: true })
    );
    return response.rows;
  }

  /**
   * The pairs a successor copy works from: each occurrence of the pending upload that gets rules, with the feature it
   * gets them from, named `baseline_submission_feature_id`. Read by the copy and by the query that names the uploads
   * the copy locks, so both always select the same features.
   *
   * - `baseline`: the baseline reconciliation stored on the occurrence. When several uploads wait for a decision it
   *   is the occurrence of the upload this one supersedes, which is not published.
   * - `published`: the current published feature with the occurrence's source identifier, selected as
   *   `linkReconciledSubmissionFeaturePredecessors` selects the feature the occurrence replaces at approval. The
   *   caller holds the submission's feature-state lock, so the features paired here are the ones approval ends.
   *
   * @param {string} submissionUploadId Pending successor upload identifier.
   * @param {SubmissionFeatureSecurityCopyFrom} copyFrom Which feature each occurrence takes its rules from.
   * @returns {SQLStatement} A select of `submission_feature_id` and `baseline_submission_feature_id`.
   */
  private getSubmissionFeatureSecurityCopyPairsSql(
    submissionUploadId: string,
    copyFrom: SubmissionFeatureSecurityCopyFrom
  ): SQLStatement {
    if (copyFrom === 'baseline') {
      return SQL`
        SELECT sf.submission_feature_id, sf.baseline_submission_feature_id
        FROM submission_feature sf
        WHERE sf.submission_upload_id = ${submissionUploadId}::uuid
          AND sf.reconciliation IS NOT NULL
          AND sf.record_effective_date IS NULL
          AND sf.record_end_date IS NULL
          AND sf.baseline_submission_feature_id IS NOT NULL
      `;
    }

    return SQL`
        SELECT sf.submission_feature_id, published.submission_feature_id AS baseline_submission_feature_id
        FROM submission_feature sf
        JOIN submission_feature published
          ON published.submission_id = sf.submission_id
         AND published.source_id = sf.source_id
         AND `.append(isSubmissionFeatureCurrent('published')).append(SQL`
        WHERE sf.submission_upload_id = ${submissionUploadId}::uuid
          AND sf.reconciliation IS NOT NULL
          AND sf.record_effective_date IS NULL
          AND sf.record_end_date IS NULL
      `);
  }

  /**
   * The uploads whose assignment locks a successor copy takes before it runs: the successor upload itself and every
   * upload that holds a baseline of one of its occurrences, each once, in the order the locks are taken.
   *
   * {@link copySubmissionFeatureSecurityToSuccessors} reads the assignment bitmaps of the baselines' uploads. A
   * feature is only ever in a bitmap of its own upload, so those are the only bitmaps the copy depends on; an upload
   * of the submission that holds no baseline is not locked. The incoming occurrences are selected as the copy
   * selects them.
   *
   * The order is the uuid order, the same in every session, so two copies that share uploads take their locks in
   * the same order and cannot deadlock each other. The ids are returned as PostgreSQL writes a uuid.
   *
   * Reads baselines, so it must run after classification, in the transaction that classified.
   *
   * @param {string} submissionUploadId Pending successor upload identifier.
   * @param {SubmissionFeatureSecurityCopyFrom} copyFrom Which feature each occurrence takes its rules from, as the
   *   copy is given it.
   * @returns {Promise<SubmissionFeatureSecurityCopyLockUpload[]>} The uploads to lock, in lock order. Never empty:
   *   the successor upload is always one of them.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async getSubmissionFeatureSecurityCopyLockUploads(
    submissionUploadId: string,
    copyFrom: SubmissionFeatureSecurityCopyFrom
  ): Promise<SubmissionFeatureSecurityCopyLockUpload[]> {
    const sqlStatement = SQL`
      SELECT lock_upload.submission_upload_id
      FROM (
        SELECT ${submissionUploadId}::uuid AS submission_upload_id
        UNION
        SELECT baseline.submission_upload_id
        FROM (`.append(this.getSubmissionFeatureSecurityCopyPairsSql(submissionUploadId, copyFrom)).append(SQL`
        ) incoming
        JOIN submission_feature baseline
          ON baseline.submission_feature_id = incoming.baseline_submission_feature_id
      ) lock_upload
      ORDER BY lock_upload.submission_upload_id;
    `);

    const response = await this.connection.sql(sqlStatement, SubmissionFeatureSecurityCopyLockUpload);
    return response.rows;
  }

  /**
   * List rules with direct assignment coverage for the selected upload features, applied rules first.
   *
   * Coverage is computed over the active features that rule assignment can change, so a rule reads as applied exactly
   * when assigning it would change nothing.
   *
   * The selection is built into one bitmap and each rule's active assignment bitmaps of the upload are intersected
   * with it, so the cost follows the number of assignment rows of the upload, not the number of selected features.
   * Only this upload's rows are read: the selection is inside the upload, and a feature is only ever in a bitmap of
   * its own upload (every assignment writer selects within one upload).
   *
   * @param {number} submissionId Submission boundary.
   * @param {string} submissionUploadId Upload boundary for every feature in scope.
   * @param {NormalizedSubmissionFeatureSecurityRulesFilters} filters Feature IDs or expression scope, plus optional rule-name matching.
   * @param {ApiPaginationOptions} pagination Requested page.
   * @returns {Promise<SubmissionFeatureSecuritySelectedRulesResult>} Rule application state and total count.
   */
  async getSubmissionFeatureSecuritySelectedRules(
    submissionId: number,
    submissionUploadId: string,
    filters: NormalizedSubmissionFeatureSecurityRulesFilters,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionFeatureSecuritySelectedRulesResult> {
    const featureIds = buildSubmissionUploadFeatureIdsSubquery(
      submissionId,
      submissionUploadId,
      filters.expression
    ).whereNull('anchor_sf.record_end_date');
    if (filters.submissionFeatureIds) {
      featureIds.whereIn('anchor_sf.submission_feature_id', filters.submissionFeatureIds);
    }
    const knex = getKnex();

    const query = knex.raw(
      `
      WITH features AS MATERIALIZED (
        SELECT rb_build_agg(selected.submission_feature_id) AS feature_ids, count(*) AS feature_count
        FROM (?) selected
      ), coverage AS (
        SELECT assignment.security_rule_id,
          rb_and_cardinality(rb_or_agg(assignment.assigned_feature_ids), (SELECT feature_ids FROM features)) AS assigned_count
        FROM submission_upload_security_assignment assignment
        WHERE assignment.submission_upload_id = ?::uuid
          AND ${isSecurityAssignmentActive('assignment')}
        GROUP BY assignment.security_rule_id
      ), matches AS (
        SELECT sr.security_rule_id, sr.security_category_id, sr.name, sr.description, sc.name AS category_name,
          (SELECT feature_count FROM features) > 0
            AND COALESCE(coverage.assigned_count, 0) = (SELECT feature_count FROM features) AS applied
        FROM security_rule sr JOIN security_category sc USING (security_category_id)
        LEFT JOIN coverage ON coverage.security_rule_id = sr.security_rule_id
        WHERE sr.record_end_date IS NULL AND sc.record_end_date IS NULL AND sr.name ILIKE ?
      ), page AS (
        SELECT * FROM matches ORDER BY applied DESC, name, security_rule_id
        LIMIT ? OFFSET ?
      )
      SELECT COALESCE((SELECT jsonb_agg(page ORDER BY applied DESC, name, security_rule_id) FROM page), '[]'::jsonb) AS rules,
        (SELECT count(*)::integer FROM matches) AS total;
    `,
      [
        featureIds,
        submissionUploadId,
        '%' + (filters.keyword ?? '') + '%',
        pagination.limit,
        (pagination.page - 1) * pagination.limit
      ]
    );
    const response = await this.connection.knex(query, SubmissionFeatureSecuritySelectedRulesResult);
    return response.rows[0];
  }

  /**
   * Get direct and inherited rules affecting upload features, whatever their lifecycle.
   * Upload features may be unpublished or superseded and absent from submission_feature_closure,
   * so ancestry follows upload-local parent_submission_feature_id links, including self.
   * Each ancestor step is a keyed lookup inside an OFFSET 0 fence with the upload boundary applied to its
   * result, so the walk costs a few index probes per selected feature however large the upload.
   * Each rule's active assignment bitmaps of the upload are loaded once (`assigned`) and every walked ancestor is
   * tested against them in memory. Only this upload's rows are read: the walk stays inside the upload, and a feature
   * is only ever in a bitmap of its own upload (every assignment writer selects within one upload).
   * Name and rule ID provide stable pagination.
   *
   * @param {string} submissionUploadId Upload boundary.
   * @param {number[]} submissionFeatureIds Explicit feature selection; empty selects nothing.
   * @param {SubmissionFeatureSecurityRulesFilters} filters Optional rule-name matching.
   * @param {ApiPaginationOptions} pagination Requested page.
   * @returns {Promise<SubmissionFeatureSecurityRulesResult>} Rule page and count.
   */
  async getSubmissionFeatureSecurityRules(
    submissionUploadId: string,
    submissionFeatureIds: number[],
    filters: SubmissionFeatureSecurityRulesFilters,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionFeatureSecurityRulesResult> {
    const query = SQL`
      WITH RECURSIVE features AS (
        SELECT submission_feature_id FROM submission_feature
        WHERE submission_upload_id = ${submissionUploadId}::uuid
          AND submission_feature_id = ANY(${submissionFeatureIds}::integer[])
      ), ancestors AS (
        SELECT submission_feature_id AS source_id, submission_feature_id AS target_id FROM features
        UNION
        SELECT ancestors.source_id, parent.submission_feature_id
        FROM ancestors
        CROSS JOIN LATERAL (
          SELECT parent.submission_feature_id, parent.submission_upload_id
          FROM submission_feature child
          JOIN submission_feature parent ON parent.submission_feature_id = child.parent_submission_feature_id
          WHERE child.submission_feature_id = ancestors.target_id
          OFFSET 0
        ) parent
        WHERE parent.submission_upload_id = ${submissionUploadId}::uuid
      ), assigned AS MATERIALIZED (
        SELECT assignment.security_rule_id, rb_or_agg(assignment.assigned_feature_ids) AS feature_ids
        FROM submission_upload_security_assignment assignment
        WHERE assignment.submission_upload_id = ${submissionUploadId}::uuid
          AND `.append(isSecurityAssignmentActive('assignment')).append(SQL`
        GROUP BY assignment.security_rule_id
      ), coverage AS (
        SELECT ancestors.source_id AS submission_feature_id, assigned.security_rule_id,
          bool_or(rb_contains(assigned.feature_ids, ancestors.source_id)) AS direct
        FROM ancestors JOIN assigned ON rb_contains(assigned.feature_ids, ancestors.target_id)
        GROUP BY ancestors.source_id, assigned.security_rule_id
      ), matches AS (
        SELECT sr.security_rule_id, sr.security_category_id, sr.name, sr.description, sc.name AS category_name,
          CASE WHEN bool_or(coverage.direct) THEN 'direct' ELSE 'inherited' END AS provenance
        FROM security_rule sr JOIN security_category sc USING (security_category_id)
        LEFT JOIN coverage ON coverage.security_rule_id = sr.security_rule_id
        WHERE sr.record_end_date IS NULL AND sc.record_end_date IS NULL AND sr.name ILIKE ${
          '%' + (filters.keyword ?? '') + '%'
        }
        GROUP BY sr.security_rule_id, sc.name
        HAVING count(coverage.submission_feature_id) > 0
      ), page AS (SELECT * FROM matches ORDER BY name, security_rule_id LIMIT ${pagination.limit} OFFSET ${
      (pagination.page - 1) * pagination.limit
    })
      SELECT COALESCE((SELECT jsonb_agg(page ORDER BY name, security_rule_id) FROM page), '[]'::jsonb) AS rules,
        (SELECT count(*)::integer FROM matches) AS total;
    `);
    const response = await this.connection.sql(query, SubmissionFeatureSecurityRulesResult);
    return response.rows[0];
  }

  /**
   * Assign prevalidated rules to current upload features, in the upload's assignment bitmaps
   * (`submission_upload_security_assignment`). The review orchestrator validates rule/category availability before
   * invoking the mutation service.
   *
   * Per rule, the review's bitmap gains the selected features that no active row of the upload holds for the rule.
   * A feature an active row already holds stays in that row, under its source. A feature held only by a row that is
   * ended or not yet effective leaves that row for the review's (a reactivation). The selection is built into one
   * bitmap and compared with the stored ones by set operations, so the bitmap side's cost follows the upload's
   * assignment rows, not the selected features. The row write below costs one row per feature the add gains.
   *
   * Also writes the per-feature rows (`submission_feature_security`), in the same statement and from the same
   * bitmaps: one row for each feature the review's bitmap gains, with the review as its source and the dates of the
   * review's bitmap row. The readers of this release do not read them; a pod of the release before it, and a
   * rollback to it, do. The rows' unique key is the feature and the rule, whatever the source, so the row of a
   * reactivated feature is rewritten to the review and its dates, as the feature moves between bitmaps.
   *
   * A row has one date pair for all its features, and no write changes the dates of an existing row
   * ({@link mergeIntoSecurityAssignmentBitmap}). So when the review's own row for a rule would gain a feature and is
   * not open ({@link isSecurityAssignmentOpen}: not yet in effect, or with an end date), the statement writes nothing
   * at all, for any rule, and returns that rule. Making the row open instead would secure again every other feature
   * it holds, which the add did not name. The caller refuses the add when a rule is returned.
   *
   * Bitmaps are stored run-optimised. A repeat rewrites no row. A row left empty stays until
   * {@link deleteEmptySubmissionUploadSecurityAssignments} runs.
   *
   * The caller holds the upload's assignment lock ({@link lockSecurityAssignmentUpload}): this reads the upload's
   * bitmaps and writes them back, and only the lock keeps a feature in one source's bitmap per rule.
   *
   * @param {NormalizedInsertSubmissionFeatureSecurity} input Normalized scope, requested rules, and required review ID.
   * @returns {Promise<Pick<SubmissionFeatureSecurityRule, 'security_rule_id'>[]>} Empty when the rules were assigned.
   *   Else the rules whose row for this review is not open; nothing was written.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async insertSubmissionFeatureSecurity(
    input: NormalizedInsertSubmissionFeatureSecurity
  ): Promise<Pick<SubmissionFeatureSecurityRule, 'security_rule_id'>[]> {
    const knex = getKnex();
    const featureIds = this.buildSubmissionFeatureSecurityCandidateQuery(
      input.submissionId,
      input.submissionUploadId,
      input.featureScope
    );
    const query = knex.raw(
      `
      WITH selected AS MATERIALIZED (
        SELECT rb_build_agg(features.submission_feature_id) AS feature_ids
        FROM (?) AS features
      ), own AS MATERIALIZED (
        -- Per rule, the selected features no active row of the upload holds. An empty selection is NULL and
        -- gives no row.
        SELECT candidate.security_rule_id, candidate.feature_ids
        FROM (
          SELECT
            rules.security_rule_id,
            rb_andnot(
              selected.feature_ids,
              COALESCE(
                (
                  SELECT rb_or_agg(active.assigned_feature_ids)
                  FROM submission_upload_security_assignment active
                  WHERE active.submission_upload_id = ?::uuid
                    AND active.security_rule_id = rules.security_rule_id
                    AND ${isSecurityAssignmentActive('active')}
                ),
                rb_build('{}'::integer[])
              )
            ) AS feature_ids
          FROM (SELECT DISTINCT unnest(?::integer[]) AS security_rule_id) rules
          CROSS JOIN selected
        ) candidate
        WHERE NOT rb_is_empty(candidate.feature_ids)
      ), refused AS MATERIALIZED (
        -- The review's own rows that would gain a feature and are not open. One is enough to write nothing.
        SELECT target.security_rule_id
        FROM own
        JOIN submission_upload_security_assignment target
          ON target.security_rule_id = own.security_rule_id
        WHERE target.submission_upload_id = ?::uuid
          AND target.submission_upload_review_id = ?::uuid
          AND target.submission_upload_security_id IS NULL
          AND NOT ${isSecurityAssignmentOpen('target')}
      ), moved AS (
        -- A reactivated feature leaves every other source's bitmap for the rule. Those rows are all inactive:
        -- the features an active row holds are not in own.
        UPDATE submission_upload_security_assignment other
        SET assigned_feature_ids = rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))
        FROM own
        WHERE other.submission_upload_id = ?::uuid
          AND other.security_rule_id = own.security_rule_id
          AND other.submission_upload_review_id IS DISTINCT FROM ?::uuid
          AND rb_intersect(other.assigned_feature_ids, own.feature_ids)
          AND NOT EXISTS (SELECT 1 FROM refused)
      ), assigned_rows AS (
        -- The per-feature rows of the features the review's bitmap gains below, with the dates that bitmap row has
        -- after this statement: its own when it exists (it is open, or the add is refused), else from now.
        INSERT INTO submission_feature_security AS feature_row (
          submission_feature_id,
          security_rule_id,
          submission_upload_review_id,
          submission_upload_security_id,
          record_effective_date,
          record_end_date
        )
        SELECT
          feature.submission_feature_id,
          own.security_rule_id,
          ?::uuid,
          NULL,
          COALESCE(target.record_effective_date, now()::date),
          NULL
        FROM own
        CROSS JOIN LATERAL rb_iterate(own.feature_ids) AS feature(submission_feature_id)
        LEFT JOIN submission_upload_security_assignment target
          ON target.submission_upload_id = ?::uuid
         AND target.security_rule_id = own.security_rule_id
         AND target.submission_upload_review_id = ?::uuid
         AND target.submission_upload_security_id IS NULL
        WHERE NOT EXISTS (SELECT 1 FROM refused)
        ${mergeIntoSubmissionFeatureSecurityRow('feature_row')}
      ), written AS (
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
          ?::uuid,
          own.security_rule_id,
          ?::uuid,
          NULL,
          rb_runoptimize(own.feature_ids),
          -- Empty until updateSecurityCoverage recomputes it, in this transaction.
          rb_build('{}'::integer[]),
          now(),
          NULL
        FROM own
        WHERE NOT EXISTS (SELECT 1 FROM refused)
        ${mergeIntoSecurityAssignmentBitmap('t')}
      )
      SELECT refused.security_rule_id FROM refused
    `,
      [
        featureIds,
        input.submissionUploadId,
        input.securityRuleIds,
        input.submissionUploadId,
        input.submissionUploadReviewId,
        input.submissionUploadId,
        input.submissionUploadReviewId,
        input.submissionUploadReviewId,
        input.submissionUploadId,
        input.submissionUploadReviewId,
        input.submissionUploadId,
        input.submissionUploadReviewId
      ]
    );

    const response = await this.connection.knex(query, SubmissionFeatureSecurityRule.pick({ security_rule_id: true }));
    return response.rows;
  }

  /**
   * Assign each screened rule to the current upload features its expression matches, in the upload's assignment
   * bitmaps (`submission_upload_security_assignment`), with the screening event as the source. Matching is the
   * upload-review search, so it follows upload-local parent and feature-reference relationships, needs neither
   * approval nor published closure, and applies no access filtering. All rules are evaluated and written in one
   * statement, so the matched count is distinct across rules.
   *
   * Per rule, the event's bitmap gains the matched features that no active row of the upload holds for the rule. A
   * feature an active row already holds stays in that row, under its source. A feature held only by a row that is
   * ended or not yet effective leaves that row for the event's (a reactivation). Each rule's matches are built into
   * one bitmap and compared with the stored ones by set operations.
   *
   * Also writes the per-feature rows (`submission_feature_security`), in the same statement and from the same
   * bitmaps: one row for each feature the event's bitmap gains, with the event as its source and the dates of the
   * event's bitmap row. The readers of this release do not read them; a pod of the release before it, and a
   * rollback to it, do. The rows' unique key is the feature and the rule, whatever the source, so the row of a
   * reactivated feature is rewritten to the event and its dates, as the feature moves between bitmaps.
   *
   * A row has one date pair for all its features, and no write changes the dates of an existing row
   * ({@link mergeIntoSecurityAssignmentBitmap}). So when the event's own row for a rule would gain a feature and is
   * not open ({@link isSecurityAssignmentOpen}: not yet in effect, or with an end date), the statement writes nothing
   * at all, for any rule, and returns that rule in `refused_rule_ids`. The caller fails the screening when it is not
   * empty.
   *
   * Bitmaps are stored run-optimised. A repeat rewrites no row. A row left empty stays until
   * {@link deleteEmptySubmissionUploadSecurityAssignments} runs.
   *
   * The caller holds the upload's assignment lock ({@link lockSecurityAssignmentUpload}): this reads the upload's
   * bitmaps and writes them back, and only the lock keeps a feature in one source's bitmap per rule.
   *
   * @param {NormalizedInsertScreenedSubmissionFeatureSecurity} input Upload boundary, rule expressions, and screening event.
   * @returns {Promise<SubmissionFeatureSecurityScreeningWrite>} Distinct matched features, the feature and rule
   *   pairs this statement newly assigned or reactivated, and the rules whose row for this event is not open (when
   *   there is one, nothing was written).
   * @memberof SubmissionFeatureSecurityRepository
   */
  async insertScreenedSubmissionFeatureSecurity(
    input: NormalizedInsertScreenedSubmissionFeatureSecurity
  ): Promise<SubmissionFeatureSecurityScreeningWrite> {
    if (!input.rules.length) {
      return { matched_feature_count: 0, inserted_count: 0, refused_rule_ids: [] };
    }

    const knex = getKnex();
    // Screening assigns rules to active upload features only; the upload search itself also returns ended features.
    const ruleMatches = input.rules.map(({ securityRuleId, expression }) =>
      knex
        .from(
          buildSubmissionUploadFeatureIdsSubquery(input.submissionId, input.submissionUploadId, expression)
            .whereNull('anchor_sf.record_end_date')
            .as('rule_matches')
        )
        .select('rule_matches.submission_feature_id', knex.raw('?::integer AS security_rule_id', [securityRuleId]))
    );
    const matches = ruleMatches.length === 1 ? ruleMatches[0] : knex.unionAll(ruleMatches, true);

    const query = knex.raw(
      `
      WITH matches AS (?), selected AS MATERIALIZED (
        SELECT matches.security_rule_id, rb_build_agg(matches.submission_feature_id) AS feature_ids
        FROM matches
        GROUP BY matches.security_rule_id
      ), own AS MATERIALIZED (
        -- Per rule, the matched features no active row of the upload holds.
        SELECT candidate.security_rule_id, candidate.feature_ids
        FROM (
          SELECT
            selected.security_rule_id,
            rb_andnot(
              selected.feature_ids,
              COALESCE(
                (
                  SELECT rb_or_agg(active.assigned_feature_ids)
                  FROM submission_upload_security_assignment active
                  WHERE active.submission_upload_id = ?::uuid
                    AND active.security_rule_id = selected.security_rule_id
                    AND ${isSecurityAssignmentActive('active')}
                ),
                rb_build('{}'::integer[])
              )
            ) AS feature_ids
          FROM selected
        ) candidate
        WHERE NOT rb_is_empty(candidate.feature_ids)
      ), refused AS MATERIALIZED (
        -- The event's own rows that would gain a feature and are not open. One is enough to write nothing.
        SELECT target.security_rule_id
        FROM own
        JOIN submission_upload_security_assignment target
          ON target.security_rule_id = own.security_rule_id
        WHERE target.submission_upload_id = ?::uuid
          AND target.submission_upload_review_id IS NULL
          AND target.submission_upload_security_id = ?::integer
          AND NOT ${isSecurityAssignmentOpen('target')}
      ), moved AS (
        -- A reactivated feature leaves every other source's bitmap for the rule. Those rows are all inactive:
        -- the features an active row holds are not in own.
        UPDATE submission_upload_security_assignment other
        SET assigned_feature_ids = rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))
        FROM own
        WHERE other.submission_upload_id = ?::uuid
          AND other.security_rule_id = own.security_rule_id
          AND other.submission_upload_security_id IS DISTINCT FROM ?::integer
          AND rb_intersect(other.assigned_feature_ids, own.feature_ids)
          AND NOT EXISTS (SELECT 1 FROM refused)
      ), assigned_rows AS (
        -- The per-feature rows of the features the event's bitmap gains below, with the dates that bitmap row has
        -- after this statement: its own when it exists (it is open, or the screening is refused), else from now.
        INSERT INTO submission_feature_security AS feature_row (
          submission_feature_id,
          security_rule_id,
          submission_upload_review_id,
          submission_upload_security_id,
          record_effective_date,
          record_end_date
        )
        SELECT
          feature.submission_feature_id,
          own.security_rule_id,
          NULL,
          ?::integer,
          COALESCE(target.record_effective_date, now()::date),
          NULL
        FROM own
        CROSS JOIN LATERAL rb_iterate(own.feature_ids) AS feature(submission_feature_id)
        LEFT JOIN submission_upload_security_assignment target
          ON target.submission_upload_id = ?::uuid
         AND target.security_rule_id = own.security_rule_id
         AND target.submission_upload_review_id IS NULL
         AND target.submission_upload_security_id = ?::integer
        WHERE NOT EXISTS (SELECT 1 FROM refused)
        ${mergeIntoSubmissionFeatureSecurityRow('feature_row')}
      ), upserted AS (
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
          ?::uuid,
          own.security_rule_id,
          NULL,
          ?::integer,
          rb_runoptimize(own.feature_ids),
          -- Empty until updateSecurityCoverage recomputes it, in this transaction.
          rb_build('{}'::integer[]),
          now(),
          NULL
        FROM own
        WHERE NOT EXISTS (SELECT 1 FROM refused)
        ${mergeIntoSecurityAssignmentBitmap('t')}
      )
      SELECT
        COALESCE((SELECT rb_cardinality(rb_or_agg(selected.feature_ids)) FROM selected), 0)::integer
          AS matched_feature_count,
        COALESCE((SELECT sum(rb_cardinality(own.feature_ids)) FROM own), 0)::integer AS inserted_count,
        COALESCE((SELECT array_agg(refused.security_rule_id) FROM refused), '{}'::integer[]) AS refused_rule_ids
    `,
      [
        matches,
        input.submissionUploadId,
        input.submissionUploadId,
        input.submissionUploadSecurityId,
        input.submissionUploadId,
        input.submissionUploadSecurityId,
        input.submissionUploadSecurityId,
        input.submissionUploadId,
        input.submissionUploadSecurityId,
        input.submissionUploadId,
        input.submissionUploadSecurityId
      ]
    );

    const response = await this.connection.knex(query, SubmissionFeatureSecurityScreeningWrite);
    return response.rows[0];
  }

  /**
   * Remove requested rules from current upload features, including assignments to ended rules/categories.
   * Empty rule IDs remove nothing.
   *
   * Takes the selected features out of the upload's assignment bitmaps (`submission_upload_security_assignment`)
   * for each rule, whatever the row's source and dates. The selection is built into one bitmap and subtracted from
   * each row that intersects it. A row left empty stays until {@link deleteEmptySubmissionUploadSecurityAssignments}
   * runs.
   *
   * Also deletes the per-feature rows (`submission_feature_security`) of the selected features for the rules, in the
   * same statement and from the same selection. The readers of this release do not read them; a pod of the release
   * before it, and a rollback to it, do.
   *
   * The caller holds the upload's assignment lock ({@link lockSecurityAssignmentUpload}), so no add is writing back
   * a bitmap it read before this removal.
   *
   * @param {NormalizedDeleteSubmissionFeatureSecurityRules} input Normalized scope and requested rule IDs.
   * @returns {Promise<void>} Resolves after removing matching assignments.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async deleteSubmissionFeatureSecurityRules(input: NormalizedDeleteSubmissionFeatureSecurityRules): Promise<void> {
    const knex = getKnex();
    const featureIds = this.buildSubmissionFeatureSecurityCandidateQuery(
      input.submissionId,
      input.submissionUploadId,
      input.featureScope
    );
    const query = knex.raw(
      `
      WITH selected AS MATERIALIZED (
        SELECT rb_build_agg(features.submission_feature_id) AS feature_ids
        FROM (?) AS features
      ), deleted_rows AS (
        -- An empty selection is NULL and iterates to no feature.
        DELETE FROM submission_feature_security feature_row
        USING selected
        CROSS JOIN LATERAL rb_iterate(selected.feature_ids) AS feature(submission_feature_id)
        WHERE feature_row.submission_feature_id = feature.submission_feature_id
          AND feature_row.security_rule_id = ANY(?::integer[])
      )
      UPDATE submission_upload_security_assignment t
      SET assigned_feature_ids = rb_runoptimize(rb_andnot(t.assigned_feature_ids, selected.feature_ids))
      FROM selected
      WHERE t.submission_upload_id = ?::uuid
        AND t.security_rule_id = ANY(?::integer[])
        -- Skip bitmaps that hold none of the selected ids. An empty selection is NULL and matches no row.
        AND rb_intersect(t.assigned_feature_ids, selected.feature_ids)
    `,
      [featureIds, input.securityRuleIds, input.submissionUploadId, input.securityRuleIds]
    );

    await this.connection.knex(query);
  }

  /**
   * Clear all direct assignments from current upload features without changing ancestor assignments outside scope.
   *
   * Takes the selected features out of the upload's assignment bitmaps (`submission_upload_security_assignment`)
   * for every rule, whatever the row's source and dates. The selection is built into one bitmap and subtracted from
   * each row that intersects it. A row left empty stays until {@link deleteEmptySubmissionUploadSecurityAssignments}
   * runs.
   *
   * Also deletes the per-feature rows (`submission_feature_security`) of the selected features, in the same
   * statement and from the same selection. The readers of this release do not read them; a pod of the release before
   * it, and a rollback to it, do.
   *
   * The caller holds the upload's assignment lock ({@link lockSecurityAssignmentUpload}), so no add is writing back
   * a bitmap it read before this removal.
   *
   * @param {NormalizedDeleteSubmissionFeatureSecurity} input Upload boundary and normalized feature scope.
   * @returns {Promise<Pick<SubmissionFeatureSecurityRule, 'security_rule_id'>[]>} The rule of each bitmap row that
   *   lost a feature. A rule repeats when several of its sources did.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async deleteSubmissionFeatureSecurity(
    input: NormalizedDeleteSubmissionFeatureSecurity
  ): Promise<Pick<SubmissionFeatureSecurityRule, 'security_rule_id'>[]> {
    const knex = getKnex();
    const featureIds = this.buildSubmissionFeatureSecurityCandidateQuery(
      input.submissionId,
      input.submissionUploadId,
      input.featureScope
    );
    const query = knex.raw(
      `
      WITH selected AS MATERIALIZED (
        SELECT rb_build_agg(features.submission_feature_id) AS feature_ids
        FROM (?) AS features
      ), deleted_rows AS (
        -- An empty selection is NULL and iterates to no feature.
        DELETE FROM submission_feature_security feature_row
        USING selected
        CROSS JOIN LATERAL rb_iterate(selected.feature_ids) AS feature(submission_feature_id)
        WHERE feature_row.submission_feature_id = feature.submission_feature_id
      )
      UPDATE submission_upload_security_assignment t
      SET assigned_feature_ids = rb_runoptimize(rb_andnot(t.assigned_feature_ids, selected.feature_ids))
      FROM selected
      WHERE t.submission_upload_id = ?::uuid
        -- Skip bitmaps that hold none of the selected ids. An empty selection is NULL and matches no row.
        AND rb_intersect(t.assigned_feature_ids, selected.feature_ids)
      RETURNING t.security_rule_id
    `,
      [featureIds, input.submissionUploadId]
    );

    const response = await this.connection.knex(query, SubmissionFeatureSecurityRule.pick({ security_rule_id: true }));
    return response.rows;
  }

  /**
   * Delete an upload's assignment bitmap rows (`submission_upload_security_assignment`) that hold no
   * feature. Deleting no row is a normal result.
   *
   * Its own statement because the statement that empties a bitmap row cannot also delete it.
   *
   * @param {string} submissionUploadId Upload whose empty rows are deleted.
   * @returns {Promise<void>}
   * @memberof SubmissionFeatureSecurityRepository
   */
  async deleteEmptySubmissionUploadSecurityAssignments(submissionUploadId: string): Promise<void> {
    const sqlStatement = SQL`
      DELETE FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND rb_is_empty(assigned_feature_ids);
    `;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Recompute the stored coverage of a submission's assignment rows:
   * `submission_upload_security_assignment.coverage_feature_ids`.
   *
   * Coverage is the row's assigned features plus their descendants, read from the closure (rows with
   * `is_ancestor = true`, which include each feature's own self-loop), in any upload of the submission. It is
   * computed whatever the row's dates are, and stored run-optimised. While the closure is missing it is empty.
   *
   * Assumes the closure holds current features only, so it does not check that a feature is current. That is
   * true because the rebuild ({@link SubmissionFeatureClosureRepository.computeClosureForSubmission}) selects
   * current features only, and approval ({@link SubmissionUploadService.applySubmissionUploadApproval}), the one
   * path that ends or supersedes a published feature, deletes the submission's closure in the same transaction.
   * Code that ends a published feature any other way must delete or rebuild the closure too, or coverage keeps it.
   *
   * A replaced upload keeps its assignments, so a recompute of every row first drops the features that are no longer
   * current: they have no closure row, and looking each one up would make the closure job slower with every upload.
   * This relies on the closure rebuild selecting features with the same {@link isSubmissionFeatureCurrent}, in the
   * same transaction and so at the same `now()`; a narrower filter would leave secured features out of coverage. A
   * writer runs at a later `now()` and recomputes one upload, so it does not filter.
   *
   * A recompute of one upload looks nothing up while none of the upload's features has been published, as during most
   * of a security review: the closure holds published features only, so the coverage is empty. This asks the features
   * and not the upload's decision, because an upload that is still `pending` can hold published features: approval
   * publishes and records `approved` together, but nothing in the schema ties the two. Seeded uploads are published and
   * left `pending`, and so was any upload without an approved review row when `decision` was added (20260910120000).
   * It is asked in this statement, so after the caller took the coverage lock. Asked before it, the upload could be
   * published and its closure rebuilt while the caller waited, and the empty coverage stored here would leave secured
   * features out.
   *
   * The caller holds the coverage lock ({@link lockSecurityCoverage}) and has finished its own writes.
   *
   * A row another writer holds is waited for, never skipped, so no row in scope is left for someone else to
   * recompute. In practice there is none to wait for: a writer recomputes one upload's rows and holds that upload's
   * assignment lock ({@link lockSecurityAssignmentUpload}), and the closure job holds the coverage lock exclusively,
   * so no writer is beside it.
   *
   * Updating no row is a normal result: a row whose coverage is already right is not rewritten, because the
   * audit trigger stamps every row that is.
   *
   * @param {number} submissionId Submission whose assignment rows are recomputed.
   * @param {SubmissionFeatureSecurityCoverageScope} [changed] Limits which rows are recomputed. Omit it to
   *   recompute every row of the submission, only in the transaction that rebuilt the closure. Descendants always
   *   span the submission.
   * @returns {Promise<void>}
   * @memberof SubmissionFeatureSecurityRepository
   */
  async updateSecurityCoverage(submissionId: number, changed?: SubmissionFeatureSecurityCoverageScope): Promise<void> {
    const sqlStatement = SQL`WITH `;

    if (!changed) {
      sqlStatement.append(SQL`
      current_features AS MATERIALIZED (
        SELECT rb_build_agg(sf.submission_feature_id) AS feature_ids
        FROM submission_feature sf
        WHERE sf.submission_id = ${submissionId}
          AND `);
      sqlStatement.append(isSubmissionFeatureCurrent('sf'));
      sqlStatement.append(`
      ),`);
    }

    sqlStatement.append(`
      -- MATERIALIZED: otherwise the bitmap is computed twice, once to compare and once to store.
      fresh AS MATERIALIZED (
        SELECT
          r.submission_upload_security_assignment_id,
          -- The closure's self-loops bring in the assigned features themselves.
          rb_runoptimize(COALESCE((
            SELECT rb_build_agg(c.source_submission_feature_id)
            FROM rb_iterate(`);

    if (changed) {
      // The first published feature at or after this upload, read from submission_feature_idx11 (published features
      // only), belongs to this upload when it has one. Not EXISTS with an equality: expecting an early match that an
      // unpublished upload does not have, the planner scans the whole table. No row compares as NULL, so not published.
      // Without the index the answer is the same, but finding it can read other uploads' features too.
      sqlStatement.append(SQL`
              CASE WHEN (
                SELECT sf.submission_upload_id
                FROM submission_feature sf
                WHERE sf.submission_upload_id >= ${changed.submissionUploadId}::uuid
                  AND sf.record_effective_date IS NOT NULL
                ORDER BY sf.submission_upload_id
                LIMIT 1
              ) = ${changed.submissionUploadId}::uuid THEN r.assigned_feature_ids END
            `);
    } else {
      sqlStatement.append('rb_and(r.assigned_feature_ids, (SELECT feature_ids FROM current_features))');
    }

    sqlStatement.append(SQL`) AS assigned(submission_feature_id)
            JOIN submission_feature_closure c
              ON c.target_submission_feature_id = assigned.submission_feature_id
             AND c.is_ancestor = true
          ), rb_build('{}'::integer[]))) AS coverage_feature_ids
        FROM submission_upload_security_assignment r
        JOIN submission_upload su ON su.submission_upload_id = r.submission_upload_id
        WHERE su.submission_id = ${submissionId}
    `);

    if (changed) {
      sqlStatement.append(SQL`
          AND r.submission_upload_id = ${changed.submissionUploadId}::uuid
      `);
    }

    if (changed?.securityRuleIds) {
      sqlStatement.append(SQL`
          AND r.security_rule_id = ANY(${changed.securityRuleIds}::integer[])
      `);
    }

    sqlStatement.append(SQL`
        -- Waits for a row another writer holds: skipping it would rely on that writer recomputing it.
        -- A row changed and committed since this statement began is recomputed from its latest version.
        FOR NO KEY UPDATE OF r
      )
      UPDATE submission_upload_security_assignment t
      SET coverage_feature_ids = fresh.coverage_feature_ids
      FROM fresh
      WHERE t.submission_upload_security_assignment_id = fresh.submission_upload_security_assignment_id
        AND t.coverage_feature_ids IS DISTINCT FROM fresh.coverage_feature_ids;
    `);

    await this.connection.sql(sqlStatement);
  }

  /**
   * Take the submission's security coverage lock until the transaction ends.
   *
   * A writer of assignments takes it `shared`, so writers do not wait for each other on it, and before its first
   * assignment write: a writer that waited for the lock while holding assignment rows would deadlock with the
   * closure job, which updates those rows. The closure job takes it `exclusive`, after it has inserted the closure
   * and before it recomputes every row of the submission.
   *
   * Its own statement, so the statements that follow see what earlier holders committed: whichever of a shared
   * and an exclusive holder gets the lock second computes coverage from the other's work too.
   *
   * @param {number} submissionId Submission identifier.
   * @param {'shared' | 'exclusive'} mode Shared for an assignment writer, exclusive for the closure job.
   * @returns {Promise<void>}
   * @memberof SubmissionFeatureSecurityRepository
   */
  async lockSecurityCoverage(submissionId: number, mode: 'shared' | 'exclusive'): Promise<void> {
    const key = SQL`
        hashtextextended(${SECURITY_COVERAGE_LOCK_PREFIX} || ':' || ${submissionId}::text, ${SECURITY_COVERAGE_LOCK_SEED})
      );
    `;
    const sqlStatement =
      mode === 'shared' ? SQL`SELECT pg_advisory_xact_lock_shared(` : SQL`SELECT pg_advisory_xact_lock(`;

    await this.connection.sql(sqlStatement.append(key));
  }

  /**
   * Take the upload's security assignment lock until the transaction ends.
   *
   * Every writer of an upload's assignment bitmaps holds it, exclusive, from before it first reads them until it
   * commits: review add, remove and reset, automatic screening and the successor copy. Each reads the bitmaps and
   * writes them back, so two that ran together could put one feature in two sources' bitmaps for a rule, or write
   * back a feature the other had just removed. The table has no key that prevents either. The successor copy also
   * holds it for each upload whose bitmaps it reads without writing, so a rule added to a baseline is either
   * committed before the copy reads or waits until the copy has committed.
   *
   * Take it after the coverage lock ({@link lockSecurityCoverage}) and before the first statement that reads or
   * writes the upload's assignments. Every writer takes the two in that order, and the closure job takes only the
   * coverage lock. Only the successor copy holds the lock of more than one upload, and it takes them in the order
   * {@link getSubmissionFeatureSecurityCopyLockUploads} returns. So none of them can deadlock another on these locks.
   * A new caller that needs two uploads' locks must take them in that order too.
   *
   * Its own statement, so the statements that follow see what the previous holder committed.
   *
   * The key is built from the id as PostgreSQL writes a uuid, not from the text the caller sent: the id reaches here
   * as the request spelled it, and the writer statements compare it as a uuid, so an upper-case and a lower-case
   * spelling name the same upload and must take the same lock.
   *
   * @param {string} submissionUploadId Upload whose assignment bitmaps the caller changes.
   * @returns {Promise<void>}
   * @memberof SubmissionFeatureSecurityRepository
   */
  async lockSecurityAssignmentUpload(submissionUploadId: string): Promise<void> {
    const sqlStatement = SQL`
      SELECT pg_advisory_xact_lock(
        hashtextextended(
          ${SECURITY_ASSIGNMENT_UPLOAD_LOCK_PREFIX} || ':' || ${submissionUploadId}::uuid::text,
          ${SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED}
        )
      );
    `;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Limit how long the rest of this transaction waits for any lock, to `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   *
   * Run by a request before it takes the coverage lock ({@link lockSecurityCoverage}) and the upload's assignment
   * lock ({@link lockSecurityAssignmentUpload}). The closure job could keep the first, and screening of a large
   * upload the second, for longer than the gateway waits. With the limit, the lock statement fails with `55P03`
   * (lock_not_available), which the connection reports as a conflict (409) the caller can retry. Background jobs
   * do not run it: they wait for the lock.
   *
   * `SET LOCAL` lasts until the transaction ends, so every later lock wait in it is bounded too.
   *
   * @returns {Promise<void>}
   * @memberof SubmissionFeatureSecurityRepository
   */
  async setSecurityCoverageLockTimeout(): Promise<void> {
    await this.setLocalLockTimeout(SECURITY_COVERAGE_LOCK_TIMEOUT);
  }

  /**
   * What a review add on an upload would skip without saying so. The add selects features with no end date
   * ({@link buildSubmissionFeatureSecurityCandidateQuery}), and a feature is ended in two places only:
   *
   * - `upload_ended`: no feature of the upload is without an end date. A newer upload superseded this one while it
   *   waited (`endPendingSubmissionFeatures` ends every pending feature at once), or replaced every feature it
   *   published, or the upload has no features. No selection can save anything.
   * - `selection_replaced`: a feature the selection can include was replaced by a newer upload's feature at
   *   approval: ended, with a successor (`linkReconciledSubmissionFeaturePredecessors`). The feature that replaced
   *   it would not get the rule. With identifiers, the selection is those features. Without, it is taken as the
   *   whole upload: a selection by expression is matched against features with no end date, so it cannot say
   *   which ended features it would have matched.
   *
   * A feature that ended with no successor, in an upload that still has features without an end date, is neither:
   * the add skips it, as it always has.
   *
   * Both probes are index lookups whatever the size of the upload: `submission_feature_idx9` holds the features with
   * no end date, and `submission_feature_idx12` holds the replaced ones (migration `20261219120000`).
   *
   * @param {string} submissionUploadId Upload boundary.
   * @param {number[]} [submissionFeatureIds] Feature identifiers named by the request; omitted when it names none.
   * @returns {Promise<SubmissionFeatureSecurityReplacedState>} Whether the upload has ended, and whether the
   *   selection reaches a replaced feature.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async getSubmissionFeatureSecurityReplacedState(
    submissionUploadId: string,
    submissionFeatureIds?: number[]
  ): Promise<SubmissionFeatureSecurityReplacedState> {
    const sqlStatement = SQL`
      SELECT
        NOT EXISTS (
          SELECT 1
          FROM submission_feature
          WHERE submission_upload_id = ${submissionUploadId}::uuid
            AND record_end_date IS NULL
        ) AS upload_ended,
        EXISTS (
          SELECT 1
          FROM submission_feature
          WHERE submission_upload_id = ${submissionUploadId}::uuid
            AND record_end_date IS NOT NULL
            AND successor_submission_feature_id IS NOT NULL
    `;
    if (submissionFeatureIds) {
      sqlStatement.append(SQL`
            AND submission_feature_id = ANY(${submissionFeatureIds}::integer[])
      `);
    }
    sqlStatement.append(SQL`
        ) AS selection_replaced;
    `);

    const response = await this.connection.sql(sqlStatement, SubmissionFeatureSecurityReplacedState);
    return response.rows[0];
  }

  /**
   * Build current-feature candidates within a submission/upload boundary without executing a query.
   * Expression matching retains the upload search eligibility rules; other scopes use current feature rows directly.
   *
   * @param {number} submissionId Owning submission boundary.
   * @param {string} submissionUploadId Reviewed upload boundary.
   * @param {NormalizedSubmissionFeatureSecurityFeatureScope} featureScope Database-ready feature selection.
   * @returns {Knex.QueryBuilder} Subquery selecting candidate feature IDs.
   */
  private buildSubmissionFeatureSecurityCandidateQuery(
    submissionId: number,
    submissionUploadId: string,
    featureScope: NormalizedSubmissionFeatureSecurityFeatureScope
  ): Knex.QueryBuilder {
    const knex = getKnex();
    const query = knex('submission_feature')
      .select('submission_feature_id')
      .where('submission_id', submissionId)
      .where('submission_upload_id', submissionUploadId)
      .whereNull('record_end_date');

    if (featureScope.submissionFeatureIds) {
      query.whereIn('submission_feature_id', featureScope.submissionFeatureIds);
    } else if (featureScope.expression) {
      const expressionFeatureIds = buildSubmissionUploadFeatureIdsSubquery(
        submissionId,
        submissionUploadId,
        featureScope.expression
      );
      query.whereIn('submission_feature_id', expressionFeatureIds);
    }

    return query;
  }
}
