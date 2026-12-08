import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import { getKnex } from '../../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../../errors/api-error';
import { DownloadArtifactInfo } from '../../models/download';
import { DownloadStatusEnum } from '../../models/download-status';
import {
  DataRequestReleaseCheck,
  DownloadVersionDecision,
  DownloadVersionDecisionResult,
  DownloadVersionDecisionTransition,
  DownloadVersionFeature,
  DownloadVersionFeatureTypeSet,
  DownloadVersionRecord,
  DownloadVersionReviewRecord,
  DownloadVersionStatusRecord,
  TicketDownloadVersion
} from '../../models/download-version';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { BaseRepository } from '../base-repository';

/**
 * A repository class for accessing download version data.
 *
 * A download_version is the temporal axis of a download: re-running the same
 * invariant policy at a later point creates a new version that re-snapshots the
 * download to pick up newly uploaded features. The policy itself is never
 * recorded per version — only the materialized artifacts are.
 *
 * @export
 * @class DownloadVersionRepository
 * @extends {BaseRepository}
 */
export class DownloadVersionRepository extends BaseRepository {
  /**
   * Create a new download version row.
   *
   * Returns the thin record (with the generated `download_version_id`) so the caller can enqueue
   * the version's materialization job without a follow-up SELECT.
   *
   * The decision has no column default, so every caller states it: a self-serve version is created
   * `approved` with no ticket.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {(string | null)} ticketId - The ticket the version is reviewed on, or null.
   * @param {DownloadVersionDecision} decision - The version's review decision.
   * @return {Promise<DownloadVersionRecord>}
   * @memberof DownloadVersionRepository
   */
  async createDownloadVersion(
    downloadId: string,
    ticketId: string | null,
    decision: DownloadVersionDecision
  ): Promise<DownloadVersionRecord> {
    const sql = SQL`
      INSERT INTO download_version (download_id, ticket_id, decision)
      VALUES (${downloadId}, ${ticketId}, ${decision})
      RETURNING
        download_version_id,
        download_id;
    `;

    const response = await this.connection.sql(sql, DownloadVersionRecord);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert download version record', [
        'DownloadVersionRepository->createDownloadVersion',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Update a download version's materialization lifecycle (status + timing + error).
   *
   * The materialization status lives on the version, not the download — a download
   * can hold many versions, one materializing while an earlier one stays ready.
   * COALESCE preserves an already-set field when a later transition passes only the
   * fields it owns (e.g. the READY transition sets completed_at + materialized_at
   * without clearing the started_at written at PROCESSING; an error_message set on
   * FAILED — or a feature_count set on READY — is never cleared by a subsequent
   * update).
   *
   * @param {string} downloadVersionId - The download version ID.
   * @param {DownloadStatusEnum} status - The new lifecycle status.
   * @param {{ started_at?: string; completed_at?: string; materialized_at?: string; error_message?: string; feature_count?: number }} [metadata]
   *   Optional timestamps / error / materialized feature count to set alongside the status.
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} when no version matches the given ID (rowCount !== 1).
   * @memberof DownloadVersionRepository
   */
  async updateDownloadVersionStatus(
    downloadVersionId: string,
    status: DownloadStatusEnum,
    metadata?: {
      started_at?: string;
      completed_at?: string;
      materialized_at?: string;
      error_message?: string;
      feature_count?: number;
    }
  ): Promise<void> {
    const sql = SQL`
      UPDATE download_version
      SET
        status = ${status},
        started_at = COALESCE(${metadata?.started_at ?? null}::timestamptz, started_at),
        completed_at = COALESCE(${metadata?.completed_at ?? null}::timestamptz, completed_at),
        materialized_at = COALESCE(${metadata?.materialized_at ?? null}::timestamptz, materialized_at),
        error_message = COALESCE(${metadata?.error_message ?? null}, error_message),
        feature_count = COALESCE(${metadata?.feature_count ?? null}, feature_count)
      WHERE download_version_id = ${downloadVersionId};
    `;

    const response = await this.connection.sql(sql);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update download version status', [
        'DownloadVersionRepository->updateDownloadVersionStatus',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Store a download version's feature set, once.
   *
   * `featureIdsSql` is a subquery that returns `submission_feature_id` rows, in knex's placeholder
   * form (`?`, as `toSQL().sql` gives it), with its `bindings` in order. The set is aggregated and
   * run-optimised inside the database in one statement; no feature id is returned to the caller. A
   * `null` subquery stores the empty set.
   *
   * The set is written only while `feature_ids` is NULL: the first writer wins, and a retry or a
   * concurrent worker waits on the row lock and then updates nothing. A row count of 0 is therefore
   * not an error — the set was already stored.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @param {(string | null)} featureIdsSql - Feature-id subquery with `?` placeholders, or null for the empty set.
   * @param {readonly Knex.Value[]} bindings - Bindings of `featureIdsSql`, in placeholder order.
   * @return {Promise<void>}
   * @memberof DownloadVersionRepository
   */
  async updateDownloadVersionFeatureIds(
    downloadVersionId: string,
    featureIdsSql: string | null,
    bindings: readonly Knex.Value[]
  ): Promise<void> {
    const featureIds =
      featureIdsSql === null
        ? `rb_build('{}'::integer[])`
        : `COALESCE((
             SELECT rb_build_agg(ids.submission_feature_id) FROM (${featureIdsSql}) ids
           ), rb_build('{}'::integer[]))`;

    // The version id is the last binding, after the subquery's own.
    const query = getKnex().raw(
      `UPDATE download_version
       SET feature_ids = rb_runoptimize(${featureIds})
       WHERE download_version_id = ?
         AND record_end_date IS NULL
         AND feature_ids IS NULL`,
      [...bindings, downloadVersionId]
    );

    await this.connection.knex(query);
  }

  /**
   * Find the size of a download version's stored feature set.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<number | null>} The number of features in the set, or null when the version
   *   has no stored set (or does not exist).
   * @memberof DownloadVersionRepository
   */
  async findDownloadVersionFeatureSetSize(downloadVersionId: string): Promise<number | null> {
    const sql = SQL`
      SELECT
        rb_cardinality(feature_ids)::integer AS feature_set_size
      FROM download_version
      WHERE download_version_id = ${downloadVersionId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, z.object({ feature_set_size: z.number().int().nullable() }));

    return response.rows[0]?.feature_set_size ?? null;
  }

  /**
   * Whether a download version has a stored feature set. Tests the column for NULL, so the set
   * itself is never read or decoded.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<boolean>} True when the version has a stored set; false when it has none (or
   *   does not exist).
   * @memberof DownloadVersionRepository
   */
  async hasDownloadVersionFeatureSet(downloadVersionId: string): Promise<boolean> {
    const sql = SQL`
      SELECT
        feature_ids IS NOT NULL AS has_feature_set
      FROM download_version
      WHERE download_version_id = ${downloadVersionId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, z.object({ has_feature_set: z.boolean() }));

    return response.rows[0]?.has_feature_set ?? false;
  }

  /**
   * Split a download version's stored feature set by feature type.
   *
   * The set is read once, iterated with the set-returning `rb_iterate` (never built as one
   * `integer[]` value) and joined to `submission_feature` by primary key; the ids of each feature
   * type are aggregated back into a bitmap of their own. This is the one pass over the set that
   * tells the build which feature each file holds: every Parquet file is then written from its
   * own row, so the build's read cost follows the size of the set, not the size of the set times
   * the number of feature types. The same pass counts each type's features, which the build stores
   * on that type's artifact link. A version with no stored set, or an empty one, has no rows.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<DownloadVersionFeatureTypeSet[]>} One row per feature type present in the
   *   set, ordered by name, each with the serialized bitmap of that type's feature ids and their
   *   count.
   * @memberof DownloadVersionRepository
   */
  async listDownloadVersionFeatureIdsByType(downloadVersionId: string): Promise<DownloadVersionFeatureTypeSet[]> {
    const sql = SQL`
      SELECT
        ft.name,
        rb_runoptimize(rb_build_agg(version_feature.submission_feature_id))::bytea AS feature_ids,
        count(*)::integer AS feature_count
      FROM rb_iterate((
        SELECT dv.feature_ids
        FROM download_version dv
        WHERE dv.download_version_id = ${downloadVersionId}
          AND dv.record_end_date IS NULL
      )) AS version_feature(submission_feature_id)
      INNER JOIN submission_feature sf ON sf.submission_feature_id = version_feature.submission_feature_id
      INNER JOIN feature_type ft ON sf.feature_type_id = ft.feature_type_id
      GROUP BY ft.name
      ORDER BY ft.name;
    `;

    const response = await this.connection.sql(sql, DownloadVersionFeatureTypeSet);

    return response.rows;
  }

  /**
   * List one page of the features in a download version's stored feature set.
   *
   * The bitmap is read once per query and the page is cut from it with `rb_select`, so only the
   * page's ids are expanded and the join to `submission_feature` (by primary key) is one page.
   *
   * The list reads by id with no current, closure, published or security predicate, so a page is
   * never cut short and a feature stays listed after it is superseded or secured. A version with
   * no stored set returns no rows.
   *
   * The order is always ascending `submission_feature_id` (the bitmap's own order); `sort` and
   * `order` in `pagination` are ignored.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @param {ApiPaginationOptions} pagination - The page and page size.
   * @return {Promise<DownloadVersionFeature[]>}
   * @memberof DownloadVersionRepository
   */
  async listDownloadVersionFeatures(
    downloadVersionId: string,
    pagination: ApiPaginationOptions
  ): Promise<DownloadVersionFeature[]> {
    const sql = SQL`
      SELECT
        sf.submission_feature_id,
        sf.uuid,
        sf.submission_id,
        ft.name AS feature_type_name
      FROM unnest(rb_to_array(rb_select(
        (
          SELECT dv.feature_ids
          FROM download_version dv
          WHERE dv.download_version_id = ${downloadVersionId}
            AND dv.record_end_date IS NULL
        ),
        ${pagination.limit}::bigint,
        ${(pagination.page - 1) * pagination.limit}::bigint
      ))) AS page_feature(submission_feature_id)
      INNER JOIN submission_feature sf ON sf.submission_feature_id = page_feature.submission_feature_id
      INNER JOIN feature_type ft ON sf.feature_type_id = ft.feature_type_id
      ORDER BY sf.submission_feature_id;
    `;

    const response = await this.connection.sql(sql, DownloadVersionFeature);

    return response.rows;
  }

  /**
   * Link a raw artifact to a download version.
   *
   * Idempotent — the Parquet pipeline writes one link per feature-type Parquet
   * file, and re-running the pipeline for the same version must not duplicate
   * active rows. The `ON CONFLICT … WHERE record_end_date IS NULL DO NOTHING`
   * clause matches the table's partial unique index so a re-insert on a still-
   * active link is a silent no-op (rowCount 0 is a valid outcome, no throw), and
   * the link keeps the feature count of the first insert.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @param {string} artifactId - The artifact ID.
   * @param {(string | null)} featureTypeName - The feature type this artifact belongs to, or null.
   * @param {(number | null)} featureCount - The number of features in the artifact's file (the
   *   features of that type in the version's stored set), or null when the caller has no count.
   * @return {Promise<void>}
   * @memberof DownloadVersionRepository
   */
  async createDownloadVersionArtifact(
    downloadVersionId: string,
    artifactId: string,
    featureTypeName: string | null,
    featureCount: number | null
  ): Promise<void> {
    const sql = SQL`
      INSERT INTO download_version_artifact (download_version_id, artifact_id, feature_type_name, feature_count)
      VALUES (${downloadVersionId}, ${artifactId}, ${featureTypeName}, ${featureCount})
      ON CONFLICT (download_version_id, artifact_id) WHERE record_end_date IS NULL DO NOTHING;
    `;

    await this.connection.sql(sql);
  }

  /**
   * List the active raw artifacts for a download version, joined to `artifact`
   * for the S3 `object_key`.
   *
   * Used by the export pipeline to discover which Parquet files the version
   * produced without re-running the original search. Bounded by feature-type
   * count for the version (tens at worst), so no pagination needed.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<DownloadArtifactInfo[]>}
   * @memberof DownloadVersionRepository
   */
  async listDownloadVersionArtifacts(downloadVersionId: string): Promise<DownloadArtifactInfo[]> {
    const sql = SQL`
      SELECT
        a.artifact_id,
        a.object_key
      FROM download_version_artifact dva
      INNER JOIN artifact a ON a.artifact_id = dva.artifact_id
      WHERE dva.download_version_id = ${downloadVersionId}
        AND dva.record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, DownloadArtifactInfo);
    return response.rows;
  }

  /**
   * Find a download version by ID.
   *
   * Returns the complete lifecycle record so all repository consumers share one canonical version
   * representation. Following the repository `find*` convention, a missing active row returns null.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<DownloadVersionStatusRecord | null>} The matching version, or null when absent.
   * @memberof DownloadVersionRepository
   */
  async findDownloadVersion(downloadVersionId: string): Promise<DownloadVersionStatusRecord | null> {
    const sql = SQL`
      SELECT
        download_version_id,
        download_id,
        status,
        decision,
        feature_count,
        started_at,
        completed_at,
        materialized_at,
        error_message,
        create_date
      FROM download_version
      WHERE download_version_id = ${downloadVersionId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, DownloadVersionStatusRecord);

    return response.rows[0] ?? null;
  }

  /**
   * Find a download's newest active version, whatever its decision.
   *
   * The scheduler reads it to decide the ticket and decision of the next scheduled version, so it
   * must see a pending, denied or revoked version too. The row is not locked: a build holds the version's
   * row lock while it stores the feature set, and a locking read would make the scheduler wait for
   * it.
   *
   * @param {string} downloadId - The parent download ID.
   * @return {Promise<DownloadVersionReviewRecord | null>} The newest version's review state, or null when the
   *   download has none.
   * @memberof DownloadVersionRepository
   */
  async findLatestDownloadVersion(downloadId: string): Promise<DownloadVersionReviewRecord | null> {
    const sql = SQL`
      SELECT
        download_version_id,
        decision,
        ticket_id
      FROM download_version
      WHERE download_id = ${downloadId}
        AND record_end_date IS NULL
      ORDER BY create_date DESC, download_version_id DESC
      LIMIT 1;
    `;

    const response = await this.connection.sql(sql, DownloadVersionReviewRecord);

    return response.rows[0] ?? null;
  }

  /**
   * Check whether a download version is a data request's release: an active version, held on a
   * ticket for a system admin's review, of a download that belongs to an active data request.
   *
   * The download build reads it to decide whether the requester's access filter applies. Only a
   * data request's release is built without it. A ticket alone does not make a version one, so a
   * ticketed version of any other download is still filtered. No lock: a version's ticket and a
   * data request's download are set when the rows are created and never change. A request can be
   * deleted after this read; a version built unfiltered that way cannot be released, because no
   * decision but a denial is accepted for a deleted request's download.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<boolean>} True when the version is a data request's release.
   * @memberof DownloadVersionRepository
   */
  async isDataRequestRelease(downloadVersionId: string): Promise<boolean> {
    const sql = SQL`
      SELECT EXISTS (
        SELECT 1
        FROM download_version dv
        JOIN data_request dr
          ON dr.download_id = dv.download_id
        WHERE dv.download_version_id = ${downloadVersionId}
          AND dv.ticket_id IS NOT NULL
          AND dv.record_end_date IS NULL
          AND dr.record_end_date IS NULL
      ) AS is_data_request_release;
    `;

    const response = await this.connection.sql(sql, DataRequestReleaseCheck);

    return response.rows[0].is_data_request_release;
  }

  /**
   * Find the active download versions linked to a ticket (its data releases), oldest first.
   *
   * Each row carries the name of its download's policy and the per-type feature counts the build
   * stored on the version's artifact links (`download_version_artifact.feature_count`), aggregated
   * per version in the same statement. The version's feature set is never read: the cost follows
   * the ticket's versions (through `download_version_ticket_idx`) and their artifact links (one
   * per feature type), not the features in them. A version whose build has written no file yet
   * has an empty `feature_type_counts`.
   *
   * @param {string} ticketId - Ticket UUID.
   * @return {Promise<TicketDownloadVersion[]>} The ticket's versions; empty when it has none.
   * @memberof DownloadVersionRepository
   */
  async findDownloadVersionsByTicketId(ticketId: string): Promise<TicketDownloadVersion[]> {
    const sql = SQL`
      SELECT
        dv.download_version_id,
        dv.download_id,
        p.name,
        dv.status,
        dv.decision,
        dv.create_date,
        COALESCE(counts.feature_type_counts, '[]'::json) AS feature_type_counts
      FROM download_version dv
      INNER JOIN download d ON d.download_id = dv.download_id
      INNER JOIN policy p ON p.policy_id = d.policy_id
      LEFT JOIN LATERAL (
        SELECT
          json_agg(
            json_build_object(
              'feature_type_name', dva.feature_type_name,
              'feature_count', dva.feature_count
            )
            ORDER BY dva.feature_type_name
          ) AS feature_type_counts
        FROM download_version_artifact dva
        WHERE dva.download_version_id = dv.download_version_id
          AND dva.record_end_date IS NULL
          AND dva.feature_type_name IS NOT NULL
      ) counts ON true
      WHERE dv.ticket_id = ${ticketId}
        AND dv.record_end_date IS NULL
      ORDER BY dv.create_date, dv.download_version_id;
    `;

    const response = await this.connection.sql(sql, TicketDownloadVersion);

    return response.rows;
  }

  /**
   * Get a download version record by ID, throwing if not found.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<DownloadVersionStatusRecord>} The complete download version lifecycle record.
   * @throws {ApiNotFoundError} when no version matches the given ID.
   * @memberof DownloadVersionRepository
   */
  async getDownloadVersion(downloadVersionId: string): Promise<DownloadVersionStatusRecord> {
    const record = await this.findDownloadVersion(downloadVersionId);

    if (!record) {
      throw new ApiNotFoundError('Download version not found', [
        'DownloadVersionRepository->getDownloadVersion',
        `no download_version with id ${downloadVersionId}`
      ]);
    }

    return record;
  }

  /**
   * Get an active download version by ID and lock its row until the transaction ends.
   *
   * Uses `FOR NO KEY UPDATE`, the lock a decision write takes anyway: it serializes concurrent
   * decisions on the version without blocking inserts of rows that reference it (artifacts,
   * exports), which `FOR UPDATE` would.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @return {Promise<DownloadVersionStatusRecord>} The locked download version record.
   * @throws {ApiNotFoundError} when no active version matches the given ID.
   * @memberof DownloadVersionRepository
   */
  async getDownloadVersionWithLock(downloadVersionId: string): Promise<DownloadVersionStatusRecord> {
    const sql = SQL`
      SELECT
        download_version_id,
        download_id,
        status,
        decision,
        feature_count,
        started_at,
        completed_at,
        materialized_at,
        error_message,
        create_date
      FROM download_version
      WHERE download_version_id = ${downloadVersionId}
        AND record_end_date IS NULL
      FOR NO KEY UPDATE;
    `;

    const response = await this.connection.sql(sql, DownloadVersionStatusRecord);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Download version not found', [
        'DownloadVersionRepository->getDownloadVersionWithLock',
        `no download_version with id ${downloadVersionId}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Record the review decision on an active download version. No other column is written.
   *
   * Only `DownloadService.updateDownloadVersionDecision` should call this: it holds the row lock
   * and skips the write when the decision is unchanged.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @param {DownloadVersionDecision} decision - The decision to persist.
   * @return {Promise<DownloadVersionDecisionResult>} The version id and its stored decision.
   * @throws {ApiExecuteSQLError} when no active version was updated.
   * @memberof DownloadVersionRepository
   */
  async updateDownloadVersionDecision(
    downloadVersionId: string,
    decision: DownloadVersionDecision
  ): Promise<DownloadVersionDecisionResult> {
    const sql = SQL`
      UPDATE download_version
      SET
        decision = ${decision}
      WHERE download_version_id = ${downloadVersionId}
        AND record_end_date IS NULL
      RETURNING
        download_version_id,
        decision;
    `;

    const response = await this.connection.sql(sql, DownloadVersionDecisionResult);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update download version decision', [
        'DownloadVersionRepository->updateDownloadVersionDecision',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Apply a set of decision moves to the active versions of a download in one statement: a version
   * whose decision is a move's `from_decision` is set to its `to_decision`. No other column is
   * written, and a version no move names is not written at all. Which moves apply is the caller's
   * rule.
   *
   * Every active version of the download is row-locked first, whether or not a move names its
   * decision. The lock is `FOR NO KEY UPDATE`, as in `getDownloadVersionWithLock`: it conflicts with
   * a decision's lock and write, and does not block inserts of rows that reference a version
   * (artifacts, exports), which `FOR UPDATE` would. The statement therefore waits for a decision in
   * flight on any version, not only the newest, and applies the moves to the decision that
   * committed: under READ COMMITTED the locking read returns the row as the other transaction left
   * it. The locks are held until the caller's transaction ends, so a decision that comes behind
   * this statement waits for it.
   *
   * The lock read is scoped to one download by `download_version_idx1` and is not batched: a
   * download holds one version per approval and per scheduled run. The rows written are those the
   * moves change.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {DownloadVersionDecisionTransition[]} transitions - The decision moves to apply.
   * @return {Promise<void>}
   * @memberof DownloadVersionRepository
   */
  async updateDownloadVersionDecisions(
    downloadId: string,
    transitions: DownloadVersionDecisionTransition[]
  ): Promise<void> {
    const sql = SQL`
      WITH locked AS (
        SELECT
          download_version_id,
          decision
        FROM download_version
        WHERE download_id = ${downloadId}
          AND record_end_date IS NULL
        ORDER BY download_version_id
        FOR NO KEY UPDATE
      )
      UPDATE download_version dv
      SET
        decision = t.to_decision::download_version_decision
      FROM locked l
      JOIN jsonb_to_recordset(${JSON.stringify(transitions)}::jsonb) AS t(from_decision text, to_decision text)
        ON t.from_decision = l.decision::text
      WHERE dv.download_version_id = l.download_version_id;
    `;

    await this.connection.sql(sql);
  }

  /**
   * List download versions for a download.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {boolean} approvedOnly - When true, only approved versions are listed.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination/sort options.
   * @return {Promise<DownloadVersionStatusRecord[]>}
   * @memberof DownloadVersionRepository
   */
  async listDownloadVersions(
    downloadId: string,
    approvedOnly: boolean,
    pagination?: ApiPaginationOptions
  ): Promise<DownloadVersionStatusRecord[]> {
    const knex = getKnex();

    const query = knex
      .select([
        'download_version_id',
        'download_id',
        'status',
        'decision',
        'feature_count',
        'started_at',
        'completed_at',
        'materialized_at',
        'error_message',
        'create_date'
      ])
      .from('download_version')
      .where('download_id', downloadId)
      .whereNull('record_end_date');

    if (approvedOnly) {
      query.where('decision', 'approved');
    }

    if (pagination) {
      this.applyPagination(query, pagination);
    }

    if (!pagination?.sort) {
      query.orderBy('create_date', 'desc').orderBy('download_version_id', 'desc');
    }

    const response = await this.connection.knex(query, DownloadVersionStatusRecord);

    return response.rows;
  }

  /**
   * Count download versions for a download.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {boolean} approvedOnly - When true, only approved versions are counted.
   * @return {Promise<number>}
   * @memberof DownloadVersionRepository
   */
  async listDownloadVersionsCount(downloadId: string, approvedOnly: boolean): Promise<number> {
    const knex = getKnex();

    const query = knex
      .table('download_version')
      .where('download_id', downloadId)
      .whereNull('record_end_date')
      .select(knex.raw('count(*)::integer as count'));

    if (approvedOnly) {
      query.where('decision', 'approved');
    }

    const response = await this.connection.knex(query);

    return response.rows[0]?.count ?? 0;
  }
}
