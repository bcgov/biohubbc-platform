import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { getKnex } from '../../database/db';
import { CountResult } from '../../models/count';
import {
  ReconciliationCountRow,
  ReconciliationCounts,
  ReconciliationFeatureData,
  ReconciliationFeatureDataFilters,
  ReconciliationFeatureScope
} from '../../models/reconciliation';
import { SubmissionUpload } from '../../models/submission-upload';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { BaseRepository } from '../base-repository';
import { isSubmissionFeatureCurrent, resolveSubmissionFeatureParentId } from '../sql-fragments';

/** Reconciles upload-owned submission_feature rows with current published state. */
export class SubmissionFeatureReconciliationRepository extends BaseRepository {
  /**
   * Find the direct predecessor recorded when this upload was created.
   *
   * The predecessor remains eligible when failed or deleted because upload lineage is append-only.
   * It is locked before the caller takes the submission feature-state lock, matching approval lock order.
   *
   * The lock must not be `FOR UPDATE`, which conflicts with the `FOR KEY SHARE` lock a foreign key check takes.
   * Three transactions could then deadlock: reconciliation holds this row and waits for the feature-state lock;
   * the closure job holds that lock and waits for the security coverage lock; adding a rule to the predecessor's
   * features holds the coverage lock (shared) and waits for this row, for its new assignment row's foreign key.
   *
   * @param {string} submissionUploadId Incoming submission upload identifier.
   * @param {number} submissionId Submission identifier.
   * @returns {Promise<string | null>} Locked direct predecessor upload identifier, if one exists.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async findPredecessorSubmissionUploadId(submissionUploadId: string, submissionId: number): Promise<string | null> {
    const sql = SQL`
      SELECT candidate.submission_upload_id
      FROM submission_upload candidate
      WHERE candidate.submission_id = ${submissionId}
        AND candidate.successor_submission_upload_id = ${submissionUploadId}::uuid
      LIMIT 1
      FOR NO KEY UPDATE OF candidate;
    `;

    const response = await this.connection.sql(sql, SubmissionUpload.pick({ submission_upload_id: true }));
    return response.rows[0]?.submission_upload_id ?? null;
  }

  /**
   * Replace missing and duplicate source-identity errors for an upload.
   *
   * Detection remains database-side so potentially large source-identifier collections are never
   * materialized in the application. The returned count represents invalid feature occurrences,
   * which can exceed the number of inserted error rows when a duplicate group contains many rows.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<number>} Number of features with an invalid source identifier.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async replaceSourceIdentityErrors(submissionUploadId: string): Promise<number> {
    const sql = SQL`
      WITH deleted AS (
        DELETE FROM submission_feature_error
        WHERE submission_upload_id = ${submissionUploadId}::uuid
          AND error_code IN ('MISSING_FEATURE_SOURCE_ID', 'DUPLICATE_FEATURE_SOURCE_ID')
      ),
      missing AS (
        SELECT COUNT(*)::integer AS count
        FROM submission_feature
        WHERE submission_upload_id = ${submissionUploadId}::uuid
          AND record_effective_date IS NULL
          AND record_end_date IS NULL
          AND NULLIF(btrim(source_id), '') IS NULL
      ),
      duplicates AS (
        SELECT
          source_id,
          COUNT(*)::integer AS count
        FROM submission_feature
        WHERE submission_upload_id = ${submissionUploadId}::uuid
          AND record_effective_date IS NULL
          AND record_end_date IS NULL
          AND NULLIF(btrim(source_id), '') IS NOT NULL
        GROUP BY source_id
        HAVING COUNT(*) > 1
      ),
      invalid AS (
        SELECT
          NULL::text AS source_id,
          'MISSING_FEATURE_SOURCE_ID'::text AS error_code,
          count
        FROM missing
        WHERE count > 0

        UNION ALL

        SELECT
          source_id,
          'DUPLICATE_FEATURE_SOURCE_ID'::text AS error_code,
          count
        FROM duplicates
      ),
      inserted AS (
        INSERT INTO submission_feature_error (
          submission_upload_id,
          property_name,
          blueprint_feature_type_property_id,
          error_code,
          error_message,
          count,
          details
        )
        SELECT
          ${submissionUploadId}::uuid,
          NULL,
          NULL,
          error_code,
          CASE error_code
            WHEN 'MISSING_FEATURE_SOURCE_ID' THEN 'A feature source_id is required'
            ELSE 'Multiple features in this upload share the same source_id'
          END,
          count,
          jsonb_build_object('source_id', source_id)
        FROM invalid
        RETURNING count
      )
      SELECT COALESCE(SUM(count), 0)::integer AS count
      FROM inserted;
    `;

    const response = await this.connection.sql(sql, CountResult);
    return response.rows[0]?.count ?? 0;
  }

  /**
   * Refresh planner statistics for submission_feature.
   *
   * Reconciliation runs right after ingestion bulk-inserts the upload's rows, before autoanalyze has
   * seen them. Without fresh statistics the upload-scoped predicates are estimated at a handful of
   * rows and the classification joins are planned as nested loops.
   *
   * @returns {Promise<void>} Resolves after statistics are refreshed.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async analyzeSubmissionFeatures(): Promise<void> {
    const sql = SQL`ANALYZE submission_feature;`;
    await this.connection.sql(sql);
  }

  /**
   * Classify every pending feature against the preceding reviewable upload or published state.
   *
   * Baselines are matched by submission and source identifier. Pending and historical features are
   * excluded from baseline selection. The matched baseline is stored so later steps of the same
   * reconciliation can join on it, and each feature's parent is resolved in the same row update so the
   * upload's rows are rewritten once.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @param {number} submissionId Submission identifier used to scope published baselines.
   * @param {string | null} predecessorSubmissionUploadId Pending upload used as the preferred baseline.
   * @returns {Promise<void>} Resolves after reconciliation classifications are stored.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async reconcileSubmissionFeatures(
    submissionUploadId: string,
    submissionId: number,
    predecessorSubmissionUploadId: string | null
  ): Promise<void> {
    const sql = SQL`
      WITH classified AS (
        SELECT
          incoming.submission_feature_id,
          CASE
            WHEN baseline.submission_feature_id IS NULL THEN 'new'
            WHEN baseline.content_hash = incoming.content_hash THEN 'unmodified'
            ELSE 'modified'
          END::submission_feature_reconciliation_type AS reconciliation,
          baseline.submission_feature_id AS baseline_submission_feature_id,
          `;
    sql.append(resolveSubmissionFeatureParentId('incoming'));
    sql.append(SQL` AS parent_submission_feature_id
        FROM submission_feature incoming
        LEFT JOIN LATERAL (
          SELECT candidate.submission_feature_id, candidate.content_hash
          FROM submission_feature candidate
          WHERE candidate.submission_id = ${submissionId}
            AND candidate.source_id = incoming.source_id
            AND (
              candidate.submission_upload_id = ${predecessorSubmissionUploadId}::uuid
              OR (
                candidate.record_effective_date <= now()
                AND (candidate.record_end_date IS NULL OR now() < candidate.record_end_date)
                AND candidate.successor_submission_feature_id IS NULL
              )
            )
          ORDER BY
            (candidate.submission_upload_id = ${predecessorSubmissionUploadId}::uuid) DESC,
            candidate.submission_feature_id DESC
          LIMIT 1
        ) baseline ON true
        WHERE incoming.submission_upload_id = ${submissionUploadId}::uuid
          AND incoming.record_effective_date IS NULL
          AND incoming.record_end_date IS NULL
      )
      UPDATE submission_feature incoming
      SET
        reconciliation = classified.reconciliation,
        baseline_submission_feature_id = classified.baseline_submission_feature_id,
        parent_submission_feature_id = classified.parent_submission_feature_id
      FROM classified
      WHERE incoming.submission_feature_id = classified.submission_feature_id;
    `);

    await this.connection.sql(sql);
  }

  /**
   * Count the reconciliation classifications already stored for an upload.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<ReconciliationCounts>} Stored new, modified, and unmodified counts.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async getSubmissionFeatureReconciliationCounts(submissionUploadId: string): Promise<ReconciliationCounts> {
    const sql = SQL`
      SELECT reconciliation, COUNT(*)::integer AS count
      FROM submission_feature
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND record_effective_date IS NULL
        AND record_end_date IS NULL
        AND reconciliation IS NOT NULL
      GROUP BY reconciliation;
    `;
    const response = await this.connection.sql(sql, ReconciliationCountRow);
    const counts: ReconciliationCounts = { new: 0, modified: 0, unmodified: 0 };
    for (const row of response.rows) {
      counts[row.reconciliation] = row.count;
    }
    return counts;
  }

  /**
   * Count persisted reconciliation outcomes for an upload across the complete feature lifecycle.
   *
   * Unlike activation counts, this deliberately includes published and ended rows. A feature's
   * reconciliation classification is immutable, so this result remains stable after publication.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<ReconciliationCounts>} Stored new, modified, and unmodified counts.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async getSubmissionFeatureReconciliationOverviewCounts(submissionUploadId: string): Promise<ReconciliationCounts> {
    const sql = SQL`
      SELECT reconciliation, COUNT(*)::integer AS count
      FROM submission_feature
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND reconciliation IS NOT NULL
      GROUP BY reconciliation;
    `;
    const response = await this.connection.sql(sql, ReconciliationCountRow);
    const counts: ReconciliationCounts = { new: 0, modified: 0, unmodified: 0 };
    for (const row of response.rows) {
      counts[row.reconciliation] = row.count;
    }
    return counts;
  }

  /**
   * Build the query for an upload's features with one reconciliation outcome, across the complete feature lifecycle.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {ReconciliationFeatureScope} scope Submission, upload, and outcome boundary.
   * @param {ReconciliationFeatureDataFilters} filters Feature type of the features returned.
   * @returns {Knex.QueryBuilder} Query over `submission_feature`, with nothing selected.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  private _getReconciliationFeaturesBaseQuery(
    knex: Knex,
    scope: ReconciliationFeatureScope,
    filters: ReconciliationFeatureDataFilters
  ) {
    const baseQuery = knex('submission_feature')
      .where('submission_id', scope.submissionId)
      .where('submission_upload_id', scope.submissionUploadId)
      .where('reconciliation', scope.reconciliation);

    if (filters.featureTypeName !== undefined) {
      baseQuery.whereIn(
        'feature_type_id',
        knex('feature_type').select('feature_type_id').where('name', filters.featureTypeName)
      );
    }

    return baseQuery;
  }

  /**
   * List one page of an upload's features with one reconciliation outcome and their raw submitted data, across the
   * complete feature lifecycle.
   *
   * @param {ReconciliationFeatureScope} scope Submission, upload, and outcome boundary.
   * @param {ReconciliationFeatureDataFilters} filters Feature type of the features returned.
   * @param {ApiPaginationOptions} pagination Page size, offset and sort order.
   * @returns {Promise<ReconciliationFeatureData[]>} One page of feature identifiers and raw jsonb data.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async getReconciliationFeatureData(
    scope: ReconciliationFeatureScope,
    filters: ReconciliationFeatureDataFilters,
    pagination: ApiPaginationOptions
  ): Promise<ReconciliationFeatureData[]> {
    const knex = getKnex();
    const query = this._getReconciliationFeaturesBaseQuery(knex, scope, filters)
      .select('submission_feature_id', 'data')
      .orderBy('submission_feature_id', pagination.order ?? 'asc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);

    const response = await this.connection.knex(query, ReconciliationFeatureData);
    return response.rows;
  }

  /**
   * Count an upload's features with one reconciliation outcome, across the complete feature lifecycle.
   *
   * @param {ReconciliationFeatureScope} scope Submission, upload, and outcome boundary.
   * @param {ReconciliationFeatureDataFilters} filters Feature type of the features counted.
   * @returns {Promise<number>} Number of matching features.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async getReconciliationFeatureDataCount(
    scope: ReconciliationFeatureScope,
    filters: ReconciliationFeatureDataFilters
  ): Promise<number> {
    const knex = getKnex();
    const query = this._getReconciliationFeaturesBaseQuery(knex, scope, filters).select(
      knex.raw('count(*)::integer as count')
    );

    const response = await this.connection.knex(query, CountResult);
    return response.rows[0].count;
  }

  /**
   * End pending feature occurrences owned by a superseded upload.
   *
   * @param {string} submissionUploadId Superseded submission upload identifier.
   * @returns {Promise<void>} Resolves after its pending feature occurrences are ended.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async endPendingSubmissionFeatures(submissionUploadId: string): Promise<void> {
    const sql = SQL`
      UPDATE submission_feature
      SET record_end_date = now()
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND record_effective_date IS NULL
        AND record_end_date IS NULL;
    `;
    await this.connection.sql(sql);
  }

  /**
   * Link current predecessors to their direct successors and end the predecessors.
   * A current predecessor is published, not ended, and has no successor feature.
   *
   * The caller must hold the submission feature-state lock and execute this method in the approval
   * transaction. Any currently published occurrence with the same source identifier is replaced.
   *
   * Approval copies security rules to each incoming feature from the features this ends, before it ends them
   * (`SubmissionFeatureSecurityRepository.copySubmissionFeatureSecurityToSuccessors`, `published`). That copy pairs
   * the features by the same predicate ({@link isSubmissionFeatureCurrent}); a feature ended here that the copy does
   * not pair is replaced without its rules.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @param {number} submissionId Submission identifier used to scope the lifecycle transition.
   * @returns {Promise<number>} Number of predecessor rows linked and ended.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async linkReconciledSubmissionFeaturePredecessors(submissionUploadId: string, submissionId: number): Promise<number> {
    const linkSql = SQL`
      UPDATE submission_feature predecessor
      SET
        successor_submission_feature_id = incoming.submission_feature_id,
        record_end_date = now()
      FROM submission_feature incoming
      WHERE incoming.submission_upload_id = ${submissionUploadId}::uuid
        AND incoming.submission_id = ${submissionId}
        AND incoming.reconciliation IS NOT NULL
        AND incoming.record_effective_date IS NULL
        AND incoming.record_end_date IS NULL
        AND predecessor.submission_id = incoming.submission_id
        AND predecessor.source_id = incoming.source_id
        AND `.append(isSubmissionFeatureCurrent('predecessor')).append(`;
    `);
    const response = await this.connection.sql(linkSql);
    return response.rowCount ?? 0;
  }

  /**
   * Activate every reconciled incoming feature after predecessors have been linked.
   *
   * The caller must hold the submission feature-state lock and execute this method after predecessor
   * linking in the approval transaction.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @param {number} submissionId Submission identifier used to scope feature publication.
   * @returns {Promise<number>} Number of reconciled features published.
   * @memberof SubmissionFeatureReconciliationRepository
   */
  async activateReconciledSubmissionFeatures(submissionUploadId: string, submissionId: number): Promise<number> {
    const activateSql = SQL`
      UPDATE submission_feature
      SET record_effective_date = now()
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND submission_id = ${submissionId}
        AND reconciliation IS NOT NULL
        AND record_effective_date IS NULL
        AND record_end_date IS NULL;
    `;
    const response = await this.connection.sql(activateSql);
    return response.rowCount ?? 0;
  }
}
