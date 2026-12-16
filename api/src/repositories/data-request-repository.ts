import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { CountResult } from '../models/count';
import {
  CreateDataRequest,
  DataRequest,
  DataRequestFilters,
  DataRequestListFilters,
  DataRequestListItem,
  UpdateDataRequest
} from '../models/data-request';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';

/**
 * Repository for `data_request` table operations.
 *
 * @export
 * @class DataRequestRepository
 * @extends {BaseRepository}
 */
export class DataRequestRepository extends BaseRepository {
  /**
   * Find data requests with optional filters.
   *
   * @param {DataRequestFilters} [filters] - Optional query filters.
   * @return {Promise<DataRequest[]>} Matching data requests.
   * @memberof DataRequestRepository
   */
  async findDataRequests(filters?: DataRequestFilters): Promise<DataRequest[]> {
    const knex = getKnex();
    const queryBuilder = knex('data_request as dr')
      .select(
        'dr.data_request_id',
        'dr.team_id',
        'dr.reason',
        'dr.requested_by',
        'dr.ticket_id',
        'dr.download_id',
        'd.policy_id as policy_id',
        'p.status as status',
        'dr.create_date as create_date'
      )
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date');

    this.applyFilters(queryBuilder, filters);
    const response = await this.connection.knex(queryBuilder, DataRequest);
    return response.rows;
  }

  /**
   * Get one page of every active data request in the system, with its decision (the status of its policy) and the
   * name of the user who submitted it.
   *
   * @param {DataRequestListFilters} filters - Optional keyword matched against the request reason.
   * @param {ApiPaginationOptions} pagination - Page, page size and sort.
   * @return {Promise<DataRequestListItem[]>} The page of data requests.
   * @memberof DataRequestRepository
   */
  async getDataRequestList(
    filters: DataRequestListFilters,
    pagination: ApiPaginationOptions
  ): Promise<DataRequestListItem[]> {
    const knex = getKnex();

    const query = knex('data_request as dr')
      .select(
        'dr.data_request_id',
        'dr.reason',
        'p.status as status',
        'dr.create_date as create_date',
        'dr.requested_by',
        knex.raw('COALESCE(su.display_name, su.user_identifier) AS requested_by_name'),
        'dr.ticket_id',
        'dr.download_id',
        'd.policy_id as policy_id',
        knex.raw(`(
          SELECT dv.download_version_id
          FROM download_version dv
          WHERE dv.download_id = dr.download_id
            AND dv.record_end_date IS NULL
          ORDER BY dv.create_date DESC, dv.download_version_id DESC
          LIMIT 1
        ) AS latest_download_version_id`)
      )
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .leftJoin('system_user as su', 'su.system_user_id', 'dr.requested_by')
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date');

    if (filters.keyword) {
      query.whereILike('dr.reason', `%${filters.keyword}%`);
    }

    this.applyPagination(query, pagination);

    const response = await this.connection.knex(query, DataRequestListItem);

    return response.rows;
  }

  /**
   * Get one active data request by ID, with its decision (the status of its policy) and the name of the user who
   * submitted it.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<DataRequestListItem>} The data request.
   * @throws {ApiNotFoundError} If no active data request exists for the ID.
   * @memberof DataRequestRepository
   */
  async getDataRequestListItem(dataRequestId: string): Promise<DataRequestListItem> {
    const knex = getKnex();

    const query = knex('data_request as dr')
      .select(
        'dr.data_request_id',
        'dr.reason',
        'p.status as status',
        'dr.create_date as create_date',
        'dr.requested_by',
        knex.raw('COALESCE(su.display_name, su.user_identifier) AS requested_by_name'),
        'dr.ticket_id',
        'dr.download_id',
        'd.policy_id as policy_id',
        knex.raw(`(
          SELECT dv.download_version_id
          FROM download_version dv
          WHERE dv.download_id = dr.download_id
            AND dv.record_end_date IS NULL
          ORDER BY dv.create_date DESC, dv.download_version_id DESC
          LIMIT 1
        ) AS latest_download_version_id`)
      )
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .leftJoin('system_user as su', 'su.system_user_id', 'dr.requested_by')
      .where('dr.data_request_id', dataRequestId)
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date');

    const response = await this.connection.knex(query, DataRequestListItem);

    if (response.rowCount !== 1) {
      throw new ApiNotFoundError('Data request not found', [
        'DataRequestRepository->getDataRequestListItem',
        { dataRequestId }
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get the total number of active data requests in the system matching the filters.
   *
   * @param {DataRequestListFilters} filters - Optional keyword matched against the request reason.
   * @return {Promise<number>} The number of matching data requests.
   * @throws {ApiExecuteSQLError} If the count query returns an unexpected row count.
   * @memberof DataRequestRepository
   */
  async getDataRequestCount(filters: DataRequestListFilters): Promise<number> {
    const knex = getKnex();

    const query = knex('data_request as dr')
      .select(knex.raw('count(*)::integer as count'))
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date');

    if (filters.keyword) {
      query.whereILike('dr.reason', `%${filters.keyword}%`);
    }

    const response = await this.connection.knex(query, CountResult);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get data requests count');
    }

    return response.rows[0].count;
  }

  /**
   * Find data requests scoped to teams that include any of the specified system users.
   *
   * @param {number[]} systemUserIds - System user identifiers.
   * @param {DataRequestFilters} [filters] - Optional query filters.
   * @param {ApiPaginationOptions} [pagination] - Optional page, page size and sort.
   * @return {Promise<DataRequest[]>} Matching data requests.
   * @memberof DataRequestRepository
   */
  async findDataRequestsByTeamMembership(
    systemUserIds: number[],
    filters?: DataRequestFilters,
    pagination?: ApiPaginationOptions
  ): Promise<DataRequest[]> {
    if (systemUserIds.length === 0) {
      return [];
    }

    const knex = getKnex();
    const queryBuilder = knex('data_request as dr')
      .select(
        'dr.data_request_id',
        'dr.team_id',
        'dr.reason',
        'dr.requested_by',
        'dr.ticket_id',
        'dr.download_id',
        'd.policy_id as policy_id',
        'p.status as status',
        'dr.create_date as create_date'
      )
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .join('team as t', 't.team_id', 'dr.team_id')
      .join('team_member as tm', 'tm.team_id', 'dr.team_id')
      .whereIn('tm.system_user_id', systemUserIds)
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date')
      .whereNull('t.record_end_date')
      .whereNull('tm.record_end_date');

    this.applyFilters(queryBuilder, filters);
    this.applyPagination(queryBuilder, pagination);
    const response = await this.connection.knex(queryBuilder, DataRequest);
    return response.rows;
  }

  /**
   * Count the data requests scoped to teams that include any of the specified system users.
   *
   * Counts the same rows {@link findDataRequestsByTeamMembership} returns without pagination.
   *
   * @param {number[]} systemUserIds - System user identifiers.
   * @param {DataRequestFilters} [filters] - Optional query filters.
   * @return {Promise<number>} The number of matching data requests.
   * @throws {ApiExecuteSQLError} If the count query returns an unexpected row count.
   * @memberof DataRequestRepository
   */
  async findDataRequestsByTeamMembershipCount(systemUserIds: number[], filters?: DataRequestFilters): Promise<number> {
    if (systemUserIds.length === 0) {
      return 0;
    }

    const knex = getKnex();
    const queryBuilder = knex('data_request as dr')
      .select(knex.raw('count(*)::integer as count'))
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .join('team as t', 't.team_id', 'dr.team_id')
      .join('team_member as tm', 'tm.team_id', 'dr.team_id')
      .whereIn('tm.system_user_id', systemUserIds)
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date')
      .whereNull('t.record_end_date')
      .whereNull('tm.record_end_date');

    this.applyFilters(queryBuilder, filters);

    const response = await this.connection.knex(queryBuilder, CountResult);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get team membership data requests count');
    }

    return response.rows[0].count;
  }

  /**
   * Apply request list filters to a query builder.
   *
   * @private
   * @param {Knex.QueryBuilder} query - Base query.
   * @param {DataRequestFilters} [filters] - Optional filters.
   * @return {Knex.QueryBuilder} Filtered query.
   * @memberof DataRequestRepository
   */
  private applyFilters(query: Knex.QueryBuilder, filters?: DataRequestFilters): Knex.QueryBuilder {
    if (!filters) {
      return query;
    }

    if (filters.status) {
      query.where('p.status', filters.status);
    }
    if (filters.date_from) {
      query.where('dr.create_date', '>=', filters.date_from);
    }
    if (filters.date_to) {
      query.where('dr.create_date', '<=', filters.date_to);
    }
    if (filters.requested_by) {
      query.where('dr.requested_by', filters.requested_by);
    }
    if (filters.team_id) {
      query.where('dr.team_id', filters.team_id);
    }

    return query;
  }

  /**
   * Get a data request by ID.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<DataRequest>} Matching data request.
   * @memberof DataRequestRepository
   */
  async getDataRequestById(dataRequestId: string): Promise<DataRequest> {
    const knex = getKnex();
    const query = knex('data_request as dr')
      .select(
        'dr.data_request_id',
        'dr.team_id',
        'dr.reason',
        'dr.requested_by',
        'dr.ticket_id',
        'dr.download_id',
        'd.policy_id as policy_id',
        'p.status as status',
        'dr.create_date as create_date'
      )
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .where('dr.data_request_id', dataRequestId)
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date');

    const response = await this.connection.knex(query, DataRequest);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Data request not found', [
        'DataRequestRepository->getDataRequestById',
        { dataRequestId }
      ]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'DataRequestRepository->getDataRequestById',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Find a data request by ID and return null when not found.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<(DataRequest | null)>} Matching data request or null.
   * @memberof DataRequestRepository
   */
  async findDataRequestById(dataRequestId: string): Promise<DataRequest | null> {
    const knex = getKnex();
    const query = knex('data_request as dr')
      .select(
        'dr.data_request_id',
        'dr.team_id',
        'dr.reason',
        'dr.requested_by',
        'dr.ticket_id',
        'dr.download_id',
        'd.policy_id as policy_id',
        'p.status as status',
        'dr.create_date as create_date'
      )
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .where('dr.data_request_id', dataRequestId)
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date');

    const response = await this.connection.knex(query, DataRequest);
    return response.rows[0] ?? null;
  }

  /**
   * Create a data request row.
   *
   * @param {CreateDataRequest} payload - Insert payload.
   * @return {Promise<DataRequest>} Created data request.
   * @memberof DataRequestRepository
   */
  async createDataRequest(payload: CreateDataRequest): Promise<DataRequest> {
    const query = SQL`
      WITH inserted_data_request AS (
        INSERT INTO data_request (requested_by, team_id, reason, ticket_id, download_id)
        VALUES (${payload.requested_by}, ${payload.team_id}, ${payload.reason}, ${payload.ticket_id}, ${payload.download_id})
        RETURNING requested_by, team_id, data_request_id, reason, ticket_id, download_id, create_date
      )
      SELECT
        dr.requested_by,
        dr.team_id,
        dr.data_request_id,
        dr.reason,
        dr.ticket_id,
        dr.download_id,
        d.policy_id AS policy_id,
        p.status AS status,
        dr.create_date AS create_date
      FROM inserted_data_request dr
      JOIN download d ON d.download_id = dr.download_id
      JOIN policy p ON p.policy_id = d.policy_id
      WHERE d.record_end_date IS NULL
        AND p.record_end_date IS NULL;
    `;

    const response = await this.connection.sql(query, DataRequest);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to create data request', [
        'DataRequestRepository->createDataRequest',
        'rowCount !== 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Update mutable data request fields.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @param {UpdateDataRequest} payload - Update payload.
   * @return {Promise<void>}
   * @memberof DataRequestRepository
   */
  async updateDataRequest(dataRequestId: string, payload: UpdateDataRequest): Promise<void> {
    const knex = getKnex();
    const query = knex('data_request')
      .where('data_request_id', dataRequestId)
      .whereNull('record_end_date')
      .update(payload)
      .returning(['data_request_id']);

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update data request', [
        'DataRequestRepository->updateDataRequest',
        'rowCount !== 1'
      ]);
    }
  }

  /**
   * Soft delete a data request.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<void>}
   * @memberof DataRequestRepository
   */
  async deleteDataRequest(dataRequestId: string): Promise<void> {
    const knex = getKnex();
    const query = knex('data_request')
      .where('data_request_id', dataRequestId)
      .update({ record_end_date: knex.fn.now() });

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to delete data request', [
        'DataRequestRepository->deleteDataRequest',
        'rowCount !== 1'
      ]);
    }
  }

  /**
   * Find data requests associated with a ticket.
   *
   * @param {string} ticketId - Ticket UUID.
   * @return {Promise<DataRequest[]>} Matching data requests.
   * @memberof DataRequestRepository
   */
  async findDataRequestsByTicketId(ticketId: string): Promise<DataRequest[]> {
    const knex = getKnex();
    const query = knex('data_request as dr')
      .select(
        'dr.data_request_id',
        'dr.team_id',
        'dr.reason',
        'dr.requested_by',
        'dr.ticket_id',
        'dr.download_id',
        'd.policy_id as policy_id',
        'p.status as status',
        'dr.create_date as create_date'
      )
      .join('download as d', 'd.download_id', 'dr.download_id')
      .join('policy as p', 'p.policy_id', 'd.policy_id')
      .where('dr.ticket_id', ticketId)
      .whereNull('dr.record_end_date')
      .whereNull('d.record_end_date')
      .whereNull('p.record_end_date')
      .orderBy('dr.create_date', 'asc');

    const response = await this.connection.knex(query, DataRequest);
    return response.rows;
  }
}
