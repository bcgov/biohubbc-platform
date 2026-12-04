import SQL, { SQLStatement } from 'sql-template-strings';
import { z } from 'zod';
import { SubmissionFeatureProperty } from '../models/feature-property';
import { SubmissionFeaturePropertyFilters, SubmissionFeaturePropertyScope } from '../models/submission-feature';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import {
  codePropertyValueJson,
  featureReferencePropertyValueJson,
  isSubmissionFeatureNotWithdrawn,
  isSubmissionFeaturePublished,
  taxonPropertyValueJson
} from './sql-fragments';

/**
 * Read repository for canonical indexed properties attached to submission features.
 *
 * This intentionally spans all typed/indexed property tables. It is not CRUD for the
 * `submission_feature` table and must not read `submission_feature.data`.
 */
export class SubmissionFeaturePropertyRepository extends BaseRepository {
  /**
   * Get paginated and sorted indexed properties for a single submission feature.
   *
   * @param {number} submissionFeatureId
   * @param {ApiPaginationOptions} pagination
   * @param {SubmissionFeaturePropertyFilters} [filters]
   * @returns {Promise<SubmissionFeatureProperty[]>}
   * @memberof SubmissionFeaturePropertyRepository
   */
  async getSubmissionFeatureProperties(
    submissionFeatureId: number,
    pagination: ApiPaginationOptions,
    filters?: SubmissionFeaturePropertyFilters
  ): Promise<SubmissionFeatureProperty[]> {
    const normalizedSearch = filters?.search?.trim().toLowerCase();
    const sqlStatement = this._getSubmissionFeaturePropertiesQuery(submissionFeatureId, normalizedSearch, pagination);
    const response = await this.connection.sql(sqlStatement, SubmissionFeatureProperty);

    return response.rows;
  }

  /**
   * Count indexed properties for a single submission feature with optional server-side search.
   *
   * @param {number} submissionFeatureId
   * @param {SubmissionFeaturePropertyFilters} [filters]
   * @returns {Promise<number>}
   * @memberof SubmissionFeaturePropertyRepository
   */
  async getSubmissionFeaturePropertiesCount(
    submissionFeatureId: number,
    filters?: SubmissionFeaturePropertyFilters
  ): Promise<number> {
    const normalizedSearch = filters?.search?.trim().toLowerCase();
    const sqlStatement = this._getSubmissionFeaturePropertiesCountQuery(submissionFeatureId, normalizedSearch);
    const response = await this.connection.sql(sqlStatement, z.object({ count: z.number() }));

    if (!response.rowCount) {
      return 0;
    }

    return response.rows[0].count;
  }

  /**
   * Get paginated indexed properties for a feature belonging to a submission upload.
   *
   * This administrative query includes unpublished feature rows and scopes the root feature directly
   * to the supplied submission upload.
   *
   * @param {string} submissionUploadId UUID of the submission upload that owns the feature.
   * @param {number} submissionFeatureId ID of the submission feature whose properties should be returned.
   * @param {ApiPaginationOptions} pagination Pagination and sorting parameters.
   * @param {SubmissionFeaturePropertyFilters} [filters] Optional property search filters.
   * @returns {Promise<SubmissionFeatureProperty[]>} Indexed properties belonging to the feature.
   * @memberof SubmissionFeaturePropertyRepository
   */
  async getSubmissionFeaturePropertiesBySubmissionUploadId(
    submissionUploadId: string,
    submissionFeatureId: number,
    pagination: ApiPaginationOptions,
    filters?: SubmissionFeaturePropertyFilters
  ): Promise<SubmissionFeatureProperty[]> {
    const normalizedSearch = filters?.search?.trim().toLowerCase();
    const sqlStatement = this._getSubmissionFeaturePropertiesQuery(submissionFeatureId, normalizedSearch, pagination, {
      submissionUploadId
    });
    const response = await this.connection.sql(sqlStatement, SubmissionFeatureProperty);

    return response.rows;
  }

  /**
   * Count indexed properties for a feature belonging to a submission upload.
   *
   * This administrative query includes unpublished feature rows and scopes the root feature directly
   * to the supplied submission upload.
   *
   * @param {string} submissionUploadId UUID of the submission upload that owns the feature.
   * @param {number} submissionFeatureId ID of the submission feature whose properties should be counted.
   * @param {SubmissionFeaturePropertyFilters} [filters] Optional property search filters.
   * @returns {Promise<number>} Number of indexed properties belonging to the feature.
   * @memberof SubmissionFeaturePropertyRepository
   */
  async getSubmissionFeaturePropertiesCountBySubmissionUploadId(
    submissionUploadId: string,
    submissionFeatureId: number,
    filters?: SubmissionFeaturePropertyFilters
  ): Promise<number> {
    const normalizedSearch = filters?.search?.trim().toLowerCase();
    const sqlStatement = this._getSubmissionFeaturePropertiesCountQuery(submissionFeatureId, normalizedSearch, {
      submissionUploadId
    });
    const response = await this.connection.sql(sqlStatement, z.object({ count: z.number() }));

    return response.rows[0]?.count ?? 0;
  }

  /**
   * Get paginated indexed properties for one of a submission's features at any lifecycle stage.
   *
   * Like the upload-scoped read, it includes unpublished feature rows; the root feature is scoped to the submission.
   *
   * @param {number} submissionId Submission the feature belongs to.
   * @param {number} submissionFeatureId ID of the submission feature whose properties should be returned.
   * @param {ApiPaginationOptions} pagination Pagination and sorting parameters.
   * @param {SubmissionFeaturePropertyFilters} [filters] Optional property search filters.
   * @returns {Promise<SubmissionFeatureProperty[]>} Indexed properties belonging to the feature.
   * @memberof SubmissionFeaturePropertyRepository
   */
  async getSubmissionFeaturePropertiesBySubmissionId(
    submissionId: number,
    submissionFeatureId: number,
    pagination: ApiPaginationOptions,
    filters?: SubmissionFeaturePropertyFilters
  ): Promise<SubmissionFeatureProperty[]> {
    const normalizedSearch = filters?.search?.trim().toLowerCase();
    const sqlStatement = this._getSubmissionFeaturePropertiesQuery(submissionFeatureId, normalizedSearch, pagination, {
      submissionId
    });
    const response = await this.connection.sql(sqlStatement, SubmissionFeatureProperty);

    return response.rows;
  }

  /**
   * Count indexed properties for one of a submission's features at any lifecycle stage.
   *
   * @param {number} submissionId Submission the feature belongs to.
   * @param {number} submissionFeatureId ID of the submission feature whose properties should be counted.
   * @param {SubmissionFeaturePropertyFilters} [filters] Optional property search filters.
   * @returns {Promise<number>} Number of indexed properties belonging to the feature.
   * @memberof SubmissionFeaturePropertyRepository
   */
  async getSubmissionFeaturePropertiesCountBySubmissionId(
    submissionId: number,
    submissionFeatureId: number,
    filters?: SubmissionFeaturePropertyFilters
  ): Promise<number> {
    const normalizedSearch = filters?.search?.trim().toLowerCase();
    const sqlStatement = this._getSubmissionFeaturePropertiesCountQuery(submissionFeatureId, normalizedSearch, {
      submissionId
    });
    const response = await this.connection.sql(sqlStatement, z.object({ count: z.number() }));

    return response.rows[0]?.count ?? 0;
  }

  /**
   * Build the count query for `getSubmissionFeaturePropertiesCount`.
   *
   * This reuses the same feature and indexed-property union CTE as the list query so count
   * semantics stay aligned with the paginated result set.
   *
   * @param {number} submissionFeatureId The submission feature whose indexed properties are being counted.
   * @param {string} [normalizedSearch] Optional trimmed/lowercase search term to apply to property names and value labels.
   * @param {SubmissionFeaturePropertyScope} [scope] Optional upload or submission scope that also admits unpublished
   * features; omitted for public reads, which require published features.
   * @returns {SQLStatement} SQL statement that returns a single integer `count` row.
   * @memberof SubmissionFeaturePropertyRepository
   */
  private _getSubmissionFeaturePropertiesCountQuery(
    submissionFeatureId: number,
    normalizedSearch?: string,
    scope?: SubmissionFeaturePropertyScope
  ): SQLStatement {
    const sqlStatement = this._getSubmissionFeaturePropertiesBaseQuery(submissionFeatureId, normalizedSearch, scope);
    sqlStatement.append(`
      SELECT COUNT(*)::int AS count
      FROM filtered_property_rows;
    `);

    return sqlStatement;
  }

  /**
   * Build the paginated list query for `getSubmissionFeatureProperties`.
   *
   * Sort columns are constrained to the projected read-model fields before being appended as raw SQL.
   * When no public sort is requested, the feature-type-property `sort` column drives the default order.
   * Limit and offset remain parameterized.
   *
   * @param {number} submissionFeatureId The submission feature whose indexed properties are being listed.
   * @param {string | undefined} normalizedSearch Optional trimmed/lowercase search term to apply to property names and value labels.
   * @param {ApiPaginationOptions} pagination Pagination and sort options from the request.
   * @param {SubmissionFeaturePropertyScope} [scope] Optional upload or submission scope that also admits unpublished
   * features; omitted for public reads, which require published features.
   * @returns {SQLStatement} SQL statement that returns `id`, `property`, and jsonb `value` rows.
   * @memberof SubmissionFeaturePropertyRepository
   */
  private _getSubmissionFeaturePropertiesQuery(
    submissionFeatureId: number,
    normalizedSearch: string | undefined,
    pagination: ApiPaginationOptions,
    scope?: SubmissionFeaturePropertyScope
  ): SQLStatement {
    const sqlStatement = this._getSubmissionFeaturePropertiesBaseQuery(submissionFeatureId, normalizedSearch, scope);
    sqlStatement.append(`
      SELECT id, property, value
      FROM filtered_property_rows
    `);
    this.applySortingAndPagination(sqlStatement, pagination);

    return sqlStatement;
  }

  /**
   * Append sorting and pagination to the submission-feature property list query.
   *
   * Public sort requests may only target returned fields. A `value` sort is served by the
   * derived `value_text` column (a structured value's label, or the scalar text), which is also
   * the tie-breaker. The internal `sort` column from `blueprint_feature_type_property` is reserved for
   * the default display order.
   *
   * @param {SQLStatement} sqlStatement Query being built.
   * @param {ApiPaginationOptions} pagination Pagination and sort options from the request.
   */
  private applySortingAndPagination(sqlStatement: SQLStatement, pagination: ApiPaginationOptions): void {
    const publicSortColumn =
      pagination.sort === 'id' || pagination.sort === 'property' || pagination.sort === 'value'
        ? pagination.sort
        : undefined;
    // `value` is jsonb; its text form (`value_text`) is what sorts, so a structured value orders by its label.
    const sortColumn = publicSortColumn === 'value' ? 'value_text' : publicSortColumn;
    const resolvedOrder = pagination.order === 'desc' ? 'desc' : 'asc';
    const limit = pagination.limit ?? 25;
    const page = pagination.page ?? 1;
    const offset = (page - 1) * limit;
    const primaryOrderBy = sortColumn ? `${sortColumn} ${resolvedOrder}` : `sort ${resolvedOrder} NULLS LAST`;

    sqlStatement.append(`ORDER BY ${primaryOrderBy}, property ASC, value_text ASC, id ASC LIMIT `);
    sqlStatement.append(SQL`${limit}`);
    sqlStatement.append(` OFFSET `);
    sqlStatement.append(SQL`${offset}`);
    sqlStatement.append(`;`);
  }

  /**
   * Build the shared feature and indexed-property CTEs used by the list and count queries.
   *
   * This is the only source of property values for this read path: it unions the typed/indexed property
   * tables and artifact links, and intentionally does not read `submission_feature.data`. Public reads
   * require published root and referenced features; administrative review reads may include unpublished rows.
   *
   * Every branch projects `value` as jsonb: scalar-typed tables contribute their text as a JSON string,
   * while reference-typed tables contribute a structured object carrying a display `label` plus stable
   * identifiers (built by the shared `sql-fragments` builders, so this list and the search result rows
   * agree on the shapes):
   * - taxon: `{ taxon_id, tsn, rank, label }`
   * - code: `{ codeset_key, codeset_label, code_key, code_label, label }`
   * - feature: `{ urn, label }`
   *
   * `labelled_property_rows` derives `value_text` — a structured value's label, or the scalar text —
   * which backs the search predicate and sorting.
   *
   * @param {number} submissionFeatureId The submission feature whose canonical indexed properties are being read.
   * @param {string} [normalizedSearch] Optional trimmed/lowercase search term to apply to property names and value labels.
   * @param {SubmissionFeaturePropertyScope} [scope] Optional upload or submission scope that also admits unpublished
   * features; omitted for public reads, which require published features.
   * @returns {SQLStatement} SQL statement prefix ending at the `filtered_property_rows` CTE.
   * @memberof SubmissionFeaturePropertyRepository
   */
  private _getSubmissionFeaturePropertiesBaseQuery(
    submissionFeatureId: number,
    normalizedSearch?: string,
    scope?: SubmissionFeaturePropertyScope
  ): SQLStatement {
    const sqlStatement = SQL``;
    const referencedFeatureStatusPredicate = scope ? 'TRUE' : isSubmissionFeaturePublished('referenced_sf');

    sqlStatement.append(`
      WITH active_feature AS (
        SELECT sf.submission_feature_id, sf.feature_type_id
        FROM submission_feature sf
        WHERE sf.submission_feature_id = `);
    sqlStatement.append(SQL`${submissionFeatureId}`);
    if (scope && 'submissionUploadId' in scope) {
      sqlStatement.append(`
          AND sf.submission_upload_id = `);
      sqlStatement.append(SQL`${scope.submissionUploadId}`);
      sqlStatement.append(`::uuid`);
    } else if (scope) {
      sqlStatement.append(`
          AND sf.submission_id = `);
      sqlStatement.append(SQL`${scope.submissionId}`);
      sqlStatement.append(`
          AND ${isSubmissionFeatureNotWithdrawn('sf')}`);
    } else {
      sqlStatement.append(`
          AND ${isSubmissionFeaturePublished('sf')}`);
    }
    sqlStatement.append(`
      ),
      property_rows AS (
        SELECT
          'string:' || p.submission_feature_property_string_id::text AS id,
          fp.display_name AS property,
          to_jsonb(p.value::text) AS value,
          bftp.sort
        FROM submission_feature_property_string p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
        JOIN feature_property_type fpt
          ON fpt.feature_property_type_id = fp.feature_property_type_id
         AND fpt.name IN ('string', 'number')

        UNION ALL

        SELECT
          'paragraph:' || p.submission_feature_property_paragraph_id::text AS id,
          fp.display_name AS property,
          to_jsonb(p.value) AS value,
          bftp.sort
        FROM submission_feature_property_paragraph p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id

        UNION ALL

        SELECT
          'number:' || p.submission_feature_property_number_id::text AS id,
          fp.display_name AS property,
          to_jsonb(p.value::text) AS value,
          bftp.sort
        FROM submission_feature_property_number p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id

        UNION ALL

        SELECT
          'boolean:' || p.submission_feature_property_boolean_id::text AS id,
          fp.display_name AS property,
          to_jsonb(p.value::text) AS value,
          bftp.sort
        FROM submission_feature_property_boolean p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id

        UNION ALL

        SELECT
          'timestamp:' || p.submission_feature_property_timestamp_id::text AS id,
          fp.display_name AS property,
          to_jsonb(
            COALESCE(
              CASE
                WHEN p.date_value IS NOT NULL AND p.time_value IS NOT NULL
                  THEN to_char(p.date_value, 'YYYY-MM-DD') || 'T' || to_char(p.time_value, 'HH24:MI:SS')
                WHEN p.date_value IS NOT NULL THEN to_char(p.date_value, 'YYYY-MM-DD')
                ELSE to_char(p.time_value, 'HH24:MI:SS')
              END,
              ''
            )
          ) AS value,
          bftp.sort
        FROM submission_feature_property_timestamp p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id

        UNION ALL

        SELECT
          'code:' || p.submission_feature_property_code_id::text AS id,
          fp.display_name AS property,
          ${codePropertyValueJson('ccc', 'cs')} AS value,
          bftp.sort
        FROM submission_feature_property_code p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
        JOIN contributor_codeset_code ccc
          ON ccc.contributor_codeset_code_id = p.contributor_codeset_code_id
         AND ccc.record_end_date IS NULL
        JOIN contributor_codeset cs
          ON cs.contributor_codeset_id = ccc.contributor_codeset_id

        UNION ALL

        SELECT
          'taxon:' || p.submission_feature_property_taxon_id::text AS id,
          fp.display_name AS property,
          ${taxonPropertyValueJson('t')} AS value,
          bftp.sort
        FROM submission_feature_property_taxon p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
        JOIN feature_property_type fpt
          ON fpt.feature_property_type_id = fp.feature_property_type_id
         AND fpt.name = 'taxon'
        JOIN taxon t
          ON t.taxon_id = p.taxon_id
         AND t.record_end_date IS NULL

        UNION ALL

        SELECT
          'geometry:' || p.submission_feature_property_geometry_id::text AS id,
          fp.display_name AS property,
          to_jsonb(public.ST_AsGeoJSON(p.value)::text) AS value,
          bftp.sort
        FROM submission_feature_property_geometry p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id

        UNION ALL

        SELECT
          'feature:' || p.submission_feature_property_feature_id::text AS id,
          fp.display_name AS property,
          ${featureReferencePropertyValueJson('referenced_sf')} AS value,
          bftp.sort
        FROM submission_feature_property_feature p
        JOIN active_feature sf ON sf.submission_feature_id = p.submission_feature_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
        JOIN submission_feature referenced_sf
          ON referenced_sf.submission_feature_id = p.referenced_submission_feature_id
         AND ${referencedFeatureStatusPredicate}

        UNION ALL

        SELECT
          'artifact_key:' || sfa.submission_feature_artifact_id::text AS id,
          fp.display_name AS property,
          to_jsonb(a.object_key::text) AS value,
          bftp.sort
        FROM submission_feature_artifact sfa
        JOIN active_feature sf ON sf.submission_feature_id = sfa.submission_feature_id
        JOIN artifact a
          ON a.artifact_id = sfa.artifact_id
         AND a.artifact_status = 'uploaded'
        -- A feature-level artifact carries no property reference, so it is labelled with the one
        -- artifact-valued property its feature type has in the feature's own Blueprint; a type with
        -- none or several is not labelled. The assignment is matched at any lifecycle: a stored
        -- artifact keeps its label after the assignment is retired.
        JOIN submission_feature owner
          ON owner.submission_feature_id = sfa.submission_feature_id
        JOIN submission_upload su
          ON su.submission_upload_id = owner.submission_upload_id
        JOIN (
          SELECT
            bft.blueprint_id,
            bft.feature_type_id,
            MIN(bftp.blueprint_feature_type_property_id) AS blueprint_feature_type_property_id
          FROM blueprint_feature_type_property bftp
          JOIN blueprint_feature_type bft
            ON bft.blueprint_feature_type_id = bftp.blueprint_feature_type_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          JOIN feature_property_type fpt
            ON fpt.feature_property_type_id = fp.feature_property_type_id
           AND fpt.name = 'artifact_key'
          GROUP BY bft.blueprint_id, bft.feature_type_id
          HAVING COUNT(*) = 1
        ) artifact_bftp
          ON artifact_bftp.blueprint_id = su.blueprint_id
         AND artifact_bftp.feature_type_id = sf.feature_type_id
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = artifact_bftp.blueprint_feature_type_property_id
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
      ),
      labelled_property_rows AS (
        SELECT
          id,
          property,
          value,
          COALESCE(value->>'label', value #>> '{}') AS value_text,
          sort
        FROM property_rows
      ),
      filtered_property_rows AS (
        SELECT id, property, value, value_text, sort
        FROM labelled_property_rows
    `);

    if (normalizedSearch) {
      sqlStatement.append(SQL`
        WHERE (
          LOWER(property) LIKE ${`%${normalizedSearch}%`}
          OR LOWER(value_text) LIKE ${`%${normalizedSearch}%`}
        )
      `);
    }

    sqlStatement.append(`
      )
    `);

    return sqlStatement;
  }
}
