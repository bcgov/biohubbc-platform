import { QueryResultRow } from 'pg';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import { DOWNLOAD_FEATURE_BATCH_SIZE } from '../../constants/download';
import { getKnex } from '../../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../../errors/api-error';
import { DATETIME_DATE_SUFFIX, DATETIME_TIME_SUFFIX } from '../../models/datetime-column';
import {
  CreateDownload,
  DownloadDetailRecord,
  DownloadId,
  DownloadListRow,
  DownloadSource,
  HasTeams,
  IsAuthorized
} from '../../models/download';
import { PolicyStatus } from '../../models/policy';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { BaseRepository } from '../base-repository';
import { isSubmissionFeatureCurrent } from '../sql-fragments';

/**
 * Row shape for the typed-cursor base query.
 * Returns the feature skeleton without typed property values — those are
 * hydrated separately from the `submission_feature_property_*` tables.
 */
export interface BaseFeatureRow {
  submission_feature_id: number;
  uuid: string;
  feature_type_name: string;
  data: Record<string, any>;
  parent_uuid: string | null;
}

/**
 * Row shape for typed-table hydration queries.
 * Each typed table returns (submission_feature_id, name, value) tuples
 * that are merged into the base row's data record.
 */
export interface TypedPropertyRow {
  submission_feature_id: number;
  name: string;
  value: any;
}

/**
 * A repository class for accessing download data.
 *
 * @export
 * @class DownloadRepository
 * @extends {BaseRepository}
 */
export class DownloadRepository extends BaseRepository {
  /**
   * Create a new download record.
   *
   * Team linking is handled separately via download_team — callers insert
   * into the join table after creating the download record.
   *
   * @param {CreateDownload} payload
   * @return {Promise<DownloadId>} The created record ID.
   * @memberof DownloadRepository
   */
  async createDownload(payload: CreateDownload): Promise<DownloadId> {
    const { policyId, format, requestedBy } = payload;

    const sql = SQL`
      INSERT INTO download (policy_id, format, requested_by)
      VALUES (${policyId}, ${format}, ${requestedBy})
      RETURNING download_id;
    `;

    const response = await this.connection.sql(sql, DownloadId);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert download record', [
        'DownloadRepository->createDownload',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Link a download to a team via the download_team join table.
   *
   * This is the single source of truth for download-to-team relationships.
   * Authenticated downloads get a team row at creation; anonymous downloads have none.
   *
   * @param {string} downloadId - The download ID.
   * @param {string} teamId - The team ID.
   * @return {Promise<void>}
   * @memberof DownloadRepository
   */
  async createDownloadTeam(downloadId: string, teamId: string): Promise<void> {
    const sql = SQL`
      INSERT INTO download_team (download_id, team_id)
      VALUES (${downloadId}, ${teamId});
    `;

    const response = await this.connection.sql(sql);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to link download to team', [
        'DownloadRepository->createDownloadTeam',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Get a download record by ID, including the owning policy's display fields.
   *
   * LEFT JOINs `biohub.policy` so the detail page can show the policy name and
   * description without a second round-trip. `policy_id` is NOT NULL on
   * `download`, so the join is effectively inner — the LEFT is defensive
   * against any future relaxation of that constraint.
   *
   * @param {string} downloadId - The download ID.
   * @param {boolean} approvedOnly - When true, the download's version is its newest approved one,
   *   and a download with no approved version is not found.
   * @return {Promise<DownloadDetailRecord | null>}
   * @memberof DownloadRepository
   */
  async findDownloadById(downloadId: string, approvedOnly: boolean): Promise<DownloadDetailRecord | null> {
    // Materialization status/timing live on the version, not download. There is no
    // stored "current version" pointer; reads resolve the most-recent active version
    // (ordered create_date DESC) via a LATERAL subquery so a re-run's new version
    // becomes the one surfaced without flipping a stored pointer. LIMIT 1 keeps it
    // single-row. A self-serve download has ≥1 active version (written in the create
    // transaction); a data request's draft download has none until its request is
    // approved, and the inner LATERAL join is what keeps a draft out of this read.
    // `dv.status AS download_status` keeps the record field name so every reader (export
    // gate, detail/list endpoints, publisher dedup) stays unchanged.
    //
    // With `approvedOnly`, the version predicate also requires an approved decision, so "most
    // recent" means the most recent approved version and a download with none drops out of the
    // inner join.
    const sql = SQL`
      SELECT
        d.download_id,
        dv.download_version_id,
        dv.status AS download_status,
        d.format,
        d.metadata,
        dv.started_at,
        dv.completed_at,
        d.downloaded_at,
        d.create_date,
        p.name,
        p.description
      FROM download d
      INNER JOIN LATERAL (
        SELECT download_version_id, status, started_at, completed_at
        FROM download_version
        WHERE download_id = d.download_id
          AND record_end_date IS NULL
          AND (NOT ${approvedOnly}::boolean OR decision = 'approved')
        ORDER BY create_date DESC, download_version_id DESC
        LIMIT 1
      ) dv ON true
      LEFT JOIN policy p ON p.policy_id = d.policy_id
      WHERE d.download_id = ${downloadId};
    `;

    const response = await this.connection.sql(sql, DownloadDetailRecord);

    return response.rows[0] ?? null;
  }

  /**
   * Get a download record by ID, throwing if not found.
   *
   * `get*` throws on missing row (codebase convention — companion to `findDownloadById`).
   *
   * @param {string} downloadId - The download ID.
   * @param {boolean} approvedOnly - When true, a download with no approved version is not found.
   * @return {Promise<DownloadDetailRecord>}
   * @throws {ApiNotFoundError} when no download matches the given ID.
   * @memberof DownloadRepository
   */
  async getDownloadById(downloadId: string, approvedOnly: boolean): Promise<DownloadDetailRecord> {
    const download = await this.findDownloadById(downloadId, approvedOnly);

    if (!download) {
      throw new ApiNotFoundError('Download not found', [
        'DownloadRepository->getDownloadById',
        `no download with id ${downloadId}`
      ]);
    }

    return download;
  }

  /**
   * Get paginated download records accessible to a user, with total count.
   *
   * Uses COUNT(*) OVER() window function to get the total count in the same query,
   * avoiding a second round-trip.
   *
   * Single authorization path: download_team → team → team_member.
   * Returns downloads where the user is a member of any linked team.
   *
   * LEFT JOINs `policy` for the owning policy's `name`/`description` so the list
   * row matches `DownloadDetailRecord` — the same shape the detail read and the
   * gallery list return. `policy_id` is NOT NULL on `download`, so the join is
   * effectively inner and never multiplies rows (count stays correct).
   *
   * @param {number} systemUserId - The user ID.
   * @param {boolean} approvedOnly - When true, each download's version is its newest approved
   *   one, and a download with no approved version is not listed or counted.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination/sort options.
   * @return {Promise<{ downloads: DownloadDetailRecord[]; count: number }>}
   * @memberof DownloadRepository
   */
  async getDownloadsByTeamMembership(
    systemUserId: number,
    approvedOnly: boolean,
    pagination?: ApiPaginationOptions
  ): Promise<{ downloads: DownloadDetailRecord[]; count: number }> {
    const knex = getKnex();

    // Materialization status/timing are sourced from the most-recent active version
    // (see findDownloadById) via a LATERAL subquery — there is no stored pointer.
    // The join is inner, and that is what keeps a data request's draft download out of the list:
    // a draft has no version until its request is approved (a self-serve download always has
    // ≥1). With `approvedOnly` the version must also be approved, so a download with no approved
    // version is not listed.
    const query = knex
      .select([
        'd.download_id',
        'dv.download_version_id',
        'dv.status as download_status',
        'd.format',
        'd.metadata',
        'dv.started_at',
        'dv.completed_at',
        'd.downloaded_at',
        'd.create_date',
        'p.name',
        'p.description',
        knex.raw('COUNT(*) OVER()::int AS total_count')
      ])
      .from('download as d')
      .joinRaw(
        `INNER JOIN LATERAL (
          SELECT download_version_id, status, started_at, completed_at
          FROM download_version
          WHERE download_id = d.download_id
            AND record_end_date IS NULL
            AND (NOT ?::boolean OR decision = 'approved')
          ORDER BY create_date DESC, download_version_id DESC
          LIMIT 1
        ) dv ON true`,
        [approvedOnly]
      )
      .leftJoin('policy as p', 'p.policy_id', 'd.policy_id')
      .innerJoin('download_team as dt', 'dt.download_id', 'd.download_id')
      .innerJoin('team as t', 't.team_id', 'dt.team_id')
      .innerJoin('team_member as tm', 'tm.team_id', 'dt.team_id')
      .where('tm.system_user_id', systemUserId)
      .whereNull('dt.record_end_date')
      .whereNull('t.record_end_date')
      .whereNull('tm.record_end_date');

    this.applyPagination(query, pagination);

    // Default sort when no pagination sort is specified
    if (!pagination?.sort) {
      query.orderBy('d.create_date', 'desc');
    }

    const response = await this.connection.knex(query, DownloadListRow);

    const count = response.rows[0]?.total_count ?? 0;
    // Strip the total_count column from each row before returning
    const downloads: DownloadDetailRecord[] = response.rows.map(({ total_count: _total_count, ...rest }) => rest);

    return { downloads, count };
  }

  /**
   * Mark a download as downloaded (sets the downloaded_at timestamp).
   *
   * `downloaded_at` is a user-action timestamp on the download; the materialization
   * status lives on the version, so this no longer touches a status column.
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<void>}
   * @memberof DownloadRepository
   */
  async markDownloadAsDownloaded(downloadId: string): Promise<void> {
    const sql = SQL`
      UPDATE download
      SET
        downloaded_at = now()
      WHERE download_id = ${downloadId};
    `;

    const response = await this.connection.sql(sql);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to mark download as downloaded', [
        'DownloadRepository->markDownloadAsDownloaded',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Get the feature resolution source for a download.
   *
   * Returns the policy_id (drives statement-by-statement evaluation in the
   * pipeline) and requested_by (the security identity the export is built with).
   * The pipeline applies the security filter against `requested_by`, not the
   * audit `create_user`, so feature visibility is judged against the requesting
   * user's authorization scope rather than the inserting connection's grants.
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<DownloadSource>}
   * @throws {ApiNotFoundError} when no download matches the given ID.
   * @memberof DownloadRepository
   */
  async getDownloadSource(downloadId: string): Promise<DownloadSource> {
    const sql = SQL`
      SELECT policy_id, requested_by
      FROM download
      WHERE download_id = ${downloadId};
    `;

    const response = await this.connection.sql(sql, DownloadSource);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Download not found', [
        'DownloadRepository->getDownloadSource',
        `downloadId=${downloadId}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Check whether a user belongs to an active team linked to a download.
   *
   * @param {string} downloadId - The download ID.
   * @param {number} systemUserId - The authenticated user's ID.
   * @return {Promise<boolean>}
   * @memberof DownloadRepository
   */
  async isUserAuthorizedForDownload(downloadId: string, systemUserId: number): Promise<boolean> {
    const sql = SQL`
      SELECT EXISTS (
        SELECT 1
        FROM download_team dt
        JOIN team t ON t.team_id = dt.team_id
        JOIN team_member tm ON tm.team_id = dt.team_id
        WHERE dt.download_id = ${downloadId}
          AND tm.system_user_id = ${systemUserId}
          AND dt.record_end_date IS NULL
          AND t.record_end_date IS NULL
          AND tm.record_end_date IS NULL
      ) AS authorized;
    `;

    const response = await this.connection.sql(sql, IsAuthorized);

    return response.rows[0]?.authorized ?? false;
  }

  /**
   * Check if a download has any active team associations.
   * No teams = anonymous download (UUID is the credential).
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<boolean>}
   * @memberof DownloadRepository
   */
  async isDownloadClaimedByTeam(downloadId: string): Promise<boolean> {
    const sql = SQL`
      SELECT EXISTS (
        SELECT 1 FROM download_team dt
        WHERE dt.download_id = ${downloadId}
          AND dt.record_end_date IS NULL
      ) AS has_teams;
    `;

    const response = await this.connection.sql(sql, HasTeams);

    return response.rows[0]?.has_teams ?? false;
  }

  /**
   * Check whether a download belongs to a data request that has been deleted.
   *
   * A data request owns one download (`data_request.download_id` is unique). Deleting the request
   * ends its row and leaves the download, so this is how a download is known to be withdrawn.
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<boolean>} True when a deleted data request owns the download.
   * @memberof DownloadRepository
   */
  async isDownloadOfDeletedDataRequest(downloadId: string): Promise<boolean> {
    const sql = SQL`
      SELECT EXISTS (
        SELECT 1
        FROM data_request dr
        WHERE dr.download_id = ${downloadId}
          AND dr.record_end_date IS NOT NULL
      ) AS is_deleted;
    `;

    const response = await this.connection.sql(sql, z.object({ is_deleted: z.boolean() }));

    return response.rows[0]?.is_deleted ?? false;
  }

  /**
   * Find the status of the data request that owns a download.
   *
   * A data request owns one download (`data_request.download_id` is unique) and its status is the
   * status of that download's policy. Null when no active data request owns the download: a
   * self-serve download, or one whose request is deleted.
   *
   * @param {string} downloadId - The download ID.
   * @return {Promise<PolicyStatus | null>} The owning data request's status, or null when the
   *   download has no active data request.
   * @memberof DownloadRepository
   */
  async findDataRequestStatusByDownloadId(downloadId: string): Promise<PolicyStatus | null> {
    const sql = SQL`
      SELECT
        p.status
      FROM data_request dr
      JOIN download d ON d.download_id = dr.download_id
      JOIN policy p ON p.policy_id = d.policy_id
      WHERE dr.download_id = ${downloadId}
        AND dr.record_end_date IS NULL
        AND d.record_end_date IS NULL
        AND p.record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, z.object({ status: PolicyStatus }));

    return response.rows[0]?.status ?? null;
  }

  /**
   * Stream the base feature rows of one feature type of a download version, from that type's part
   * of the version's stored feature set.
   *
   * `featureIds` is the serialized bitmap of the feature type's ids, as
   * `DownloadVersionRepository.listDownloadVersionFeatureIdsByType` returns it. It is iterated with
   * the set-returning `rb_iterate`, so it is never built as one `integer[]` value in the backend,
   * and its ids are joined to `submission_feature` by primary key: the cost follows the number of
   * features in the file, not the size of the version or of the table. Membership in the set is
   * the only rule: no current, closure, security or feature type predicate is applied here,
   * because the set was resolved under those rules when it was stored and split by type after.
   * A null `featureIds` (a feature type with no features in the version) yields no rows.
   *
   * Must be called within an open transaction (cursors require tx context).
   *
   * @param {string} downloadId - The download ID (used for cursor naming).
   * @param {string} featureTypeName - The feature type being streamed (used for cursor naming).
   * @param {(Buffer | null)} featureIds - The feature type's serialized feature-id bitmap, or null for none.
   * @param {number} [batchSize=DOWNLOAD_FEATURE_BATCH_SIZE] - Rows per FETCH.
   * @yields {BaseFeatureRow[]} Batches of base feature rows.
   * @memberof DownloadRepository
   */
  async *streamFeatureBaseByFeatureIds(
    downloadId: string,
    featureTypeName: string,
    featureIds: Buffer | null,
    batchSize = DOWNLOAD_FEATURE_BATCH_SIZE
  ): AsyncGenerator<BaseFeatureRow[]> {
    yield* this.streamWithCursor<BaseFeatureRow>({
      cursorName: `dl_pq_version_cursor_${downloadId.replaceAll(/[^a-z0-9_]/gi, '_')}_${featureTypeName.replaceAll(
        /[^a-z0-9_]/gi,
        '_'
      )}`,
      declareSql: `
        SELECT
          sf.submission_feature_id,
          sf.uuid,
          '{}'::jsonb AS data,
          ft.name AS feature_type_name,
          parent_sf.uuid AS parent_uuid
        FROM rb_iterate($1::bytea::roaringbitmap) AS version_feature(submission_feature_id)
        INNER JOIN submission_feature sf ON sf.submission_feature_id = version_feature.submission_feature_id
        INNER JOIN feature_type ft ON sf.feature_type_id = ft.feature_type_id
        LEFT JOIN submission_feature parent_sf ON sf.parent_submission_feature_id = parent_sf.submission_feature_id
        ORDER BY sf.submission_feature_id`,
      bindings: [featureIds],
      batchSize
    });
  }

  /**
   * Shared cursor streaming loop for large result sets.
   *
   * DECLARE the cursor, FETCH batches until exhausted, CLOSE on exit.
   * Caller supplies the cursor name, the inner SELECT (without the DECLARE ... CURSOR FOR prefix),
   * and the parameter bindings.
   *
   * Must be called within an open transaction — Postgres cursors require tx context.
   *
   * @template T - Row shape yielded by the cursor.
   * @param {object} opts
   * @param {string} opts.cursorName - Postgres cursor name (caller is responsible for uniqueness).
   * @param {string} opts.declareSql - Inner SELECT for the cursor.
   * @param {any[]} opts.bindings - Parameter bindings for the SELECT.
   * @param {number} opts.batchSize - Rows per FETCH.
   * @yields {T[]} Batches of rows.
   * @memberof DownloadRepository
   */
  private async *streamWithCursor<T extends QueryResultRow>(opts: {
    cursorName: string;
    declareSql: string;
    bindings: any[];
    batchSize: number;
  }): AsyncGenerator<T[]> {
    const { cursorName, declareSql, bindings, batchSize } = opts;

    await this.connection.query(`DECLARE ${cursorName} CURSOR FOR ${declareSql}`, bindings);

    try {
      while (true) {
        const result = await this.connection.query<T>(`FETCH ${batchSize} FROM ${cursorName}`);
        if (result.rows.length === 0) {
          break;
        }
        yield result.rows;
      }
    } finally {
      await this.connection.query(`CLOSE ${cursorName}`);
    }
  }

  /**
   * Fetch typed property values for a batch of features from typed tables.
   *
   * Queries the typed `submission_feature_property_*` tables in parallel for
   * only the property types present in the schema. Returns raw (id, name, value)
   * tuples — the service layer handles assembly and JSONB fallback logic.
   *
   * - Code properties resolve to `contributor_codeset_code.label` — Parquet files
   *   are standalone, so the human-readable label must be materialized at read time.
   * - Taxon properties resolve to `taxon.itis_scientific_name`.
   * - Geometry properties use `ST_AsGeoJSON()` for GeoJSON output.
   *
   * @param {number[]} submissionFeatureIds - IDs of features in this batch.
   * @param {string[]} propertyTypeNames - Distinct property type names to query.
   * @return {Promise<TypedPropertyRow[]>} Flat list of (id, name, value) tuples.
   * @memberof DownloadRepository
   */
  async fetchTypedPropertyRows(
    submissionFeatureIds: number[],
    propertyTypeNames: string[]
  ): Promise<TypedPropertyRow[]> {
    // Typed-table query definitions keyed by property type name.
    // Each entry maps a logical type to its SQL query against the corresponding typed table.
    const TYPED_TABLE_QUERIES: Record<string, string> = {
      string: `SELECT p.submission_feature_id, fp.name, p.value
               FROM submission_feature_property_string p
               INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
               INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
               WHERE p.submission_feature_id = ANY($1)`,
      paragraph: `SELECT p.submission_feature_id, fp.name, p.value
                  FROM submission_feature_property_paragraph p
                  INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
                  INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
                  WHERE p.submission_feature_id = ANY($1)`,
      number: `SELECT p.submission_feature_id, fp.name, p.value
               FROM submission_feature_property_number p
               INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
               INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
               WHERE p.submission_feature_id = ANY($1)`,
      boolean: `SELECT p.submission_feature_id, fp.name, p.value
                FROM submission_feature_property_boolean p
                INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
                INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
                WHERE p.submission_feature_id = ANY($1)`,
      // `datetime` emits up to two synthetic rows per source row, with the
      // property name suffixed `_date` / `_time`. A row with both components
      // populated produces two rows; a partial-component row produces one.
      // The Parquet schema/writer and CSV writer expand each `datetime`
      // property into matching `<prop>_date` / `<prop>_time` columns, so
      // `assembleFeatureData` merges these synthetic rows under the same
      // suffixed keys without special-casing.
      //
      // Two columns rather than one combined `TIMESTAMP_MILLIS` because
      // Parquet/CSV are query substrates: partial components must remain
      // first-class for predicate pushdown (DuckDB filters by date-of or
      // time-of without parsing a string). The DB schema split into
      // `date_value` / `time_value` was driven by the same first-class-
      // partials rule on the read side.
      //
      // Suffix constants live in `models/datetime-column.ts` and are shared
      // with `parquet-utils.ts`. The two sites must produce identical column
      // names — drift silently nulls cells.
      datetime: `SELECT p.submission_feature_id, fp.name || '${DATETIME_DATE_SUFFIX}' AS name, to_char(p.date_value, 'YYYY-MM-DD') AS value
                 FROM submission_feature_property_timestamp p
                 INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
                 INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
                 WHERE p.submission_feature_id = ANY($1) AND p.date_value IS NOT NULL
                 UNION ALL
                 SELECT p.submission_feature_id, fp.name || '${DATETIME_TIME_SUFFIX}' AS name, to_char(p.time_value, 'HH24:MI:SS') AS value
                 FROM submission_feature_property_timestamp p
                 INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
                 INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
                 WHERE p.submission_feature_id = ANY($1) AND p.time_value IS NOT NULL`,
      code: `SELECT p.submission_feature_id, fp.name, ccc.label AS value
             FROM submission_feature_property_code p
             INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
             INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
             INNER JOIN contributor_codeset_code ccc ON p.contributor_codeset_code_id = ccc.contributor_codeset_code_id
             WHERE p.submission_feature_id = ANY($1)`,
      taxon: `SELECT p.submission_feature_id, fp.name, t.itis_scientific_name AS value
              FROM submission_feature_property_taxon p
              INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
              INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
              INNER JOIN taxon t ON p.taxon_id = t.taxon_id
              WHERE p.submission_feature_id = ANY($1)`,
      spatial: `SELECT p.submission_feature_id, fp.name, ST_AsGeoJSON(p.value)::jsonb AS value
                FROM submission_feature_property_geometry p
                INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
                INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
                WHERE p.submission_feature_id = ANY($1)`,
      /**
       * - `jsonb_agg` (not `array_agg`) so pg's JSONB deserializer yields a native `string[]`,
       *   matching the same-file `spatial` precedent's use of `::jsonb`.
       * - `ORDER BY sf.submission_feature_id` is mandatory: export reruns must be byte-identical
       *   for the same data so downstream hash-based diff tooling stays valid.
       * - The `sf` active-window filter is defense-in-depth — ingestion already excludes
       *   inactive referenced features, but read paths must never surface pending/end-dated rows.
       * - `submission_feature_property_feature` has no soft-delete column, so no `p`-side filter is needed.
       */
      feature: `SELECT
        p.submission_feature_id,
        fp.name,
        jsonb_agg(sf.urn ORDER BY sf.submission_feature_id) AS value
      FROM submission_feature_property_feature p
      INNER JOIN blueprint_feature_type_property bftp ON p.blueprint_feature_type_property_id = bftp.blueprint_feature_type_property_id
      INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
      INNER JOIN submission_feature sf
        ON sf.submission_feature_id = p.referenced_submission_feature_id
        AND ${isSubmissionFeatureCurrent('sf')}
      WHERE p.submission_feature_id = ANY($1)
      GROUP BY p.submission_feature_id, fp.name`,
      artifact_key: `SELECT
        sfa.submission_feature_id,
        fp.name,
        jsonb_agg(a.object_key ORDER BY a.object_key) AS value
      FROM submission_feature_artifact sfa
      INNER JOIN submission_feature sf ON sf.submission_feature_id = sfa.submission_feature_id
      INNER JOIN artifact a
        ON a.artifact_id = sfa.artifact_id
        AND a.artifact_status = 'uploaded'
      INNER JOIN submission_upload su ON su.submission_upload_id = sf.submission_upload_id
      INNER JOIN (
        SELECT
          bft.blueprint_id,
          bft.feature_type_id,
          MIN(bftp.blueprint_feature_type_property_id) AS blueprint_feature_type_property_id
        FROM blueprint_feature_type_property bftp
        INNER JOIN blueprint_feature_type bft
          ON bft.blueprint_feature_type_id = bftp.blueprint_feature_type_id
        INNER JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
        INNER JOIN feature_property_type fpt
          ON fpt.feature_property_type_id = fp.feature_property_type_id
          AND fpt.name = 'artifact_key'
        GROUP BY bft.blueprint_id, bft.feature_type_id
        HAVING COUNT(*) = 1
      ) artifact_bftp
        ON artifact_bftp.blueprint_id = su.blueprint_id
        AND artifact_bftp.feature_type_id = sf.feature_type_id
      INNER JOIN blueprint_feature_type_property bftp
        ON bftp.blueprint_feature_type_property_id = artifact_bftp.blueprint_feature_type_property_id
      INNER JOIN feature_property fp ON bftp.feature_property_id = fp.feature_property_id
      WHERE sfa.submission_feature_id = ANY($1)
        AND ${isSubmissionFeatureCurrent('sf')}
      GROUP BY sfa.submission_feature_id, fp.name`
    };

    // Query only the typed tables for property types present in this batch
    const queries = propertyTypeNames
      .filter((typeName) => typeName in TYPED_TABLE_QUERIES)
      .map((typeName) =>
        this.connection
          .query<TypedPropertyRow>(TYPED_TABLE_QUERIES[typeName], [submissionFeatureIds])
          .then((r) => r.rows)
      );

    const results = await Promise.all(queries);

    return results.flat();
  }
}
