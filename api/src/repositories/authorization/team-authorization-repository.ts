import { Knex } from 'knex';
import { getKnex } from '../../database/db';
import {
  DataRequestRecord,
  SubmissionRecord,
  SubmissionUploadRecord,
  TicketRecord
} from '../../models/team-authorization';
import { BaseRepository } from '../base-repository';
import {
  buildActiveSecurityCoverageQuery,
  buildCallerGrantsQuery,
  buildSecurityFilter,
  buildSubmissionFeatureTerminalSubquery,
  isSecurityAssignmentActive,
  isSubmissionFeatureCurrent,
  isSubmissionFeaturePublished
} from '../sql-fragments';

/**
 * A repository class for team-scoped authorization queries.
 *
 * @export
 * @class TeamAuthorizationRepository
 * @extends {BaseRepository}
 */
export class TeamAuthorizationRepository extends BaseRepository {
  /**
   * Find a ticket-team membership for a user through a ticket.
   *
   * @param {number} systemUserId
   * @param {string} ticketId
   * @return {Promise<TicketRecord | null>}
   * @memberof TeamAuthorizationRepository
   */
  async findTeamMembershipByTicket(systemUserId: number, ticketId: string): Promise<TicketRecord | null> {
    const knex = getKnex();
    const query = knex
      .queryBuilder()
      .select('t.ticket_id', 'tm.record_end_date')
      .from('ticket as t')
      .join('team as team', 'team.team_id', 't.team_id')
      .join('team_member as tm', 'tm.team_id', 't.team_id')
      .where('t.ticket_id', ticketId)
      .where('tm.system_user_id', systemUserId)
      .whereNull('t.record_end_date')
      .whereNull('team.record_end_date')
      .whereNull('tm.record_end_date')
      .limit(1);

    const response = await this.connection.knex(query, TicketRecord);
    return response.rows[0] ?? null;
  }

  /**
   * Find a team membership for a user through a data request.
   *
   * @param {number} systemUserId
   * @param {string} dataRequestId
   * @return {Promise<DataRequestRecord | null>}
   * @memberof TeamAuthorizationRepository
   */
  async findTeamMembershipByDataRequest(
    systemUserId: number,
    dataRequestId: string
  ): Promise<DataRequestRecord | null> {
    const knex = getKnex();
    const query = knex
      .queryBuilder()
      .select('dr.data_request_id', 'tm.record_end_date')
      .from('data_request as dr')
      .join('team as team', 'team.team_id', 'dr.team_id')
      .join('team_member as tm', 'tm.team_id', 'dr.team_id')
      .where('dr.data_request_id', dataRequestId)
      .where('tm.system_user_id', systemUserId)
      .whereNull('dr.record_end_date')
      .whereNull('team.record_end_date')
      .whereNull('tm.record_end_date')
      .limit(1);

    const response = await this.connection.knex(query, DataRequestRecord);
    return response.rows[0] ?? null;
  }

  /**
   * Find a team membership for a user through a submission upload.
   *
   * The user must belong to both the upload's team and the team of the upload's submission. Upload membership may
   * exist without submission membership, but gives no access on its own.
   *
   * @param {number} systemUserId
   * @param {string} submissionUploadId
   * @return {Promise<SubmissionUploadRecord | null>}
   * @memberof TeamAuthorizationRepository
   */
  async findTeamMembershipBySubmissionUpload(
    systemUserId: number,
    submissionUploadId: string
  ): Promise<SubmissionUploadRecord | null> {
    const knex = getKnex();
    const query = knex
      .queryBuilder()
      .select('su.submission_upload_id', 'tm.record_end_date')
      .from('submission_upload as su')
      .join('submission as s', 's.submission_id', 'su.submission_id')
      .join('team as team', 'team.team_id', 'su.team_id')
      .join('team_member as tm', 'tm.team_id', 'su.team_id')
      .join('team as submission_team', 'submission_team.team_id', 's.team_id')
      .join('team_member as submission_tm', 'submission_tm.team_id', 's.team_id')
      .where('su.submission_upload_id', submissionUploadId)
      .where('tm.system_user_id', systemUserId)
      .where('submission_tm.system_user_id', systemUserId)
      .whereNull('su.record_end_date')
      .whereNull('s.record_end_date')
      .whereNull('team.record_end_date')
      .whereNull('tm.record_end_date')
      .whereNull('submission_team.record_end_date')
      .whereNull('submission_tm.record_end_date')
      .limit(1);

    const response = await this.connection.knex(query, SubmissionUploadRecord);
    return response.rows[0] ?? null;
  }

  /**
   * Find a team membership for a user through a submission.
   *
   * @param {number} systemUserId
   * @param {number} submissionId Submission database ID.
   * @return {Promise<SubmissionRecord | null>}
   * @memberof TeamAuthorizationRepository
   */
  async findTeamMembershipBySubmissionId(systemUserId: number, submissionId: number): Promise<SubmissionRecord | null> {
    const knex = getKnex();
    const query = knex
      .queryBuilder()
      .select('s.submission_id', 'tm.record_end_date')
      .from('submission as s')
      .join('team as team', 'team.team_id', 's.team_id')
      .join('team_member as tm', 'tm.team_id', 's.team_id')
      .where('s.submission_id', submissionId)
      .where('tm.system_user_id', systemUserId)
      .whereNull('s.record_end_date')
      .whereNull('team.record_end_date')
      .whereNull('tm.record_end_date')
      .limit(1);

    const response = await this.connection.knex(query, SubmissionRecord);
    return response.rows[0] ?? null;
  }

  /**
   * Find a team membership for a user through a submission UUID.
   *
   * @param {number} systemUserId
   * @param {string} submissionUuid Submission UUID.
   * @return {Promise<SubmissionRecord | null>}
   * @memberof TeamAuthorizationRepository
   */
  async findTeamMembershipBySubmissionUuid(
    systemUserId: number,
    submissionUuid: string
  ): Promise<SubmissionRecord | null> {
    const knex = getKnex();
    const query = knex
      .queryBuilder()
      .select('s.submission_id', 'tm.record_end_date')
      .from('submission as s')
      .join('team as team', 'team.team_id', 's.team_id')
      .join('team_member as tm', 'tm.team_id', 's.team_id')
      .where('s.uuid', submissionUuid)
      .where('tm.system_user_id', systemUserId)
      .whereNull('s.record_end_date')
      .whereNull('team.record_end_date')
      .whereNull('tm.record_end_date')
      .limit(1);

    const response = await this.connection.knex(query, SubmissionRecord);
    return response.rows[0] ?? null;
  }

  /**
   * Determine whether a published feature is accessible to a caller.
   *
   * Superseded features remain accessible by direct ID when the caller passes the same current-security
   * rules used for current features. Current features use the materialized closure. Because that closure
   * contains only current features, authorization for a superseded feature reconstructs its immutable stored
   * parent ancestry. The relationship graph is the only historical input: security assignments, team membership,
   * and scope entitlement are always evaluated as they exist now. The caller must satisfy authorization over
   * that ancestry and the ordinary authorization context of the terminal current feature.
   *
   * @param {number | null} systemUserId The authenticated user's id, or `null` for anonymous.
   * @param {number} submissionFeatureId
   * @return {Promise<boolean>} `true` if the feature is accessible to the user.
   * @memberof TeamAuthorizationRepository
   */
  async isSubmissionFeatureAccessibleToUser(
    systemUserId: number | null,
    submissionFeatureId: number
  ): Promise<boolean> {
    const knex = getKnex();
    const terminalFeatureId = 'terminal.terminal_submission_feature_id';
    const query = knex
      .queryBuilder()
      .select(knex.raw('1'))
      .from('submission_feature as sf')
      .where('sf.submission_feature_id', submissionFeatureId)
      .whereRaw(isSubmissionFeaturePublished('sf'))
      .joinRaw(`JOIN LATERAL ${buildSubmissionFeatureTerminalSubquery('sf.submission_feature_id')} terminal ON true`)
      .limit(1);

    // Every feature, current or superseded, must pass the terminal current feature's ordinary
    // closure-backed authorization. Supersession alone therefore does not revoke direct-ID access,
    // but a current security change can. Pass null (not undefined) for anonymous callers.
    // The filter reads caller_grants for a signed-in caller and active_security_coverage for every caller.
    const currentSecurityFilter = buildSecurityFilter(knex, systemUserId, terminalFeatureId);
    if (systemUserId) {
      query.withMaterialized('caller_grants', buildCallerGrantsQuery(knex, systemUserId));
    }
    if (currentSecurityFilter) {
      query
        .withMaterialized('active_security_coverage', buildActiveSecurityCoverageQuery(knex))
        .whereRaw(currentSecurityFilter);
    }

    query.where((lifecycle) => {
      lifecycle.whereRaw(isSubmissionFeatureCurrent('sf')).orWhere((historical) => {
        historical
          .whereRaw(`NOT (${isSubmissionFeatureCurrent('sf')})`)
          .whereRaw(this.buildSupersededFeatureSecurityFilter(knex, systemUserId));
      });
    });

    const response = await this.connection.knex(query);
    return response.rowCount === 1;
  }

  /**
   * Build the point-read authorization predicate for a superseded feature.
   *
   * Performs recursive parent traversal for one explicitly requested superseded feature. Bulk and current
   * feature reads must use `submission_feature_closure`; this predicate must never be applied per candidate.
   *
   * The only historical input is the immutable parent chain. Security assignments, scope entitlement,
   * team state, and membership are all evaluated as they exist now. This deliberately avoids the current-graph
   * closure, the active coverage and the scope feature bitmap caches, none of which holds a superseded feature: the
   * small parent chain is reconstructed directly, each feature on it is looked up in the active assignment rows of
   * its own upload (`assigned_feature_ids`, a few stored bitmaps on this point read), and the chain is matched
   * against the URNs of reusable security_scope and team_security_scope rows. Parent traversal is same-submission and
   * cycle-safe and never projects ancestors through successors.
   *
   * @param knex Knex instance used to bind the current system user id.
   * @param systemUserId Current caller id, or null for anonymous.
   * @returns Superseded-feature security predicate correlated to the outer `sf` feature row.
   */
  private buildSupersededFeatureSecurityFilter(knex: Knex, systemUserId: number | null): Knex.Raw {
    const historicalAncestry = `WITH RECURSIVE historical_ancestry AS (
      SELECT
        historical.submission_feature_id,
        historical.submission_id,
        historical.submission_upload_id,
        historical.feature_type_id,
        historical.parent_submission_feature_id,
        0 AS depth,
        ARRAY[historical.submission_feature_id]::integer[] AS path
      FROM submission_feature historical
      WHERE historical.submission_feature_id = sf.submission_feature_id
        AND NOT (${isSubmissionFeatureCurrent('sf')})

      UNION ALL

      SELECT
        parent.submission_feature_id,
        parent.submission_id,
        parent.submission_upload_id,
        parent.feature_type_id,
        parent.parent_submission_feature_id,
        child.depth + 1,
        child.path || parent.submission_feature_id
      FROM historical_ancestry child
      JOIN submission_feature parent
        ON parent.submission_feature_id = child.parent_submission_feature_id
       AND parent.submission_id = child.submission_id
      WHERE NOT parent.submission_feature_id = ANY(child.path)
    )`;

    // Whether a feature on the walk is secured: an active assignment row of the feature's own upload names it in
    // `assigned_feature_ids`. Coverage cannot answer this (it holds current features only); the assigned bitmap keeps
    // a feature after it is superseded. The rows of the feature's own upload are all that can name it, because a
    // feature is only ever in a bitmap of its own upload: every assignment writer selects within one upload, and
    // migration 20261215120000 built each bitmap from the per-feature rows of that upload's own features. Each
    // walked feature is looked up in its own upload, since a historical parent can sit in
    // another upload of the submission.
    //
    // The test cannot be NULL: `submission_feature.submission_upload_id`, the assignment's `submission_upload_id`
    // and `assigned_feature_ids` are all NOT NULL. No default is given for NULL on purpose: this one predicate
    // both refuses (a secured feature on the walk) and admits (a scope on a secured ancestor), so no default is
    // closed in both uses.
    const securedBy = (featureAlias: string): string => `EXISTS (
      SELECT 1
      FROM submission_upload_security_assignment assignment
      WHERE assignment.submission_upload_id = ${featureAlias}.submission_upload_id
        AND ${isSecurityAssignmentActive('assignment')}
        AND rb_contains(assignment.assigned_feature_ids, ${featureAlias}.submission_feature_id)
    )`;

    const historicallyUnsecured = `NOT EXISTS (
      SELECT 1
      FROM historical_ancestry secured_feature
      WHERE ${securedBy('secured_feature')}
    )`;

    if (!systemUserId) {
      return knex.raw(`EXISTS (${historicalAncestry} SELECT 1 WHERE ${historicallyUnsecured})`);
    }

    return knex.raw(
      `EXISTS (
        ${historicalAncestry}
        SELECT 1
        WHERE ${historicallyUnsecured}
           OR EXISTS (
             SELECT 1
             FROM historical_ancestry candidate
             JOIN feature_type ft ON ft.feature_type_id = candidate.feature_type_id
             JOIN security_scope ss
               ON (ss.urn_submission_id = candidate.submission_id::text OR ss.urn_submission_id = '*')
              AND (ss.urn_feature_type = ft.name OR ss.urn_feature_type = '*')
              AND (ss.urn_feature_id = candidate.submission_feature_id::text OR ss.urn_feature_id = '*')
             JOIN team_security_scope tss ON tss.security_scope_id = ss.security_scope_id
             JOIN team t ON t.team_id = tss.team_id AND t.record_end_date IS NULL
             JOIN team_member tm
               ON tm.team_id = tss.team_id
              AND tm.system_user_id = ?
              AND tm.record_end_date IS NULL
             WHERE EXISTS (
               SELECT 1
               FROM historical_ancestry secured_ancestor
               WHERE secured_ancestor.depth >= candidate.depth
                 AND ${securedBy('secured_ancestor')}
             )
           )
      )`,
      [systemUserId]
    );
  }
}
