import { Knex } from 'knex';
import SQL, { SQLStatement } from 'sql-template-strings';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { CountResult } from '../models/count';
import {
  SubmissionFeatureLifecycle,
  SubmissionFeatureListFilters,
  SubmissionFeatureTableRow,
  SubmissionFeatureTypeCount,
  SubmissionUploadFeatureListFilters
} from '../models/submission';
import { SubmissionFeatureSubmissionId } from '../models/submission-feature';
import { ApiCursorPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import {
  applySearchFeatureOrder,
  applySearchQueryOptions,
  getSearchFeatureQueryOptions
} from './search-feature-pagination-sql';
import {
  buildSubmissionFeatureTerminalSubquery,
  isEffectivelySecured,
  isSubmissionFeatureCurrent,
  isSubmissionFeatureNotWithdrawn,
  isSubmissionFeaturePublished
} from './sql-fragments';
import { buildTypedPropertiesLateralJoinSql } from './submission-feature-property-sql';
import { SubmissionFeature, SubmissionFeatureRecord } from './submission-repository';

/**
 * Repository class for submission-feature specific queries.
 *
 * @export
 * @class SubmissionFeatureRepository
 * @extends {BaseRepository}
 */
export class SubmissionFeatureRepository extends BaseRepository {
  /**
   * Get any feature row owned by an upload for administrative review.
   *
   * Security is review-time security: the feature is secured when it or a parent within the same upload has an
   * enforcing assignment, matching the upload review search. Published closure is not used because pending
   * features have none.
   *
   * @param {number} submissionId ID of the submission that owns the upload.
   * @param {string} submissionUploadId UUID of the submission upload.
   * @param {number} submissionFeatureId ID of the feature to return.
   * @returns {Promise<SubmissionFeature>} The requested submission feature.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionUploadFeature(
    submissionId: number,
    submissionUploadId: string,
    submissionFeatureId: number
  ): Promise<SubmissionFeature> {
    const sqlStatement = SQL`
      SELECT
        sf.submission_feature_id,
        sf.uuid,
        sf.urn,
        sf.create_date,
        sf.submission_id,
        sf.feature_type_id,
        sf.source_id,
        sf.successor_submission_feature_id,
        terminal.terminal_submission_feature_id,
        ft.name AS feature_type_name,
        c.client_id AS contributor_name,
        cardinality(upload_security.security_reasons) > 0 AS secured,
        upload_security.security_reasons
      FROM submission_feature sf
      JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
      JOIN submission s ON s.submission_id = sf.submission_id
      JOIN contributor c ON c.contributor_id = s.contributor_id
    `;
    // The terminal fragment is raw, zero-placeholder SQL and must be appended as text.
    sqlStatement.append(
      `LEFT JOIN LATERAL ${buildSubmissionFeatureTerminalSubquery('sf.submission_feature_id')} terminal ON true`
    );
    sqlStatement.append(SQL`
      JOIN LATERAL (
        WITH RECURSIVE upload_ancestry AS (
          SELECT sf.submission_feature_id, sf.parent_submission_feature_id, ARRAY[sf.submission_feature_id] AS path

          UNION ALL

          SELECT
            parent.submission_feature_id,
            parent.parent_submission_feature_id,
            child.path || parent.submission_feature_id
          FROM upload_ancestry child
          JOIN submission_feature parent
            ON parent.submission_feature_id = child.parent_submission_feature_id
           AND parent.submission_upload_id = sf.submission_upload_id
          WHERE NOT parent.submission_feature_id = ANY(child.path)
        )
        SELECT COALESCE(ARRAY_AGG(DISTINCT sr.name ORDER BY sr.name), ARRAY[]::varchar[]) AS security_reasons
        FROM upload_ancestry ancestry
        JOIN submission_feature_security sfs ON sfs.submission_feature_id = ancestry.submission_feature_id
        JOIN security_rule sr ON sr.security_rule_id = sfs.security_rule_id AND sr.record_end_date IS NULL
        JOIN security_category sc ON sc.security_category_id = sr.security_category_id AND sc.record_end_date IS NULL
        WHERE sfs.record_effective_date <= now()
          AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
      ) upload_security ON true
      WHERE sf.submission_feature_id = ${submissionFeatureId}
        AND sf.submission_id = ${submissionId}
        AND sf.submission_upload_id = ${submissionUploadId}::uuid;
    `);

    const response = await this.connection.sql(sqlStatement, SubmissionFeature);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get submission upload feature record', [
        'SubmissionFeatureRepository->getSubmissionUploadFeature',
        `rowCount was ${response.rowCount}, expected rowCount === 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Count feature rows from an upload that have ever been published.
   *
   * Historical and superseded features remain included because prior publication permanently makes the
   * owning upload immutable.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<number>} Number of upload-owned features that have been published.
   * @memberof SubmissionFeatureRepository
   */
  async getActivatedSubmissionFeatureCountBySubmissionUploadId(submissionUploadId: string): Promise<number> {
    const response = await this.connection.sql(
      SQL`
        SELECT COUNT(*)::integer AS count
        FROM submission_feature
        WHERE submission_upload_id = ${submissionUploadId}::uuid
          AND record_effective_date IS NOT NULL;
      `,
      CountResult
    );

    return response.rows[0]?.count ?? 0;
  }

  /**
   * Count feature rows in a submission that have ever been published.
   *
   * Only features belonging to non-ended upload records are considered. Historical and superseded
   * features remain included so bulk upload mutations cannot reverse previously published state.
   *
   * @param {number} submissionId Submission identifier.
   * @returns {Promise<number>} Number of published features owned by non-ended submission uploads.
   * @memberof SubmissionFeatureRepository
   */
  async getActivatedSubmissionFeatureCountBySubmissionId(submissionId: number): Promise<number> {
    const response = await this.connection.sql(
      SQL`
        SELECT COUNT(*)::integer AS count
        FROM submission_feature sf
        JOIN submission_upload su
          ON su.submission_upload_id = sf.submission_upload_id
         AND su.record_end_date IS NULL
        WHERE sf.submission_id = ${submissionId}
          AND sf.record_effective_date IS NOT NULL;
      `,
      CountResult
    );

    return response.rows[0]?.count ?? 0;
  }

  /**
   * Get a submission feature record by uuid.
   *
   * @param {string} submissionUuid Submission feature UUID.
   * @returns {Promise<SubmissionFeatureRecord>} Current submission feature record matching the UUID.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeatureByUuid(submissionUuid: string): Promise<SubmissionFeatureRecord> {
    const sqlStatement = SQL`
      SELECT
        *
      FROM
        submission_feature
      WHERE
        uuid = ${submissionUuid}
    `;
    sqlStatement.append(` AND ${isSubmissionFeatureCurrent('submission_feature')};`);

    const response = await this.connection.sql(sqlStatement, SubmissionFeatureRecord);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get submission feature record', [
        'SubmissionFeatureRepository->getSubmissionFeatureByUuid',
        `rowCount was ${response.rowCount}, expected rowCount === 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get the ID of the submission that owns a published feature.
   *
   * Reads only the owning submission, for callers that do not need the security and successor metadata resolved by
   * `getSubmissionFeatureById`. Access to the feature is enforced by the route gate.
   *
   * @param {number} submissionFeatureId Submission feature ID.
   * @returns {Promise<SubmissionFeatureSubmissionId>} ID of the owning submission.
   * @throws {ApiExecuteSQLError} If the feature does not exist or has not been published.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionIdBySubmissionFeatureId(submissionFeatureId: number): Promise<SubmissionFeatureSubmissionId> {
    const sqlStatement = SQL`
      SELECT sf.submission_id
      FROM submission_feature sf
      WHERE sf.submission_feature_id = ${submissionFeatureId}
    `;
    // The lifecycle fragment is raw, zero-placeholder SQL and must be appended as text.
    sqlStatement.append(` AND ${isSubmissionFeaturePublished('sf')};`);

    const response = await this.connection.sql(sqlStatement, SubmissionFeatureSubmissionId);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get submission ID of submission feature', [
        'SubmissionFeatureRepository->getSubmissionIdBySubmissionFeatureId',
        `rowCount was ${response.rowCount}, expected rowCount === 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Build the point-read query of one submission feature's metadata, ending in an open `WHERE` for the caller's
   * predicates.
   *
   * Current security metadata comes from the optimized closure path. Because the closure contains only current
   * features, security metadata for any other feature uses a minimal walk of its immutable parent links. Only the
   * relationship graph is historical: security assignments are evaluated as they exist now. The recursive CTE is seeded
   * only for a specific non-current ID, so current point reads remain closure-backed and perform no parent traversal.
   * An unreviewed feature has no effective date, which makes the current predicate null, so the seed treats null as
   * not current. Bulk feature reads must never reuse this point-read query.
   *
   * @param {'JOIN LATERAL' | 'LEFT JOIN LATERAL'} terminalJoin `JOIN LATERAL` requires the feature to still resolve to a
   * current feature; `LEFT JOIN LATERAL` also reads features that do not, with a null terminal feature.
   * @returns {SQLStatement} The query up to and including `WHERE`.
   * @memberof SubmissionFeatureRepository
   */
  private _buildSubmissionFeatureSql(terminalJoin: 'JOIN LATERAL' | 'LEFT JOIN LATERAL'): SQLStatement {
    const terminalFeatureId = 'terminal.terminal_submission_feature_id';
    const sqlStatement = SQL`
      SELECT
        sf.submission_feature_id,
        sf.uuid,
        sf.urn,
        sf.create_date,
        sf.submission_id,
        sf.feature_type_id,
        sf.source_id,
        sf.successor_submission_feature_id,
        terminal.terminal_submission_feature_id,
        ft.name as feature_type_name,
        c.client_id as contributor_name,
    `;
    // The security fragments are raw, zero-placeholder SQL and must be appended as text: interpolating
    // them into a SQL`` tag would bind them as parameter values rather than splice them as SQL.
    sqlStatement.append(`
        CASE
          WHEN ${isSubmissionFeatureCurrent('sf')} THEN ${isEffectivelySecured(terminalFeatureId)}
          ELSE historical_security.secured
        END AS secured,
        CASE
          WHEN ${isSubmissionFeatureCurrent('sf')} THEN COALESCE((
            SELECT ARRAY_REMOVE(ARRAY_AGG(DISTINCT sr.name ORDER BY sr.name), NULL)
            FROM submission_feature_closure c
            JOIN submission_feature_security sfs ON sfs.submission_feature_id = c.target_submission_feature_id
            JOIN security_rule sr ON sr.security_rule_id = sfs.security_rule_id
            WHERE c.source_submission_feature_id = ${terminalFeatureId}
              AND c.is_ancestor = true
              AND sfs.record_effective_date <= now()
              AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
          ), ARRAY[]::varchar[])
          ELSE historical_security.security_reasons
        END AS security_reasons
      FROM
        submission_feature sf
      JOIN
        feature_type ft ON ft.feature_type_id = sf.feature_type_id
      JOIN
        submission s ON s.submission_id = sf.submission_id
      JOIN
        contributor c ON c.contributor_id = s.contributor_id
      ${terminalJoin}
        ${buildSubmissionFeatureTerminalSubquery('sf.submission_feature_id')} terminal ON true
      JOIN LATERAL (
        WITH RECURSIVE historical_ancestry AS (
          SELECT
            historical.submission_feature_id,
            historical.submission_id,
            historical.parent_submission_feature_id,
            ARRAY[historical.submission_feature_id]::integer[] AS path
          FROM submission_feature historical
          WHERE historical.submission_feature_id = sf.submission_feature_id
            AND NOT COALESCE((${isSubmissionFeatureCurrent('sf')}), false)

          UNION ALL

          SELECT
            parent.submission_feature_id,
            parent.submission_id,
            parent.parent_submission_feature_id,
            child.path || parent.submission_feature_id
          FROM historical_ancestry child
          JOIN submission_feature parent
            ON parent.submission_feature_id = child.parent_submission_feature_id
           AND parent.submission_id = child.submission_id
          WHERE NOT parent.submission_feature_id = ANY(child.path)
        ),
        enforcing_security AS (
          SELECT DISTINCT sr.name
          FROM historical_ancestry ancestry
          JOIN submission_feature_security sfs
            ON sfs.submission_feature_id = ancestry.submission_feature_id
          JOIN security_rule sr ON sr.security_rule_id = sfs.security_rule_id
          WHERE sfs.record_effective_date <= now()
            AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
        )
        SELECT
          EXISTS (SELECT 1 FROM enforcing_security) AS secured,
          COALESCE(
            (SELECT ARRAY_AGG(name ORDER BY name) FROM enforcing_security),
            ARRAY[]::varchar[]
          ) AS security_reasons
      ) historical_security ON true
      WHERE`);

    return sqlStatement;
  }

  /**
   * Get a published submission feature by ID.
   *
   * Returns metadata for the exact requested feature. Current means published, not ended, and without a successor.
   * The terminal join ensures the feature still resolves to a current feature; authorization itself is enforced by the
   * route gate. See `_buildSubmissionFeatureSql` for how security metadata is read.
   *
   * @param {number} submissionFeatureId Submission feature ID.
   * @returns {Promise<SubmissionFeature>} Published submission feature.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeatureById(submissionFeatureId: number): Promise<SubmissionFeature> {
    const sqlStatement = this._buildSubmissionFeatureSql('JOIN LATERAL');
    sqlStatement.append(SQL` sf.submission_feature_id = ${submissionFeatureId}`);
    sqlStatement.append(` AND ${isSubmissionFeaturePublished('sf')};`);

    const response = await this.connection.sql(sqlStatement, SubmissionFeature);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get submission feature record', [
        'SubmissionFeatureRepository->getSubmissionFeatureById',
        `rowCount was ${response.rowCount}, expected rowCount === 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get a submission's feature by ID at any lifecycle stage: unreviewed, current or superseded.
   *
   * Serves the submission's own feature routes. Unlike `getSubmissionFeatureById`, the feature need not be published or
   * still resolve to a current feature, in which case `terminal_submission_feature_id` is null. A superseded feature
   * carries its `successor_submission_feature_id`. Unreviewed features of a deleted upload are not found.
   * Authorization is enforced by the caller.
   *
   * @param {number} submissionId Submission the feature must belong to.
   * @param {number} submissionFeatureId Submission feature ID.
   * @returns {Promise<SubmissionFeature>} The submission feature.
   * @throws {ApiNotFoundError} If the submission has no feature with the ID.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeatureBySubmissionId(
    submissionId: number,
    submissionFeatureId: number
  ): Promise<SubmissionFeature> {
    const sqlStatement = this._buildSubmissionFeatureSql('LEFT JOIN LATERAL');
    sqlStatement.append(SQL` sf.submission_feature_id = ${submissionFeatureId} AND sf.submission_id = ${submissionId}`);
    sqlStatement.append(` AND ${isSubmissionFeatureNotWithdrawn('sf')};`);

    const response = await this.connection.sql(sqlStatement, SubmissionFeature);

    if (response.rowCount !== 1) {
      throw new ApiNotFoundError('Submission feature not found', [
        'SubmissionFeatureRepository->getSubmissionFeatureBySubmissionId',
        `submission_feature_id ${submissionFeatureId} does not belong to submission_id ${submissionId}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Build the query for a submission's features, as the `sf` rows callers filter, order and page.
   *
   * Applies no security or lifecycle predicate: the routes authorize the caller for the whole submission, and callers
   * add the lifecycle they need.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {number} submissionId Submission whose features are returned.
   * @returns {Knex.QueryBuilder} Unexecuted query over `submission_feature`, with nothing selected.
   * @memberof SubmissionFeatureRepository
   */
  private _getSubmissionFeaturesBaseQuery(knex: Knex, submissionId: number) {
    return knex('submission_feature as sf')
      .join('feature_type as ft', 'ft.feature_type_id', 'sf.feature_type_id')
      .where('sf.submission_id', submissionId);
  }

  /**
   * Build the query for a submission's published features in a lifecycle.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {number} submissionId Submission whose features are returned.
   * @param {SubmissionFeatureLifecycle} lifecycle Lifecycle of the published features returned.
   * @returns {Knex.QueryBuilder} Unexecuted query for the published features, with nothing selected.
   * @memberof SubmissionFeatureRepository
   */
  private _getPublishedSubmissionFeaturesBaseQuery(
    knex: Knex,
    submissionId: number,
    lifecycle: SubmissionFeatureLifecycle
  ) {
    const baseQuery = this._getSubmissionFeaturesBaseQuery(knex, submissionId).whereRaw(
      isSubmissionFeaturePublished('sf')
    );

    if (lifecycle === 'current') {
      baseQuery.whereRaw(isSubmissionFeatureCurrent('sf'));
    }

    if (lifecycle === 'superseded') {
      baseQuery.whereRaw(`NOT (${isSubmissionFeatureCurrent('sf')})`);
    }

    return baseQuery;
  }

  /**
   * Build the query for one cursor page of features with their indexed property values.
   *
   * The page is selected before anything is hydrated, so properties and security are read only for its rows. A row's
   * security matches its feature page: the published closure for a current feature, and the stored parent chain within
   * the submission for any other. References to unpublished features are included, as they are on the feature page.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {Knex.QueryBuilder} baseQuery Query over `sf` for the features paged.
   * @param {ApiCursorPaginationOptions} pagination Cursor ordering, boundary and number of rows read.
   * @returns {Knex.QueryBuilder} Query for the page, in display order.
   * @memberof SubmissionFeatureRepository
   */
  private _getFeatureTablePageQuery(knex: Knex, baseQuery: Knex.QueryBuilder, pagination: ApiCursorPaginationOptions) {
    const options = getSearchFeatureQueryOptions(pagination);
    const pageQuery = baseQuery.select(
      'sf.submission_id',
      'sf.submission_feature_id',
      'sf.parent_submission_feature_id',
      'sf.uuid',
      'sf.feature_type_id',
      'ft.name as feature_type_name',
      'sf.create_date',
      knex.raw(`COALESCE(${isSubmissionFeatureCurrent('sf')}, false) AS is_current`)
    );
    applySearchQueryOptions(pageQuery, 'sf', options);

    const propertiesJoin = buildTypedPropertiesLateralJoinSql('page', knex.raw('TRUE'));
    const query = knex
      .from(pageQuery.as('page'))
      .select(
        'page.submission_id',
        'page.submission_feature_id',
        knex.raw('page.uuid::text AS uuid'),
        'page.feature_type_id',
        'page.feature_type_name',
        knex.raw(`COALESCE(typed_properties.properties, '{}'::jsonb) AS properties`),
        knex.raw(`CASE
          WHEN page.is_current THEN ${isEffectivelySecured('page.submission_feature_id')}
          ELSE EXISTS (
            WITH RECURSIVE ancestry AS (
              SELECT page.submission_feature_id, page.parent_submission_feature_id
              UNION
              SELECT parent.submission_feature_id, parent.parent_submission_feature_id
              FROM ancestry child
              JOIN submission_feature parent
                ON parent.submission_feature_id = child.parent_submission_feature_id
               AND parent.submission_id = page.submission_id
            )
            SELECT 1
            FROM ancestry
            JOIN submission_feature_security sfs ON sfs.submission_feature_id = ancestry.submission_feature_id
            WHERE sfs.record_effective_date <= now()
              AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
          )
        END AS is_secured`),
        'page.create_date'
      )
      .joinRaw('?', [propertiesJoin]);

    return applySearchFeatureOrder(query, 'page', options);
  }

  /**
   * Build the query for the feature types of a feature list and the number of features of each, ordered by name.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {Knex.QueryBuilder} baseQuery Query over `sf` for the features counted.
   * @returns {Knex.QueryBuilder} Query for the feature types.
   * @memberof SubmissionFeatureRepository
   */
  private _getFeatureTypeCountsQuery(knex: Knex, baseQuery: Knex.QueryBuilder) {
    return baseQuery
      .select('ft.name as feature_type_name', knex.raw('count(*)::integer AS count'))
      .groupBy('ft.name')
      .orderBy('ft.name');
  }

  /**
   * Get one cursor page of a submission's published features of one type in a lifecycle.
   *
   * @param {number} submissionId ID of the submission whose features should be returned.
   * @param {SubmissionFeatureListFilters} filters Lifecycle and feature type of the published features returned.
   * @param {ApiCursorPaginationOptions} pagination Cursor ordering, boundary and number of rows read.
   * @returns {Promise<SubmissionFeatureTableRow[]>} The matching features, in display order.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeatures(
    submissionId: number,
    filters: SubmissionFeatureListFilters,
    pagination: ApiCursorPaginationOptions
  ): Promise<SubmissionFeatureTableRow[]> {
    const knex = getKnex();

    const baseQuery = this._getPublishedSubmissionFeaturesBaseQuery(knex, submissionId, filters.lifecycle).where(
      'ft.name',
      filters.featureTypeName
    );
    const query = this._getFeatureTablePageQuery(knex, baseQuery, pagination);

    const response = await this.connection.knex(query, SubmissionFeatureTableRow);

    return response.rows;
  }

  /**
   * List the feature types of a submission's published features in a lifecycle, with the number of features of each.
   *
   * @param {number} submissionId Submission whose feature types are returned.
   * @param {SubmissionFeatureLifecycle} lifecycle Lifecycle of the published features considered.
   * @returns {Promise<SubmissionFeatureTypeCount[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeatureTypes(
    submissionId: number,
    lifecycle: SubmissionFeatureLifecycle
  ): Promise<SubmissionFeatureTypeCount[]> {
    const knex = getKnex();

    const baseQuery = this._getPublishedSubmissionFeaturesBaseQuery(knex, submissionId, lifecycle);
    const query = this._getFeatureTypeCountsQuery(knex, baseQuery);

    const response = await this.connection.knex(query, SubmissionFeatureTypeCount);

    return response.rows;
  }

  /**
   * Get one cursor page of an upload's features of one type, at any lifecycle stage.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are returned.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type and reconciliation outcome of the features returned.
   * @param {ApiCursorPaginationOptions} pagination Cursor ordering, boundary and number of rows read.
   * @returns {Promise<SubmissionFeatureTableRow[]>} The upload's matching features, in display order.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionUploadFeatures(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters,
    pagination: ApiCursorPaginationOptions
  ): Promise<SubmissionFeatureTableRow[]> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionFeaturesBaseQuery(knex, submissionId)
      .where('sf.submission_upload_id', submissionUploadId)
      .where('ft.name', filters.featureTypeName);

    if (filters.reconciliation !== undefined) {
      baseQuery.where('sf.reconciliation', filters.reconciliation);
    }

    const query = this._getFeatureTablePageQuery(knex, baseQuery, pagination);

    const response = await this.connection.knex(query, SubmissionFeatureTableRow);

    return response.rows;
  }

  /**
   * List the feature types of an upload's features at any lifecycle stage, with the number of features of each.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose feature types are returned.
   * @returns {Promise<SubmissionFeatureTypeCount[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionUploadFeatureTypes(
    submissionId: number,
    submissionUploadId: string
  ): Promise<SubmissionFeatureTypeCount[]> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionFeaturesBaseQuery(knex, submissionId).where(
      'sf.submission_upload_id',
      submissionUploadId
    );
    const query = this._getFeatureTypeCountsQuery(knex, baseQuery);

    const response = await this.connection.knex(query, SubmissionFeatureTypeCount);

    return response.rows;
  }
}
