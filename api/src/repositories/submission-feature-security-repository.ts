import type { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { SECURITY_COVERAGE_LOCK_PREFIX, SECURITY_COVERAGE_LOCK_SEED } from '../constants/database-lock-keys';
import { SECURITY_COVERAGE_LOCK_TIMEOUT } from '../constants/security';
import { getKnex } from '../database/db';
import {
  NormalizedDeleteSubmissionFeatureSecurity,
  NormalizedDeleteSubmissionFeatureSecurityRules,
  NormalizedInsertScreenedSubmissionFeatureSecurity,
  NormalizedInsertSubmissionFeatureSecurity,
  NormalizedSubmissionFeatureSecurityFeatureScope,
  NormalizedSubmissionFeatureSecurityRulesFilters,
  SubmissionFeatureSecurityCoverageScope,
  SubmissionFeatureSecurityRecord,
  SubmissionFeatureSecurityRule,
  SubmissionFeatureSecurityRulesFilters,
  SubmissionFeatureSecurityRulesResult,
  SubmissionFeatureSecurityScreeningResult,
  SubmissionFeatureSecuritySelectedRulesResult
} from '../models/submission-feature-security';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import { isSubmissionFeatureCurrent, mergeIntoSecurityAssignmentBitmap } from './sql-fragments';
import { buildSubmissionUploadFeatureIdsSubquery } from './submission-upload-feature-search';

export class SubmissionFeatureSecurityRepository extends BaseRepository {
  /**
   * Copy current rules from each reconciliation baseline to its successor occurrence.
   *
   * Reads the baseline stored on each occurrence by reconciliation, so it must run after
   * classification. Assignment provenance and expiry are preserved. Existing successor assignments
   * and all predecessor assignments are left unchanged, making this operation retry-safe.
   *
   * Also writes the successor upload's assignment bitmaps (`submission_upload_security_assignment`), in the
   * same statement: the rows and the bitmaps are written on one snapshot from one evaluation of the selection,
   * so each bitmap gains exactly the features whose row this statement copied, under the rule and source the
   * copied row carries. Bitmaps are stored run-optimised; a row's dates merge as the earliest effective
   * date, and no end date if any merged row has none, otherwise the latest. A retry copies no row and so
   * rewrites no bitmap row.
   *
   * @param {string} submissionUploadId Pending successor upload identifier.
   * @returns {Promise<void>} Resolves after copying assignments.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async copySubmissionFeatureSecurityToSuccessors(submissionUploadId: string): Promise<void> {
    const sqlStatement = SQL`
      WITH copied AS (
        INSERT INTO submission_feature_security
          (submission_feature_id, security_rule_id, submission_upload_review_id, submission_upload_security_id, record_effective_date, record_end_date)
        SELECT
          incoming.submission_feature_id,
          predecessor_security.security_rule_id,
          predecessor_security.submission_upload_review_id,
          predecessor_security.submission_upload_security_id,
          now(),
          predecessor_security.record_end_date
        FROM submission_feature incoming
        JOIN submission_feature_security predecessor_security
          ON predecessor_security.submission_feature_id = incoming.baseline_submission_feature_id
        WHERE incoming.submission_upload_id = ${submissionUploadId}::uuid
          AND incoming.reconciliation IS NOT NULL
          AND incoming.record_effective_date IS NULL
          AND incoming.record_end_date IS NULL
          AND predecessor_security.record_effective_date <= now()
          AND (predecessor_security.record_end_date IS NULL OR now() < predecessor_security.record_end_date)
        ON CONFLICT (submission_feature_id, security_rule_id) DO NOTHING
        -- Copied rows only: a successor row that already exists is in its bitmap already.
        RETURNING
          submission_feature_id,
          security_rule_id,
          submission_upload_review_id,
          submission_upload_security_id,
          record_effective_date,
          record_end_date
      )
      INSERT INTO submission_upload_security_assignment AS t (
        submission_upload_id,
        security_rule_id,
        submission_upload_review_id,
        submission_upload_security_id,
        assigned_feature_ids,
        record_effective_date,
        record_end_date
      )
      SELECT
        ${submissionUploadId}::uuid,
        copied.security_rule_id,
        copied.submission_upload_review_id,
        copied.submission_upload_security_id,
        rb_runoptimize(rb_build_agg(copied.submission_feature_id)),
        min(copied.record_effective_date),
        CASE
          WHEN bool_or(copied.record_end_date IS NULL) THEN NULL
          ELSE max(copied.record_end_date)
        END
      FROM copied
      GROUP BY copied.security_rule_id, copied.submission_upload_review_id, copied.submission_upload_security_id
    `.append(mergeIntoSecurityAssignmentBitmap('t'));

    await this.connection.sql(sqlStatement);
  }

  /**
   * Gets Submission Feature Security Records for a given set of submission features
   *
   * @param {number[]} submissionFeatureIds
   * @return {*}  {Promise<SubmissionFeatureSecurityRecord[]>}
   * @memberof SubmissionFeatureSecurityRepository
   */
  async getSubmissionFeatureSecurities(submissionFeatureIds: number[]): Promise<SubmissionFeatureSecurityRecord[]> {
    const knex = getKnex();
    const queryBuilder = knex
      .queryBuilder()
      .select('*')
      .from('submission_feature_security')
      .whereIn('submission_feature_id', submissionFeatureIds)
      .where('record_effective_date', '<=', knex.fn.now())
      .where((lifecycle) => lifecycle.whereNull('record_end_date').orWhere('record_end_date', '>', knex.fn.now()));

    const response = await this.connection.knex(queryBuilder, SubmissionFeatureSecurityRecord);

    return response.rows;
  }

  /**
   * List rules with direct assignment coverage for the selected upload features, applied rules first.
   *
   * Coverage is computed over the active features that rule assignment can change, so a rule reads as applied exactly
   * when assigning it would change nothing.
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
      WITH features AS (
        ?
      ), coverage AS (
        SELECT sfs.security_rule_id, count(*) AS assigned_count
        FROM features f JOIN submission_feature_security sfs USING (submission_feature_id)
        WHERE sfs.record_effective_date <= now()
          AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
        GROUP BY sfs.security_rule_id
      ), matches AS (
        SELECT sr.security_rule_id, sr.security_category_id, sr.name, sr.description, sc.name AS category_name,
          (SELECT count(*) FROM features) > 0
            AND COALESCE(coverage.assigned_count, 0) = (SELECT count(*) FROM features) AS applied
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
      [featureIds, '%' + (filters.keyword ?? '') + '%', pagination.limit, (pagination.page - 1) * pagination.limit]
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
      ), coverage AS (
        SELECT ancestors.source_id AS submission_feature_id, sfs.security_rule_id,
          bool_or(sfs.submission_feature_id = ancestors.source_id) AS direct
        FROM ancestors JOIN submission_feature_security sfs ON sfs.submission_feature_id = ancestors.target_id
          AND sfs.record_effective_date <= now() AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
        GROUP BY ancestors.source_id, sfs.security_rule_id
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
    `;
    const response = await this.connection.sql(query, SubmissionFeatureSecurityRulesResult);
    return response.rows[0];
  }

  /**
   * Assign prevalidated rules to current upload features. Current assignments retain their provenance;
   * reactivated assignments receive the review provenance and clear legacy screening-event provenance.
   * The review orchestrator validates rule/category availability before invoking the mutation service.
   *
   * Also writes the review's assignment bitmaps (`submission_upload_security_assignment`), in the same
   * statement: the rows and the bitmaps are written on one snapshot from one evaluation of the selection,
   * so the bitmap gains exactly the features whose row this statement inserted or reactivated. A feature
   * another source already holds is left in that source's bitmap; a reactivated one leaves its old source's
   * bitmap for the review's. Bitmaps are stored run-optimised; a row's dates merge as the earliest effective
   * date, and no end date if any merged row has none, otherwise the latest. A repeat rewrites no bitmap row.
   * A bitmap row left empty stays until {@link deleteEmptySubmissionUploadSecurityAssignments} runs.
   *
   * @param {NormalizedInsertSubmissionFeatureSecurity} input Normalized scope, requested rules, and required review ID.
   * @returns {Promise<void>} Resolves after inserting or reactivating assignments.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async insertSubmissionFeatureSecurity(input: NormalizedInsertSubmissionFeatureSecurity): Promise<void> {
    const knex = getKnex();
    const featureIds = this.buildSubmissionFeatureSecurityCandidateQuery(
      input.submissionId,
      input.submissionUploadId,
      input.featureScope
    );
    const query = knex.raw(
      `
      WITH inserted AS (
        INSERT INTO submission_feature_security
          (submission_feature_id, security_rule_id, submission_upload_review_id, record_effective_date)
        SELECT DISTINCT features.submission_feature_id, rules.security_rule_id, ?::uuid, now()
        FROM (?) AS features
        CROSS JOIN unnest(?::integer[]) AS rules(security_rule_id)
        ON CONFLICT (submission_feature_id, security_rule_id)
        DO UPDATE SET record_effective_date = now(), record_end_date = NULL,
          submission_upload_review_id = EXCLUDED.submission_upload_review_id,
          submission_upload_security_id = NULL
        WHERE submission_feature_security.record_effective_date > now()
          OR submission_feature_security.record_end_date <= now()
        -- Inserted and reactivated rows only: the rows that now name this review.
        RETURNING submission_feature_id, security_rule_id, record_effective_date, record_end_date
      ), own AS (
        SELECT
          inserted.security_rule_id,
          rb_build_agg(inserted.submission_feature_id) AS feature_ids,
          min(inserted.record_effective_date) AS record_effective_date,
          CASE
            WHEN bool_or(inserted.record_end_date IS NULL) THEN NULL
            ELSE max(inserted.record_end_date)
          END AS record_end_date
        FROM inserted
        GROUP BY inserted.security_rule_id
      ), moved AS (
        -- A reactivated feature leaves every other source's bitmap for the rule.
        -- Assumes no remove of the same feature and rule runs concurrently: that remove reads bitmaps from a
        -- snapshot taken before this move and can leave the id in this source's bitmap with no row (it secures
        -- more, never less). Only an ended or future-dated row is reactivated, and no writer creates one today.
        UPDATE submission_upload_security_assignment other
        SET assigned_feature_ids = rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))
        FROM own
        WHERE other.submission_upload_id = ?::uuid
          AND other.security_rule_id = own.security_rule_id
          AND other.submission_upload_review_id IS DISTINCT FROM ?::uuid
          AND rb_intersect(other.assigned_feature_ids, own.feature_ids)
      )
      INSERT INTO submission_upload_security_assignment AS t (
        submission_upload_id,
        security_rule_id,
        submission_upload_review_id,
        submission_upload_security_id,
        assigned_feature_ids,
        record_effective_date,
        record_end_date
      )
      SELECT
        ?::uuid,
        own.security_rule_id,
        ?::uuid,
        NULL,
        rb_runoptimize(own.feature_ids),
        own.record_effective_date,
        own.record_end_date
      FROM own
      ${mergeIntoSecurityAssignmentBitmap('t')}
    `,
      [
        input.submissionUploadReviewId,
        featureIds,
        input.securityRuleIds,
        input.submissionUploadId,
        input.submissionUploadReviewId,
        input.submissionUploadId,
        input.submissionUploadReviewId
      ]
    );

    await this.connection.knex(query);
  }

  /**
   * Assign each screened rule to the current upload features its expression matches, with the screening event as
   * provenance. Matching is the upload-review search, so it follows upload-local parent and feature-reference
   * relationships, needs neither approval nor published closure, and applies no access filtering. Current
   * assignments retain their provenance; reactivated assignments receive the screening provenance and clear review
   * provenance. All rules are evaluated and written in one statement, so the matched count is distinct across rules.
   *
   * Also writes the screening event's assignment bitmaps (`submission_upload_security_assignment`), in the same
   * statement: the rows and the bitmaps are written on one snapshot from one evaluation of the selection,
   * so the bitmap gains exactly the features whose row this statement inserted or reactivated. A feature
   * another source already holds is left in that source's bitmap; a reactivated one leaves its old source's
   * bitmap for the event's. Bitmaps are stored run-optimised; a row's dates merge as the earliest effective
   * date, and no end date if any merged row has none, otherwise the latest. A repeat rewrites no bitmap row.
   * A bitmap row left empty stays until {@link deleteEmptySubmissionUploadSecurityAssignments} runs.
   *
   * @param {NormalizedInsertScreenedSubmissionFeatureSecurity} input Upload boundary, rule expressions, and screening event.
   * @returns {Promise<SubmissionFeatureSecurityScreeningResult>} Distinct matched features and inserted or reactivated assignments.
   * @memberof SubmissionFeatureSecurityRepository
   */
  async insertScreenedSubmissionFeatureSecurity(
    input: NormalizedInsertScreenedSubmissionFeatureSecurity
  ): Promise<SubmissionFeatureSecurityScreeningResult> {
    if (!input.rules.length) {
      return { matched_feature_count: 0, inserted_count: 0 };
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
      WITH matches AS (?), inserted AS (
        INSERT INTO submission_feature_security
          (submission_feature_id, security_rule_id, submission_upload_security_id, record_effective_date)
        SELECT matches.submission_feature_id, matches.security_rule_id, ?, now()
        FROM matches
        ON CONFLICT (submission_feature_id, security_rule_id)
        DO UPDATE SET record_effective_date = now(), record_end_date = NULL,
          submission_upload_security_id = EXCLUDED.submission_upload_security_id,
          submission_upload_review_id = NULL
        WHERE submission_feature_security.record_effective_date > now()
          OR submission_feature_security.record_end_date <= now()
        -- Inserted and reactivated rows only: the rows that now name this screening event.
        RETURNING submission_feature_id, security_rule_id, record_effective_date, record_end_date
      ), own AS (
        SELECT
          inserted.security_rule_id,
          rb_build_agg(inserted.submission_feature_id) AS feature_ids,
          min(inserted.record_effective_date) AS record_effective_date,
          CASE
            WHEN bool_or(inserted.record_end_date IS NULL) THEN NULL
            ELSE max(inserted.record_end_date)
          END AS record_end_date
        FROM inserted
        GROUP BY inserted.security_rule_id
      ), moved AS (
        -- A reactivated feature leaves every other source's bitmap for the rule.
        -- Assumes no remove of the same feature and rule runs concurrently: that remove reads bitmaps from a
        -- snapshot taken before this move and can leave the id in this source's bitmap with no row (it secures
        -- more, never less). Only an ended or future-dated row is reactivated, and no writer creates one today.
        UPDATE submission_upload_security_assignment other
        SET assigned_feature_ids = rb_runoptimize(rb_andnot(other.assigned_feature_ids, own.feature_ids))
        FROM own
        WHERE other.submission_upload_id = ?::uuid
          AND other.security_rule_id = own.security_rule_id
          AND other.submission_upload_security_id IS DISTINCT FROM ?::integer
          AND rb_intersect(other.assigned_feature_ids, own.feature_ids)
      ), upserted AS (
        INSERT INTO submission_upload_security_assignment AS t (
          submission_upload_id,
          security_rule_id,
          submission_upload_review_id,
          submission_upload_security_id,
          assigned_feature_ids,
          record_effective_date,
          record_end_date
        )
        SELECT
          ?::uuid,
          own.security_rule_id,
          NULL,
          ?::integer,
          rb_runoptimize(own.feature_ids),
          own.record_effective_date,
          own.record_end_date
        FROM own
        ${mergeIntoSecurityAssignmentBitmap('t')}
      )
      SELECT (SELECT count(DISTINCT submission_feature_id) FROM matches)::integer AS matched_feature_count,
        (SELECT count(*) FROM inserted)::integer AS inserted_count
    `,
      [
        matches,
        input.submissionUploadSecurityId,
        input.submissionUploadId,
        input.submissionUploadSecurityId,
        input.submissionUploadId,
        input.submissionUploadSecurityId
      ]
    );

    const response = await this.connection.knex(query, SubmissionFeatureSecurityScreeningResult);
    return response.rows[0];
  }

  /**
   * Remove requested rules from current upload features, including assignments to ended rules/categories.
   * Empty rule IDs remove nothing.
   *
   * Also takes the deleted features out of the upload's assignment bitmaps
   * (`submission_upload_security_assignment`) for each rule, whatever the bitmap's source, in the same
   * statement: the rows and the bitmaps are written on one snapshot from one evaluation of the selection,
   * so the bitmaps lose exactly the features whose row this statement deleted. A bitmap row left empty
   * stays until {@link deleteEmptySubmissionUploadSecurityAssignments} runs.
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
      WITH deleted AS (
        DELETE FROM submission_feature_security
        WHERE submission_feature_id IN (?)
          AND security_rule_id = ANY(?::integer[])
        RETURNING submission_feature_id, security_rule_id
      ), gone AS (
        SELECT deleted.security_rule_id, rb_build_agg(deleted.submission_feature_id) AS feature_ids
        FROM deleted
        GROUP BY deleted.security_rule_id
      )
      UPDATE submission_upload_security_assignment t
      SET assigned_feature_ids = rb_runoptimize(rb_andnot(t.assigned_feature_ids, gone.feature_ids))
      FROM gone
      WHERE t.submission_upload_id = ?::uuid
        AND t.security_rule_id = gone.security_rule_id
        -- Skip bitmaps that hold none of the deleted ids.
        AND rb_intersect(t.assigned_feature_ids, gone.feature_ids)
    `,
      [featureIds, input.securityRuleIds, input.submissionUploadId]
    );

    await this.connection.knex(query);
  }

  /**
   * Clear all direct assignments from current upload features without changing ancestor assignments outside scope.
   *
   * Also takes the deleted features out of the upload's assignment bitmaps
   * (`submission_upload_security_assignment`) for every rule, whatever the bitmap's source, in the same
   * statement: the rows and the bitmaps are written on one snapshot from one evaluation of the selection,
   * so the bitmaps lose exactly the features whose row this statement deleted. A bitmap row left empty
   * stays until {@link deleteEmptySubmissionUploadSecurityAssignments} runs.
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
      WITH deleted AS (
        DELETE FROM submission_feature_security
        WHERE submission_feature_id IN (?)
        RETURNING submission_feature_id, security_rule_id
      ), gone AS (
        SELECT deleted.security_rule_id, rb_build_agg(deleted.submission_feature_id) AS feature_ids
        FROM deleted
        GROUP BY deleted.security_rule_id
      )
      UPDATE submission_upload_security_assignment t
      SET assigned_feature_ids = rb_runoptimize(rb_andnot(t.assigned_feature_ids, gone.feature_ids))
      FROM gone
      WHERE t.submission_upload_id = ?::uuid
        AND t.security_rule_id = gone.security_rule_id
        -- Skip bitmaps that hold none of the deleted ids.
        AND rb_intersect(t.assigned_feature_ids, gone.feature_ids)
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
   * recompute. Two writers changing the same rule of one upload at once can then each wait for a row the other
   * holds: the database ends the deadlock by failing one of them, which a request reports as a conflict (409) the
   * caller can retry and a job retries. The closure job holds the coverage lock exclusively, so no writer is
   * beside it and it waits for none.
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
   * Limit how long the rest of this transaction waits for any lock, to `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   *
   * Run by a request before it takes the coverage lock ({@link lockSecurityCoverage}), which the closure
   * job could keep for longer than the gateway waits. With the limit, the lock statement fails with `55P03`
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
