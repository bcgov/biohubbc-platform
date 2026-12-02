import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { getKnex } from '../../database/db';
import { FeatureUrn } from '../../database/urn-utils.interface';
import { ApiExecuteSQLError, ApiNotFoundError } from '../../errors/api-error';
import { CountResult } from '../../models/count';
import { CreatePolicy, Policy, PolicyDataRequest, PolicyDownload, UpdatePolicy } from '../../models/policy';
import { PolicyEffect } from '../../models/policy-statement';
import { PolicyFilters } from '../../services/access-policy/policy-service.interface';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { BaseRepository } from '../base-repository';

/**
 * A repository class for accessing policy data.
 *
 * @export
 * @class PolicyRepository
 * @extends {BaseRepository}
 */
export class PolicyRepository extends BaseRepository {
  /**
   * Insert a new policy record.
   *
   * @param {CreatePolicy} policyData - The data for the policy to insert.
   * @return {Promise<Policy>} - The created policy record.
   * @memberof PolicyRepository
   */
  async insertPolicy(policyData: CreatePolicy): Promise<Policy> {
    const knex = getKnex();

    const query = knex
      .table('policy')
      .insert({
        name: policyData.name,
        description: policyData.description,
        record_end_date: policyData.record_end_date,
        status: policyData.status
      })
      .returning(['policy_id', 'name', 'description', 'status']);

    const response = await this.connection.knex(query, Policy);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert policy', [
        'PolicyRepository->insertPolicy',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get a policy record by ID, whether or not it has ended.
   *
   * Ended policies are returned with their `record_end_date` so they can be displayed. Do not use this to decide
   * access: the authorization and security scope queries apply their own end-date predicates.
   *
   * @param {string} policyId - The ID of the policy to retrieve.
   * @return {Promise<Policy>} - The policy record.
   * @memberof PolicyRepository
   */
  async getPolicy(policyId: string): Promise<Policy> {
    const response = await this.getPolicies({ policyId });

    if (response.length === 0) {
      throw new ApiNotFoundError('Policy not found', ['PolicyRepository->getPolicy', { policyId }]);
    }

    if (response.length !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'PolicyRepository->getPolicy',
        `expected rowCount=1, actual rowCount=${response.length}`
      ]);
    }

    return response[0];
  }

  /**
   * Get an active policy by ID and lock its row until the transaction ends.
   *
   * A status change takes this lock before it reads the current status, so two concurrent changes
   * to one policy are applied one after the other and the second reads what the first committed.
   * Uses `FOR NO KEY UPDATE`, the lock a status write takes anyway: it does not block inserts of
   * rows that reference the policy (statements, expressions).
   *
   * @param {string} policyId - Policy UUID.
   * @return {Promise<Policy>} The locked policy record.
   * @throws {ApiNotFoundError} when no active policy matches the given ID.
   * @memberof PolicyRepository
   */
  async getPolicyWithLock(policyId: string): Promise<Policy> {
    const sql = SQL`
      SELECT
        policy_id,
        name,
        description,
        status
      FROM policy
      WHERE policy_id = ${policyId}
        AND record_end_date IS NULL
      FOR NO KEY UPDATE;
    `;

    const response = await this.connection.sql(sql, Policy);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Policy not found', ['PolicyRepository->getPolicyWithLock', { policyId }]);
    }

    return response.rows[0];
  }

  /**
   * Find the active data request a policy belongs to. A data request owns its policy through its
   * download, and `download.policy_id` is unique, so a policy belongs to at most one.
   *
   * @param {string} policyId - Policy UUID.
   * @return {Promise<PolicyDataRequest | null>} The data request's identifier, or null when the
   *   policy belongs to none.
   * @memberof PolicyRepository
   */
  async findPolicyDataRequest(policyId: string): Promise<PolicyDataRequest | null> {
    const sql = SQL`
      SELECT
        dr.data_request_id
      FROM data_request dr
      INNER JOIN download d ON d.download_id = dr.download_id
      WHERE d.policy_id = ${policyId}
        AND dr.record_end_date IS NULL
        AND d.record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, PolicyDataRequest);

    return response.rows[0] ?? null;
  }

  /**
   * Find the active data requests that own any of a list of policies, in one read.
   *
   * @param {string[]} policyIds - Policy UUIDs.
   * @return {Promise<PolicyDataRequest[]>} The identifier of each data request that owns one of
   *   the policies; empty when none does.
   * @memberof PolicyRepository
   */
  async findPolicyDataRequests(policyIds: string[]): Promise<PolicyDataRequest[]> {
    const sql = SQL`
      SELECT
        dr.data_request_id
      FROM data_request dr
      INNER JOIN download d ON d.download_id = dr.download_id
      WHERE d.policy_id = ANY(${policyIds}::uuid[])
        AND dr.record_end_date IS NULL
        AND d.record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, PolicyDataRequest);

    return response.rows;
  }

  /**
   * Find the active download that owns a policy. `download.policy_id` is unique, so a policy is
   * owned by at most one download. A data request's policy is owned by the request's download.
   *
   * @param {string} policyId - Policy UUID.
   * @return {Promise<PolicyDownload | null>} The download's identifier, or null when no download
   *   owns the policy.
   * @memberof PolicyRepository
   */
  async findPolicyDownload(policyId: string): Promise<PolicyDownload | null> {
    const sql = SQL`
      SELECT
        download_id
      FROM download
      WHERE policy_id = ${policyId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sql, PolicyDownload);

    return response.rows[0] ?? null;
  }

  /**
   * Get policies with optional search and pagination, including policies that have ended.
   *
   * Ended policies are returned with their `record_end_date` so they can be listed. Do not use this to decide access:
   * the authorization and security scope queries apply their own end-date predicates.
   *
   * @param {PolicyFilters} [filters] - Optional filter set.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination options.
   * @return {Promise<Policy[]>}
   * @memberof PolicyRepository
   */
  async getPolicies(filters?: PolicyFilters, pagination?: ApiPaginationOptions): Promise<Policy[]> {
    const knex = getKnex();
    const query = this.applyFilters(knex.table('policy'), filters).select([
      'policy_id',
      'name',
      'description',
      'status',
      'record_end_date'
    ]);

    if (pagination) {
      this.applyPagination(query, pagination);
    }

    const response = await this.connection.knex(query, Policy);
    return response.rows;
  }

  /**
   * Get count of policies matching optional filters, including policies that have ended.
   *
   * @param {PolicyFilters} [filters] - Optional filter set.
   * @return {Promise<number>}
   * @memberof PolicyRepository
   */
  async getPoliciesCount(filters?: PolicyFilters): Promise<number> {
    const knex = getKnex();
    const query = this.applyFilters(knex.table('policy'), filters)
      .select(knex.raw('coalesce(count(*), 0)::integer as count'))
      .first();

    const response = await this.connection.knex(query, CountResult);
    return response.rows[0].count;
  }

  /**
   * Returns all policies that authorize access to the given feature URN for the given user.
   *
   * Uses normalized URN components on security_scope so reusable scope rows drive
   * both standing access and authorization lookups.
   *
   * @param {FeatureUrn} urnParts
   * @param {number} systemUserId
   * @return {Promise<Policy[]>} - The policy records.
   * @memberof PolicyRepository
   */
  async getPoliciesThatAuthorizeFeatureAccessByUrn(urnParts: FeatureUrn, systemUserId: number): Promise<Policy[]> {
    const sql = SQL`
      SELECT DISTINCT p.*
      FROM policy p
      INNER JOIN team_policy tp 
        ON tp.policy_id = p.policy_id 
        AND tp.record_end_date IS NULL
      INNER JOIN team t
        ON t.team_id = tp.team_id
        AND t.record_end_date IS NULL
      INNER JOIN team_member tm 
        ON tm.team_id = tp.team_id 
        AND tm.record_end_date IS NULL
      INNER JOIN policy_statement ps
        ON ps.policy_id = p.policy_id
        AND ps.record_end_date IS NULL
        AND ps.effect = ${PolicyEffect.ALLOW}
      INNER JOIN security_scope ss
        ON ss.security_scope_id = ps.security_scope_id
      WHERE tm.system_user_id = ${systemUserId}
        AND (p.record_end_date IS NULL OR p.record_end_date > NOW())
        AND p.status = 'approved'
        AND (ss.urn_submission_id = ${urnParts.submissionId} OR ss.urn_submission_id = '*')
        AND (ss.urn_feature_type = ${urnParts.featureTypeName} OR ss.urn_feature_type = '*')
        AND (ss.urn_feature_id = ${urnParts.submissionFeatureId} OR ss.urn_feature_id = '*')
      `;

    const response = await this.connection.sql(sql, Policy);

    return response.rows;
  }

  /**
   * Update an existing policy record.
   *
   * @param {string} policyId - The ID of the policy to update.
   * @param {UpdatePolicy} policyData - The data to update.
   * @return {Promise<Policy>} - The updated policy record.
   * @memberof PolicyRepository
   */
  async updatePolicy(policyId: string, policyData: UpdatePolicy): Promise<Policy> {
    const knex = getKnex();
    const query = knex
      .table('policy')
      .update({
        name: policyData.name,
        description: policyData.description,
        record_end_date: policyData.record_end_date,
        status: policyData.status
      })
      .where('policy_id', policyId)
      .returning(['policy_id', 'name', 'description', 'status']);

    const response = await this.connection.knex(query, Policy);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update policy', [
        'PolicyRepository->updatePolicy',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Soft delete a policy record by ID.
   *
   * @param {string} policyId - The ID of the policy to delete.
   * @return {Promise<void>} - The deleted policy record.
   * @memberof PolicyRepository
   */
  async deletePolicy(policyId: string): Promise<void> {
    const knex = getKnex();
    const query = knex
      .table('policy')
      .update({
        record_end_date: knex.fn.now()
      })
      .where('policy_id', policyId)
      .returning(['policy_id']);

    const response = await this.connection.knex(query);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to delete policy', [
        'PolicyRepository->deletePolicy',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }
  }

  /**
   * Apply policy list filters to the provided query.
   *
   * @param {Knex.QueryBuilder} query - Base query to filter.
   * @param {PolicyFilters} [filters] - Optional filter set.
   * @return {Knex.QueryBuilder} Filtered query.
   */
  private applyFilters(query: Knex.QueryBuilder, filters?: PolicyFilters): Knex.QueryBuilder {
    if (!filters) {
      return query;
    }

    if (filters.search) {
      query.whereILike('name', `%${filters.search}%`);
    }

    if (filters.policyId) {
      query.where('policy_id', filters.policyId);
    }

    return query;
  }
}
