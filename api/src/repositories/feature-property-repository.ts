import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { BlueprintCompositionOption } from '../models/blueprint-composition';
import { CountResult } from '../models/count';
import {
  CreateFeatureProperty,
  ExpressionPredicatePropertyMetadata,
  FeatureProperty,
  SearchFeatureProperty,
  UpdateFeatureProperty
} from '../models/feature-property';
import { FeaturePropertyFilters } from '../services/feature-property-service.interface';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';

/**
 * A repository class for accessing feature property data.
 *
 * @export
 * @class FeaturePropertyRepository
 * @extends {BaseRepository}
 */
export class FeaturePropertyRepository extends BaseRepository {
  /**
   * List distinct property definitions actually used by one feature type in an upload.
   * Includes historical feature rows and all reconciliation outcomes. Values stay in SQL;
   * the result is bounded by the feature type's property definitions.
   * @param {number} submissionId Owning submission.
   * @param {string} submissionUploadId Reviewed upload.
   * @param {string} featureType Canonical feature type name.
   * @returns {Promise<FeatureProperty[]>} Unique definitions ordered by display name.
   */
  async getSubmissionUploadFeatureTypeProperties(
    submissionId: number,
    submissionUploadId: string,
    featureType: string
  ): Promise<FeatureProperty[]> {
    const query = SQL`
      WITH upload_features AS (
        SELECT sf.submission_feature_id
        FROM submission_feature sf
        JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
        WHERE sf.submission_id = ${submissionId}
          AND sf.submission_upload_id = ${submissionUploadId}::uuid
          AND ft.name = ${featureType}
      ), property_assignments AS (
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_string p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_paragraph p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_number p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_boolean p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_timestamp p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_code p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_taxon p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_geometry p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_feature p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
        UNION
        SELECT p.blueprint_feature_type_property_id
        FROM submission_feature_property_artifact p
        JOIN upload_features sf ON sf.submission_feature_id = p.submission_feature_id
      )
      SELECT DISTINCT fp.feature_property_id, fp.feature_property_type_id,
        fp.name, fp.display_name, fp.description, fpt.name AS type_name, fp.calculated_value
      FROM property_assignments used
      JOIN blueprint_feature_type_property bftp
        ON bftp.blueprint_feature_type_property_id = used.blueprint_feature_type_property_id
      JOIN feature_property fp ON fp.feature_property_id = bftp.feature_property_id
      JOIN feature_property_type fpt ON fpt.feature_property_type_id = fp.feature_property_type_id
      ORDER BY fp.display_name, fp.name, fp.feature_property_id;
    `;
    const response = await this.connection.sql(query, FeatureProperty);
    return response.rows;
  }

  /**
   * Build the base SELECT query that joins feature_property_type for type_name.
   *
   * @returns {Knex.QueryBuilder}
   * @private
   * @memberof FeaturePropertyRepository
   */
  private baseQuery(): Knex.QueryBuilder {
    const knex = getKnex();
    return knex
      .from('feature_property as fp')
      .innerJoin('feature_property_type as fpt', function () {
        this.on('fpt.feature_property_type_id', '=', 'fp.feature_property_type_id').andOnNull('fpt.record_end_date');
      })
      .select([
        'fp.feature_property_id',
        'fp.feature_property_type_id',
        'fp.name',
        'fp.display_name',
        'fp.description',
        knex.ref('fpt.name').as('type_name'),
        'fp.calculated_value',
        'fp.record_effective_date',
        'fp.record_end_date'
      ]);
  }

  /**
   * Get a single active feature property type record by ID.
   *
   * @param {number} featurePropertyTypeId - The ID of the feature property type to retrieve.
   * @return {Promise<{ feature_property_type_id: number }>} The active feature property type record.
   * @throws {ApiNotFoundError} If no active feature property type exists for the given ID.
   * @throws {ApiExecuteSQLError} If an unexpected row count is returned.
   * @memberof FeaturePropertyRepository
   */
  async getFeaturePropertyTypeById(featurePropertyTypeId: number): Promise<{ feature_property_type_id: number }> {
    const knex = getKnex();
    const query = knex
      .from('feature_property_type')
      .select('feature_property_type_id')
      .whereNull('record_end_date')
      .where('feature_property_type_id', featurePropertyTypeId);

    const response = await this.connection.knex(query);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Feature property type not found', [
        'FeaturePropertyRepository->getFeaturePropertyTypeById',
        { featurePropertyTypeId }
      ]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'FeaturePropertyRepository->getFeaturePropertyTypeById',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Insert a new feature property record.
   *
   * @param {CreateFeatureProperty} data - The data for the feature property to insert.
   * @return {Promise<number>} The new feature_property_id.
   * @throws {ApiExecuteSQLError} If the insert does not affect exactly one row.
   * @memberof FeaturePropertyRepository
   */
  async insertFeatureProperty(data: CreateFeatureProperty): Promise<number> {
    const knex = getKnex();
    const query = knex
      .table('feature_property')
      .insert({
        feature_property_type_id: data.feature_property_type_id,
        name: data.name,
        display_name: data.display_name,
        description: data.description ?? null,
        calculated_value: data.calculated_value ?? false
      })
      .returning(['feature_property_id']);

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert feature property', [
        'FeaturePropertyRepository->insertFeatureProperty',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0].feature_property_id;
  }

  /**
   * Get a single active feature property by ID.
   *
   * @param {number} featurePropertyId - The ID of the feature property to retrieve.
   * @return {Promise<FeatureProperty>} The feature property record.
   * @throws {ApiNotFoundError} If no active feature property exists for the id.
   * @throws {ApiExecuteSQLError} If an unexpected row count is returned.
   * @memberof FeaturePropertyRepository
   */
  async getFeatureProperty(featurePropertyId: number): Promise<FeatureProperty> {
    const query = this.baseQuery().whereNull('fp.record_end_date').where('fp.feature_property_id', featurePropertyId);

    const response = await this.connection.knex(query, FeatureProperty);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Feature property not found', [
        'FeaturePropertyRepository->getFeatureProperty',
        { featurePropertyId }
      ]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'FeaturePropertyRepository->getFeatureProperty',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get active and retired feature properties with optional search and pagination.
   *
   * @param {FeaturePropertyFilters} [filters] - Optional filter set.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination options.
   * @return {Promise<FeatureProperty[]>}
   * @memberof FeaturePropertyRepository
   */
  async getFeatureProperties(
    filters?: FeaturePropertyFilters,
    pagination?: ApiPaginationOptions
  ): Promise<FeatureProperty[]> {
    const query = this.applyFilters(this.baseQuery(), filters);

    if (pagination?.sort && pagination.order) {
      this.applyPagination(query, pagination);
    } else {
      query.orderBy('fp.name', 'asc');
      this.applyPagination(query, pagination);
    }
    query.orderBy('fp.feature_property_id', 'asc');

    const response = await this.connection.knex(query, FeatureProperty);

    return response.rows;
  }

  /**
   * Get count of active and retired feature properties matching optional filters.
   *
   * @param {FeaturePropertyFilters} [filters] - Optional filter set.
   * @return {Promise<number>}
   * @memberof FeaturePropertyRepository
   */
  async getFeaturePropertiesCount(filters?: FeaturePropertyFilters): Promise<number> {
    const knex = getKnex();
    const baseQuery = this.applyFilters(knex.from('feature_property as fp'), filters);

    const countQuery = baseQuery.clone().select(knex.raw('coalesce(count(*), 0)::integer as count')).first();
    const countResult = await this.connection.knex(countQuery, CountResult);
    return countResult.rows[0].count;
  }

  /**
   * Update descriptive metadata on an active or retired feature property record.
   *
   * @param {number} featurePropertyId - The ID of the feature property to update.
   * @param {UpdateFeatureProperty} data - The data to update.
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} If the update does not affect exactly one row.
   * @memberof FeaturePropertyRepository
   */
  async updateFeatureProperty(featurePropertyId: number, data: UpdateFeatureProperty): Promise<void> {
    const knex = getKnex();
    const query = knex
      .table('feature_property')
      .update({
        display_name: data.display_name,
        description: data.description
      })
      .where('feature_property_id', featurePropertyId);

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update feature property', [
        'FeaturePropertyRepository->updateFeatureProperty',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Soft delete a feature property record by ID.
   *
   * @param {number} featurePropertyId - The ID of the feature property to delete.
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} If the delete does not affect exactly one row.
   * @memberof FeaturePropertyRepository
   */
  async deleteFeatureProperty(featurePropertyId: number): Promise<void> {
    const knex = getKnex();
    const query = knex
      .table('feature_property')
      .update({ record_end_date: knex.raw('COALESCE(record_end_date, CURRENT_DATE)') })
      .where('feature_property_id', featurePropertyId)
      .returning(['feature_property_id']);

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to delete feature property', [
        'FeaturePropertyRepository->deleteFeatureProperty',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Apply feature property list filters to the provided query.
   *
   * @param {Knex.QueryBuilder} query - Base query to filter.
   * @param {FeaturePropertyFilters} [filters] - Optional filter set.
   * @return {Knex.QueryBuilder} Filtered query.
   * @private
   * @memberof FeaturePropertyRepository
   */
  private applyFilters(query: Knex.QueryBuilder, filters?: FeaturePropertyFilters): Knex.QueryBuilder {
    if (!filters) {
      return query;
    }

    if (filters.search) {
      query.whereILike('fp.name', `%${filters.search}%`);
    }

    return query;
  }

  /**
   * Get the property metadata a predicate is validated and typed against.
   *
   * Without an assignment, the property is resolved on its own. With one, the assignment must carry the
   * property; it is accepted at any lifecycle, since a predicate may target values stored under a
   * Blueprint version that has since been superseded. Retired property definitions remain valid for reads.
   *
   * @param {number} featurePropertyId - Shared feature property identifier.
   * @param {number | null} blueprintFeatureTypePropertyId - Optional Blueprint assignment the predicate narrows to.
   * @return {Promise<ExpressionPredicatePropertyMetadata>} Resolved metadata.
   * @throws {ApiNotFoundError} If no matching property, or no such assignment of it, exists.
   * @throws {ApiExecuteSQLError} If an unexpected row count is returned.
   * @memberof FeaturePropertyRepository
   */
  async getExpressionPredicatePropertyMetadata(
    featurePropertyId: number,
    blueprintFeatureTypePropertyId: number | null
  ): Promise<ExpressionPredicatePropertyMetadata> {
    const sqlStatement =
      blueprintFeatureTypePropertyId === null
        ? SQL`
            SELECT
              fp.feature_property_id,
              NULL::integer as blueprint_feature_type_property_id,
              fpt.feature_property_type_id,
              fpt.name as feature_property_type_name,
              fp.display_name
            FROM feature_property fp
            INNER JOIN feature_property_type fpt
              ON fpt.feature_property_type_id = fp.feature_property_type_id
            WHERE fp.feature_property_id = ${featurePropertyId};
          `
        : SQL`
            SELECT
              fp.feature_property_id,
              bftp.blueprint_feature_type_property_id,
              fpt.feature_property_type_id,
              fpt.name as feature_property_type_name,
              fp.display_name
            FROM blueprint_feature_type_property bftp
            INNER JOIN feature_property fp
              ON fp.feature_property_id = bftp.feature_property_id
            INNER JOIN feature_property_type fpt
              ON fpt.feature_property_type_id = fp.feature_property_type_id
            WHERE fp.feature_property_id = ${featurePropertyId}
              AND bftp.blueprint_feature_type_property_id = ${blueprintFeatureTypePropertyId};
          `;

    const response = await this.connection.sql(sqlStatement, ExpressionPredicatePropertyMetadata);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Feature property metadata not found', [
        'FeaturePropertyRepository->getExpressionPredicatePropertyMetadata',
        { featurePropertyId, blueprintFeatureTypePropertyId }
      ]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'FeaturePropertyRepository->getExpressionPredicatePropertyMetadata',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Build contextual selector predicates before pagination.
   *
   * @param query Global definition base query.
   * @param blueprintFeatureTypeId Owning blueprint feature-type assignment.
   * @param keyword Global definition search.
   * @returns Eligible global definition query.
   */
  private applyAvailableFeaturePropertyForBlueprintFeatureTypeFilters(
    query: Knex.QueryBuilder,
    blueprintFeatureTypeId: number,
    keyword?: string
  ): Knex.QueryBuilder {
    const knex = getKnex();
    query
      .whereNull('g.record_end_date')
      .whereNotExists(
        knex('blueprint_feature_type_property as a')
          .select(1)
          .where('a.blueprint_feature_type_id', blueprintFeatureTypeId)
          .whereRaw('a.feature_property_id = g.feature_property_id')
          .whereNull('a.record_end_date')
      );
    if (keyword) {
      query.where(function () {
        this.whereILike('g.name', `%${keyword}%`).orWhereILike('g.display_name', `%${keyword}%`);
      });
    }
    return query;
  }
  /**
   * Search eligible definitions without dropping items after pagination.
   *
   * @param blueprintFeatureTypeId Membership scope.
   * @param keyword Search term.
   * @param pagination Requested page.
   * @returns Selector options.
   */
  async getAvailableFeaturePropertiesForBlueprintFeatureType(
    blueprintFeatureTypeId: number,
    keyword: string | undefined,
    pagination: ApiPaginationOptions
  ) {
    const knex = getKnex();
    const query = knex('feature_property as g');
    this.applyAvailableFeaturePropertyForBlueprintFeatureTypeFilters(query, blueprintFeatureTypeId, keyword)
      .select('g.feature_property_id as id', 'g.name', 'g.display_name')
      .orderBy('g.name', pagination.order ?? 'asc')
      .orderBy('g.feature_property_id', 'asc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);
    const response = await this.connection.knex(query, BlueprintCompositionOption);
    return response.rows;
  }
  /**
   * Count eligible definitions using selector predicates.
   *
   * @param blueprintFeatureTypeId Membership scope.
   * @param keyword Search term.
   * @returns Count row.
   */
  async getAvailableFeaturePropertiesForBlueprintFeatureTypeCount(
    blueprintFeatureTypeId: number,
    keyword?: string
  ): Promise<CountResult> {
    const knex = getKnex();
    const query = knex('feature_property as g');
    this.applyAvailableFeaturePropertyForBlueprintFeatureTypeFilters(query, blueprintFeatureTypeId, keyword).select(
      knex.raw('count(*)::integer as count')
    );
    const response = await this.connection.knex(query, CountResult);
    return response.rows[0];
  }

  /**
   * Get a single active or retired feature property by ID.
   *
   * @param {number} featurePropertyId - The ID of the feature property to retrieve.
   * @return {Promise<FeatureProperty>} The feature property record.
   * @throws {ApiNotFoundError} If no feature property exists for the id.
   * @throws {ApiExecuteSQLError} If an unexpected row count is returned.
   * @memberof FeaturePropertyRepository
   */
  async getAdminFeatureProperty(featurePropertyId: number): Promise<FeatureProperty> {
    const query = this.baseQuery().where('fp.feature_property_id', featurePropertyId);

    const response = await this.connection.knex(query, FeatureProperty);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Feature property not found', [
        'FeaturePropertyRepository->getAdminFeatureProperty',
        { featurePropertyId }
      ]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'FeaturePropertyRepository->getAdminFeatureProperty',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Gets the property columns of the anchor feature type.
   *
   * Property definitions are type metadata, not search-result data. Keeping this query independent
   * of the expression prevents the full expression from being evaluated once per typed value table.
   * One column is returned per property ever assigned to the feature type, under any Blueprint at
   * any lifecycle, so every value hydrated below has a column whatever Blueprint it was stored
   * under. Retired definitions remain readable for previously indexed data. `allow_multiple` is true
   * when any assignment of the property allows several values; the order is the earliest assignment sort, then display name.
   *
   * @param {string} anchorFeatureType - Target feature type returned by the search
   * @return {Promise<SearchFeatureProperty[]>} Property columns of the anchor feature type.
   */
  async getFeatureTypeProperties(anchorFeatureType: string): Promise<SearchFeatureProperty[]> {
    const knex = getKnex();

    const query = knex('feature_type as ft')
      .select(
        'fp.feature_property_id',
        'fpt.feature_property_type_id',
        'fp.name',
        'fp.display_name',
        'fp.description',
        'fpt.name as type_name',
        'fp.calculated_value',
        knex.raw('BOOL_OR(bftp.allow_multiple) AS allow_multiple')
      )
      .join('blueprint_feature_type as bft', 'bft.feature_type_id', 'ft.feature_type_id')
      .join(
        'blueprint_feature_type_property as bftp',
        'bftp.blueprint_feature_type_id',
        'bft.blueprint_feature_type_id'
      )
      .join('feature_property as fp', 'fp.feature_property_id', 'bftp.feature_property_id')
      .join('feature_property_type as fpt', 'fpt.feature_property_type_id', 'fp.feature_property_type_id')
      .where('ft.name', anchorFeatureType)
      .groupBy(
        'fp.feature_property_id',
        'fpt.feature_property_type_id',
        'fp.name',
        'fp.display_name',
        'fp.description',
        'fpt.name',
        'fp.calculated_value'
      )
      .orderByRaw('MIN(bftp.sort) ASC NULLS LAST')
      .orderBy('fp.display_name', 'asc');
    const response = await this.connection.knex(query, SearchFeatureProperty);

    return response.rows;
  }
}
