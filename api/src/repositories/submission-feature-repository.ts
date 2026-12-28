import { Knex } from 'knex';
import SQL, { SQLStatement } from 'sql-template-strings';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { CountResult } from '../models/count';
import {
  SubmissionFeatureForReview,
  SubmissionFeatureListFilters,
  SubmissionFeatureTypeName,
  SubmissionUploadFeatureListFilters
} from '../models/submission';
import { SubmissionFeatureSubmissionId } from '../models/submission-feature';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import {
  buildActiveSecurityCoverageQuery,
  buildSubmissionFeatureTerminalSubquery,
  isEffectivelySecured,
  isSecurityAssignmentActive,
  isSubmissionFeatureCurrent,
  isSubmissionFeatureNotWithdrawn,
  isSubmissionFeaturePublished
} from './sql-fragments';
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
    // The active-date fragment is raw, zero-placeholder SQL and must be appended as text. Each feature on the walk is
    // looked up in the active assignment rows of the upload: a few stored bitmaps per walked feature, on a point read.
    sqlStatement.append(`
      JOIN LATERAL (
        WITH RECURSIVE upload_ancestry AS (
          SELECT
            sf.submission_feature_id,
            sf.submission_upload_id,
            sf.parent_submission_feature_id,
            ARRAY[sf.submission_feature_id] AS path

          UNION ALL

          SELECT
            parent.submission_feature_id,
            parent.submission_upload_id,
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
        JOIN submission_upload_security_assignment assignment
          ON assignment.submission_upload_id = ancestry.submission_upload_id
         AND ${isSecurityAssignmentActive('assignment')}
         AND rb_contains(assignment.assigned_feature_ids, ancestry.submission_feature_id)
        JOIN security_rule sr ON sr.security_rule_id = assignment.security_rule_id AND sr.record_end_date IS NULL
        JOIN security_category sc ON sc.security_category_id = sr.security_category_id AND sc.record_end_date IS NULL
      ) upload_security ON true`);
    sqlStatement.append(SQL`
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
   * Find the name of a submission feature's type, at any lifecycle stage.
   *
   * A feature's type is set when the feature is created and never changes, so a feature that is no longer current
   * still answers. The id is the text of a policy statement's URN part, cast to an integer as the `security_scope`
   * URN validation trigger casts it.
   *
   * @param {string} submissionFeatureId - Submission feature ID, as a URN part's text.
   * @return {Promise<SubmissionFeatureTypeName | null>} The feature's type name, or null when no feature has the id.
   * @memberof SubmissionFeatureRepository
   */
  async findSubmissionFeatureTypeName(submissionFeatureId: string): Promise<SubmissionFeatureTypeName | null> {
    const sqlStatement = SQL`
      SELECT ft.name AS feature_type_name
      FROM submission_feature sf
      JOIN feature_type ft
        ON ft.feature_type_id = sf.feature_type_id
      WHERE sf.submission_feature_id = ${submissionFeatureId}::integer;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionFeatureTypeName);

    return response.rows[0] ?? null;
  }

  /**
   * Build the point-read query of one submission feature's metadata, ending in an open `WHERE` for the caller's
   * predicates.
   *
   * Whether a current feature is secured comes from the active security coverage, which the statement declares as
   * the `active_security_coverage` CTE. Its `security_reasons` are the rules of the active assignment rows whose
   * coverage holds it. Only the rows of the feature's own submission are tested: a point read over a submission's few
   * rows, which is why the stored bitmaps are probed directly here. That is every row that can hold the feature
   * because a feature's ancestors are in its own submission (ingestion resolves a parent within the submission,
   * `FeatureIngestionRepository.updateSubmissionFeatureParentsBySubmissionUploadId`), which the coverage recompute
   * (`SubmissionFeatureSecurityRepository.updateSecurityCoverage`) and the historical walk below also rely on.
   * Because coverage and the closure contain only current
   * features, security metadata for any other feature uses a minimal walk of its immutable parent links. Only the
   * relationship graph is historical: security assignments are evaluated as they exist now. Each feature on the walk
   * is looked up in the active assignment rows of its own upload (a historical parent can sit in another upload of
   * the submission), in `assigned_feature_ids`, which keeps a feature after it is superseded. A feature is only ever
   * in a bitmap of its own upload (every assignment writer selects within one upload), so those are all the rows
   * that can name it; a few stored bitmaps are probed per walked feature, on this point read only. The recursive CTE is seeded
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
    // `secured` reads active_security_coverage for a current feature, whoever the caller is.
    const sqlStatement = SQL`
      WITH active_security_coverage AS MATERIALIZED (`;
    sqlStatement.append(buildActiveSecurityCoverageQuery(getKnex()).toQuery());
    sqlStatement.append(SQL`)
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
    `);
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
            FROM submission_upload reason_upload
            JOIN submission_upload_security_assignment reason_assignment
              ON reason_assignment.submission_upload_id = reason_upload.submission_upload_id
            JOIN security_rule sr ON sr.security_rule_id = reason_assignment.security_rule_id
            WHERE reason_upload.submission_id = sf.submission_id
              AND ${isSecurityAssignmentActive('reason_assignment')}
              AND rb_contains(reason_assignment.coverage_feature_ids, ${terminalFeatureId})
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
            historical.submission_upload_id,
            historical.parent_submission_feature_id,
            ARRAY[historical.submission_feature_id]::integer[] AS path
          FROM submission_feature historical
          WHERE historical.submission_feature_id = sf.submission_feature_id
            AND NOT COALESCE((${isSubmissionFeatureCurrent('sf')}), false)

          UNION ALL

          SELECT
            parent.submission_feature_id,
            parent.submission_id,
            parent.submission_upload_id,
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
          JOIN submission_upload_security_assignment assignment
            ON assignment.submission_upload_id = ancestry.submission_upload_id
           AND ${isSecurityAssignmentActive('assignment')}
           AND rb_contains(assignment.assigned_feature_ids, ancestry.submission_feature_id)
          JOIN security_rule sr ON sr.security_rule_id = assignment.security_rule_id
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
   * Build the query for a submission's features.
   *
   * Applies no security or lifecycle predicate: the submission routes authorize the caller for the whole submission, and
   * callers add the lifecycle they need.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {number} submissionId Submission whose features are returned.
   * @param {string | undefined} featureTypeName Name of the only feature type returned, or undefined for every type.
   * @returns {Knex.QueryBuilder} Unexecuted query over `submission_feature`, selecting the feature's identifiers and type.
   * @memberof SubmissionFeatureRepository
   */
  private _getSubmissionFeatureRowsQuery(knex: Knex, submissionId: number, featureTypeName: string | undefined) {
    const rowsQuery = knex('submission_feature')
      .select(
        'submission_feature.submission_id',
        'submission_feature.submission_feature_id',
        'submission_feature.feature_type_id',
        knex.raw('feature_type.name AS feature_type_name')
      )
      .join('feature_type', 'feature_type.feature_type_id', 'submission_feature.feature_type_id')
      .where('submission_feature.submission_id', submissionId);

    if (featureTypeName !== undefined) {
      rowsQuery.where('feature_type.name', featureTypeName);
    }

    return rowsQuery;
  }

  /**
   * Build the query for the distinct feature types of a feature list, ordered by name.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {Knex.QueryBuilder} featuresQuery Query for the features whose types are returned.
   * @returns {Knex.QueryBuilder} Query for the feature type names.
   * @memberof SubmissionFeatureRepository
   */
  private _getFeatureTypeNamesQuery(knex: Knex, featuresQuery: Knex.QueryBuilder) {
    return knex.from(featuresQuery.as('sf_base')).distinct('feature_type_name').orderBy('feature_type_name');
  }

  /**
   * Build the query for a submission's published features in a lifecycle.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {number} submissionId Submission whose features are returned.
   * @param {SubmissionFeatureListFilters} filters Lifecycle and feature type of the published features returned.
   * @returns {Knex.QueryBuilder} Query for the submission's published features in the requested lifecycle.
   * @memberof SubmissionFeatureRepository
   */
  private _getSubmissionFeaturesBaseQuery(knex: Knex, submissionId: number, filters: SubmissionFeatureListFilters) {
    const baseQuery = this._getSubmissionFeatureRowsQuery(knex, submissionId, filters.featureTypeName).whereRaw(
      isSubmissionFeaturePublished('submission_feature')
    );

    if (filters.lifecycle === 'current') {
      baseQuery.whereRaw(isSubmissionFeatureCurrent('submission_feature'));
    }

    if (filters.lifecycle === 'superseded') {
      baseQuery.whereRaw(`NOT (${isSubmissionFeatureCurrent('submission_feature')})`);
    }

    return baseQuery;
  }

  /**
   * Build the query for an upload's features, at any lifecycle stage.
   *
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are returned.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type of the features returned.
   * @returns {Knex.QueryBuilder} Query for the upload's features.
   * @memberof SubmissionFeatureRepository
   */
  private _getSubmissionUploadFeaturesBaseQuery(
    knex: Knex,
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters
  ) {
    return this._getSubmissionFeatureRowsQuery(knex, submissionId, filters.featureTypeName).where(
      'submission_feature.submission_upload_id',
      submissionUploadId
    );
  }

  /**
   * Get one page of a submission's published features in a lifecycle.
   *
   * @param {number} submissionId ID of the submission whose features should be returned.
   * @param {SubmissionFeatureListFilters} filters Lifecycle and feature type of the published features returned.
   * @param {ApiPaginationOptions} [pagination] Optional pagination and sorting options.
   * @returns {Promise<SubmissionFeatureForReview[]>} The page of matching features.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeatures(
    submissionId: number,
    filters: SubmissionFeatureListFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SubmissionFeatureForReview[]> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionFeaturesBaseQuery(knex, submissionId, filters);

    this.applyPagination(baseQuery, pagination);
    // Requested sorts can tie, so the unique ID keeps pages deterministic.
    baseQuery.orderBy('submission_feature_id');

    const response = await this.connection.knex(baseQuery, SubmissionFeatureForReview);

    return response.rows;
  }

  /**
   * Count a submission's published features in a lifecycle.
   *
   * @param {number} submissionId ID of the submission whose features should be counted.
   * @param {SubmissionFeatureListFilters} filters Lifecycle and feature type of the published features counted.
   * @returns {Promise<number>} Number of matching features.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeaturesCount(submissionId: number, filters: SubmissionFeatureListFilters): Promise<number> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionFeaturesBaseQuery(knex, submissionId, filters);
    const countQuery = knex.from(baseQuery.as('sf_base')).select(knex.raw('count(*)::integer as count'));

    const response = await this.connection.knex(countQuery, CountResult);

    return response.rows[0].count;
  }

  /**
   * List the feature types of a submission's published features in a lifecycle.
   *
   * @param {number} submissionId Submission whose feature types are returned.
   * @param {SubmissionFeatureListFilters} filters Lifecycle of the published features considered.
   * @returns {Promise<SubmissionFeatureTypeName[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionFeatureTypes(
    submissionId: number,
    filters: SubmissionFeatureListFilters
  ): Promise<SubmissionFeatureTypeName[]> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionFeaturesBaseQuery(knex, submissionId, filters);
    const featureTypesQuery = this._getFeatureTypeNamesQuery(knex, baseQuery);

    const response = await this.connection.knex(featureTypesQuery, SubmissionFeatureTypeName);

    return response.rows;
  }

  /**
   * Get one page of an upload's features, at any lifecycle stage.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are returned.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type of the features returned.
   * @param {ApiPaginationOptions} [pagination] Optional pagination and sorting options.
   * @returns {Promise<SubmissionFeatureForReview[]>} The page of the upload's features.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionUploadFeatures(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SubmissionFeatureForReview[]> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionUploadFeaturesBaseQuery(knex, submissionId, submissionUploadId, filters);

    this.applyPagination(baseQuery, pagination);
    // Requested sorts can tie, so the unique ID keeps pages deterministic.
    baseQuery.orderBy('submission_feature_id');

    const response = await this.connection.knex(baseQuery, SubmissionFeatureForReview);

    return response.rows;
  }

  /**
   * Count an upload's features, at any lifecycle stage.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are counted.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type of the features counted.
   * @returns {Promise<number>} Number of the upload's features.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionUploadFeaturesCount(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters
  ): Promise<number> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionUploadFeaturesBaseQuery(knex, submissionId, submissionUploadId, filters);
    const countQuery = knex.from(baseQuery.as('sf_base')).select(knex.raw('count(*)::integer as count'));

    const response = await this.connection.knex(countQuery, CountResult);

    return response.rows[0].count;
  }

  /**
   * List the feature types of an upload's features, at any lifecycle stage.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose feature types are returned.
   * @returns {Promise<SubmissionFeatureTypeName[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureRepository
   */
  async getSubmissionUploadFeatureTypes(
    submissionId: number,
    submissionUploadId: string
  ): Promise<SubmissionFeatureTypeName[]> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionUploadFeaturesBaseQuery(knex, submissionId, submissionUploadId, {});
    const featureTypesQuery = this._getFeatureTypeNamesQuery(knex, baseQuery);

    const response = await this.connection.knex(featureTypesQuery, SubmissionFeatureTypeName);

    return response.rows;
  }
}
