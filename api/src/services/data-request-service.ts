import { IDBConnection } from '../database/db';
import { isUrnNarrowedToSubmissionOrFeature } from '../database/urn-utils';
import { ApiConflictError } from '../errors/api-error';
import { HTTP400 } from '../errors/http-error';
import {
  CreateDataRequestPayload,
  DataRequest,
  DataRequestFeatureType,
  DataRequestFilters,
  DataRequestList,
  DataRequestListFilters,
  DataRequestListItem,
  DataRequestRecipient,
  TeamMembershipDataRequestList,
  UpdateDataRequest
} from '../models/data-request';
import { PolicyStatus } from '../models/policy';
import { CreatePolicyStatementPayload, PolicyEffect } from '../models/policy-statement';
import { Team } from '../models/team';
import { DataRequestRepository } from '../repositories/data-request-repository';
import { FeatureIngestionRepository } from '../repositories/ingestion/feature-ingestion-repository';
import { _generateDataRequestTeamName } from '../utils/data-request';
import { normalizeCase } from '../utils/normalize';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { PolicyExpressionService } from './access-policy/policy-expression-service';
import { PolicyService } from './access-policy/policy-service';
import { PolicyStatementService } from './access-policy/policy-statement-service';
import { TeamMemberService } from './access-policy/team-member-service';
import { TeamPolicyService } from './access-policy/team-policy-service';
import { TeamService } from './access-policy/team-service';
import { CodeService } from './code-service';
import { DBService } from './db-service';
import { DownloadScheduleService } from './download/download-schedule-service';
import { DownloadService } from './download/download-service';
import { ExpressionTreeService } from './expression-tree-service';
import { TagRuleEvaluationService } from './tag-rule-evaluation-service';
import { TicketService } from './ticket-service';

/**
 * Service for data-request operations and request-scoped team, policy and draft download creation.
 *
 * @export
 * @class DataRequestService
 * @extends {DBService}
 */
export class DataRequestService extends DBService {
  dataRequestRepository: DataRequestRepository;
  policyService: PolicyService;
  teamService: TeamService;
  teamPolicyService: TeamPolicyService;
  teamMemberService: TeamMemberService;
  expressionTreeService: ExpressionTreeService;
  policyStatementService: PolicyStatementService;
  policyExpressionService: PolicyExpressionService;
  featureIngestionRepository: FeatureIngestionRepository;
  codeService: CodeService;
  downloadService: DownloadService;
  downloadScheduleService: DownloadScheduleService;

  /**
   * Creates an instance of DataRequestService.
   *
   * @param {IDBConnection} connection - Database connection object.
   * @memberof DataRequestService
   */
  constructor(connection: IDBConnection) {
    super(connection);
    this.dataRequestRepository = new DataRequestRepository(connection);
    this.policyService = new PolicyService(connection);
    this.teamService = new TeamService(connection);
    this.teamPolicyService = new TeamPolicyService(connection);
    this.teamMemberService = new TeamMemberService(connection);
    this.expressionTreeService = new ExpressionTreeService(connection);
    this.policyStatementService = new PolicyStatementService(connection);
    this.policyExpressionService = new PolicyExpressionService(connection);
    this.featureIngestionRepository = new FeatureIngestionRepository(connection);
    this.codeService = new CodeService(connection);
    this.downloadService = new DownloadService(connection);
    this.downloadScheduleService = new DownloadScheduleService(connection);
  }

  /**
   * Find a data request by ID.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<(DataRequest | null)>} Data request or null.
   * @memberof DataRequestService
   */
  async findDataRequestById(dataRequestId: string): Promise<DataRequest | null> {
    return this.dataRequestRepository.findDataRequestById(dataRequestId);
  }

  /**
   * Get a data request by ID.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<DataRequest>} Data request record.
   * @memberof DataRequestService
   */
  async getDataRequestById(dataRequestId: string): Promise<DataRequest> {
    return this.dataRequestRepository.getDataRequestById(dataRequestId);
  }

  /**
   * Find data requests with optional filters.
   *
   * @param {DataRequestFilters} [filters] - Optional query filters.
   * @return {Promise<DataRequest[]>} Matching data requests.
   * @memberof DataRequestService
   */
  async findDataRequests(filters?: DataRequestFilters): Promise<DataRequest[]> {
    return this.dataRequestRepository.findDataRequests(filters);
  }

  /**
   * Get one page of every data request in the system, with the total number matching the filters.
   *
   * @param {DataRequestListFilters} filters - Optional keyword matched against the request reason.
   * @param {ApiPaginationOptions} pagination - Page, page size and sort.
   * @return {Promise<DataRequestList>} The page of data requests and the total matching the filters.
   * @memberof DataRequestService
   */
  async getDataRequestList(
    filters: DataRequestListFilters,
    pagination: ApiPaginationOptions
  ): Promise<DataRequestList> {
    const [dataRequests, total] = await Promise.all([
      this.dataRequestRepository.getDataRequestList(filters, pagination),
      this.dataRequestRepository.getDataRequestCount(filters)
    ]);

    return { data_requests: dataRequests, total };
  }

  /**
   * Get one data request by ID as the administrative pages show it, with its decision and the name of the user who
   * submitted it.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<DataRequestListItem>} The data request.
   * @throws {ApiNotFoundError} If no active data request exists for the ID.
   * @memberof DataRequestService
   */
  async getDataRequestListItem(dataRequestId: string): Promise<DataRequestListItem> {
    return this.dataRequestRepository.getDataRequestListItem(dataRequestId);
  }

  /**
   * Get the recipients of a data request: the members of its requesting team and of every team its policy is assigned
   * to, each user once. These are the users who receive access when the request is approved.
   *
   * A request's policy is assigned to a team only for requests created before requests were fulfilled through
   * downloads.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<DataRequestRecipient[]>} The recipients, ordered by name.
   * @throws {ApiNotFoundError} If no active data request exists for the ID.
   * @memberof DataRequestService
   */
  async getDataRequestRecipients(dataRequestId: string): Promise<DataRequestRecipient[]> {
    const dataRequest = await this.dataRequestRepository.getDataRequestById(dataRequestId);
    const teamIds = await this.getRecipientTeamIds(dataRequest);

    // A user who belongs to several of the teams is one recipient.
    const recipientsBySystemUserId = new Map<number, DataRequestRecipient>();

    const teamsMembers = await Promise.all(
      teamIds.map((teamId) => this.teamMemberService.getTeamMembersWithUsers(teamId))
    );

    for (const teamMembers of teamsMembers) {
      for (const teamMember of teamMembers) {
        recipientsBySystemUserId.set(teamMember.system_user_id, {
          system_user_id: teamMember.system_user_id,
          user_identifier: teamMember.user_identifier,
          display_name: teamMember.display_name,
          email: teamMember.email
        });
      }
    }

    const recipients = Array.from(recipientsBySystemUserId.values());

    return recipients.sort((a, b) =>
      (a.display_name ?? a.user_identifier).localeCompare(b.display_name ?? b.user_identifier)
    );
  }

  /**
   * Remove a recipient from a data request by ending their membership of its requesting team and of every team the
   * request's policy is assigned to, so they no longer receive access through the request. Removing a user who is not
   * a recipient does nothing.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @param {number} systemUserId - System user ID of the recipient to remove.
   * @return {Promise<void>}
   * @throws {ApiNotFoundError} If no active data request exists for the ID.
   * @memberof DataRequestService
   */
  async deleteDataRequestRecipient(dataRequestId: string, systemUserId: number): Promise<void> {
    const dataRequest = await this.dataRequestRepository.getDataRequestById(dataRequestId);
    const teamIds = await this.getRecipientTeamIds(dataRequest);

    await Promise.all(
      teamIds.map((teamId) =>
        this.teamMemberService.deleteTeamMemberByUser({
          team_id: teamId,
          system_user_id: systemUserId
        })
      )
    );
  }

  /**
   * Get the unique feature types a data request asks for, each with the expression that limits it.
   *
   * A data request's policy has one allow statement per requested feature type, with the URN
   * `urn:*:<featureType>:*`, each linked to the request's expression when it has one. A statement whose URN has a
   * wildcard feature type (`urn:*:*:*`) asks for every active feature type. Statements that deny, or whose value is
   * not a URN, are not requested feature types. A feature type covered by several statements is returned once, with
   * the expression of the first.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<DataRequestFeatureType[]>} The requested feature types.
   * @throws {ApiNotFoundError} If no active data request exists for the ID.
   * @memberof DataRequestService
   */
  async getDataRequestFeatureTypes(dataRequestId: string): Promise<DataRequestFeatureType[]> {
    const dataRequest = await this.dataRequestRepository.getDataRequestById(dataRequestId);
    const policy = await this.policyService.getPolicyWithStatements(dataRequest.policy_id);

    const requestedStatements = policy.statements
      .map((statement) => {
        const [scheme, , featureTypeName] = statement.submission_feature_urn.split(':');

        return { statement, scheme, featureTypeName };
      })
      .filter(
        ({ statement, scheme, featureTypeName }) =>
          statement.effect === PolicyEffect.ALLOW && scheme === 'urn' && Boolean(featureTypeName)
      );

    // Only a wildcard statement needs the full list of feature types.
    const hasWildcardFeatureType = requestedStatements.some(({ featureTypeName }) => featureTypeName === '*');
    const allFeatureTypes = hasWildcardFeatureType ? await this.codeService.getFeatureTypes() : [];
    const allFeatureTypeNames = allFeatureTypes
      .map((featureType) => featureType.name)
      .sort((a, b) => a.localeCompare(b));

    const featureTypes: DataRequestFeatureType[] = [];

    for (const { statement, featureTypeName } of requestedStatements) {
      const statementFeatureTypeNames = featureTypeName === '*' ? allFeatureTypeNames : [featureTypeName];
      const policyExpression = policy.expressions.find(
        (expression) => expression.policy_expression_id === statement.policy_expression_id
      );

      for (const statementFeatureTypeName of statementFeatureTypeNames) {
        if (featureTypes.some((featureType) => featureType.feature_type_name === statementFeatureTypeName)) {
          continue;
        }

        featureTypes.push({
          feature_type_name: statementFeatureTypeName,
          expression: policyExpression?.expression ?? null
        });
      }
    }

    return featureTypes;
  }

  /**
   * Get one page of the data requests visible to one or more system users via team membership, with the total number
   * matching the filters.
   *
   * @param {number[]} systemUserIds - System user identifiers.
   * @param {DataRequestFilters} filters - Query filters.
   * @param {ApiPaginationOptions} pagination - Page, page size and sort.
   * @return {Promise<TeamMembershipDataRequestList>} The page of data requests and the total matching the filters.
   * @memberof DataRequestService
   */
  async getDataRequestListByTeamMembership(
    systemUserIds: number[],
    filters: DataRequestFilters,
    pagination: ApiPaginationOptions
  ): Promise<TeamMembershipDataRequestList> {
    const [dataRequests, total] = await Promise.all([
      this.dataRequestRepository.findDataRequestsByTeamMembership(systemUserIds, filters, pagination),
      this.dataRequestRepository.findDataRequestsByTeamMembershipCount(systemUserIds, filters)
    ]);

    return { data_requests: dataRequests, total };
  }

  /**
   * Find data requests for a ticket.
   *
   * @param {string} ticketId - Ticket UUID.
   * @return {Promise<DataRequest[]>} Matching data requests.
   * @memberof DataRequestService
   */
  async findDataRequestsByTicketId(ticketId: string): Promise<DataRequest[]> {
    return this.dataRequestRepository.findDataRequestsByTicketId(ticketId);
  }

  /**
   * Create a data request by first creating a new ticket.
   *
   * @param {CreateDataRequestPayload} payload - Create payload.
   * @return {Promise<DataRequest>} Created data request.
   * @memberof DataRequestService
   */
  async createDataRequest(payload: CreateDataRequestPayload): Promise<DataRequest> {
    // Non-administrative flow: create a new ticket first, then attach the request artifacts to that ticket.
    const ticketService = new TicketService(this.connection);
    const ticket = await ticketService.createTicket({
      subject: this._generateTicketSubject(payload.reason, payload.featureTypes),
      description: payload.reason,
      priority: 'medium'
    });

    // Reuse the shared ticket-owned workflow once a ticket identifier is known.
    return this.createDataRequestForTicket(ticket.ticket_id, payload);
  }

  /**
   * Create a data request for an existing ticket.
   *
   * Creates the requesting team, a requested policy and a draft download (one with no version) that
   * owns the policy and is linked to the team. Nothing links the policy to a team, so approving it
   * grants nothing in search. When feature types and an expression are provided, the expression
   * tree is written once and linked to each generated feature-type statement through a shared
   * policy expression.
   *
   * If no feature types are provided, the policy is created with no statements.
   *
   * @param {string} ticketId - Existing ticket identifier.
   * @param {CreateDataRequestPayload} payload - Ticket-owned create payload.
   * @return {Promise<DataRequest>} Created data request.
   * @memberof DataRequestService
   */
  async createDataRequestForTicket(ticketId: string, payload: CreateDataRequestPayload): Promise<DataRequest> {
    const team = await this._createTeamWithMembers(payload.system_user_ids);

    // Feature type names are stored lowercase, so a requested type matches whatever case the caller sent.
    const featureTypes = (payload.featureTypes ?? []).map(normalizeCase);
    const statements: CreatePolicyStatementPayload[] = [];
    let expressionId: string | null = null;

    if (featureTypes.length > 0) {
      const activeFeatureTypes = await this.featureIngestionRepository.getActiveFeatureTypeMap();
      const activeFeatureTypeNames = new Set(activeFeatureTypes.map((row) => row.name));

      const unknownFeatureTypes = featureTypes.filter((featureType) => !activeFeatureTypeNames.has(featureType));

      if (unknownFeatureTypes.length > 0) {
        throw new HTTP400('Unknown feature type(s)', [{ unknownFeatureTypes }]);
      }

      if (payload.expression !== null && payload.expression !== undefined) {
        const expressionTree = await this.expressionTreeService.writeExpressionTree(payload.expression);
        expressionId = expressionTree.expression_id;
      }

      statements.push(
        ...featureTypes.map((featureType) => ({
          effect: PolicyEffect.ALLOW,
          submission_feature_urn: `urn:*:${featureType}:*`
        }))
      );
    }

    // The policy's name is the request's download name, which the requester sees once a release is
    // approved, so it reads like the request's ticket subject.
    const policy = await this.policyService.createPolicyWithStatements(
      {
        name: this._generateTicketSubject(payload.reason, featureTypes).slice(0, 100),
        description: 'Auto-generated policy for ticket-linked data request',
        status: 'requested'
      },
      statements
    );

    if (expressionId !== null) {
      const policyExpression = await this.policyExpressionService.ensurePolicyExpression({
        policyId: policy.policy_id,
        expressionId
      });

      for (const statement of policy.statements) {
        await this.policyStatementService.updatePolicyStatement(statement.policy_statement_id, {
          policy_expression_id: policyExpression.policy_expression_id
        });
      }
    }

    // A draft download: it owns the policy and has no version until the request is approved.
    const { download_id } = await this.downloadService.createDownload({
      policyId: policy.policy_id,
      format: 'parquet',
      requestedBy: payload.requested_by
    });

    await this.downloadService.createDownloadTeam(download_id, team.team_id);

    const dataRequest = await this.dataRequestRepository.createDataRequest({
      requested_by: payload.requested_by,
      reason: payload.reason,
      team_id: team.team_id,
      ticket_id: ticketId,
      download_id
    });

    // Everything a data request's tag rules can match on is known once it is linked to the ticket.
    await TagRuleEvaluationService.dependencies.publishEvaluateTicketTagRulesJob(this.connection, { ticketId });

    return this.getDataRequestById(dataRequest.data_request_id);
  }

  /**
   * Update mutable data-request fields.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @param {UpdateDataRequest} payload - Update payload.
   * @return {Promise<void>}
   * @memberof DataRequestService
   */
  async updateDataRequest(dataRequestId: string, payload: UpdateDataRequest): Promise<void> {
    return this.dataRequestRepository.updateDataRequest(dataRequestId, payload);
  }

  /**
   * Set a data request's status, which is the status of its policy, stage a data release when the
   * request moves from `reviewed` to `approved`, and withdraw its releases when it is denied.
   *
   * The policy row is locked before the current status is read and stays locked until the
   * transaction ends, so two concurrent approvals are applied one after the other and the second
   * reads `approved` and stages nothing. A release is a pending version of the request's download
   * on the request's ticket; its insert and the publish of its build job ride the caller's
   * transaction. No other move stages a release.
   *
   * Every move to `denied`, a repeat included, withdraws the releases already staged: each approved
   * version of the request's download becomes revoked and each pending one denied, so a denied
   * request leaves nothing its team can open. The write takes every version's row lock: it waits
   * for a release decision in flight and withdraws what that decision commits, and a decision that
   * comes behind it is refused when it is an approval. The download's schedule row, if it has one, is
   * locked first: a scheduler tick that has claimed the schedule holds that row until it commits,
   * so the denial waits for the tick and withdraws the version it added. The schedule is kept. No
   * other move changes a release already staged.
   *
   * A request is approved from `reviewed` only. Approving one that is `requested` or `denied` is
   * refused, so a page that is out of date cannot show a request as approved with no release, or
   * overturn another administrator's denial. Approving an approved request changes nothing.
   *
   * Approving grants nothing in search: nothing links a request's policy to a team. A request
   * approved before requests were fulfilled through downloads still has such a link and the search
   * grant it gave. When it leaves `approved` the grant is withdrawn and the link is ended, so a
   * later approval finds no linked team.
   *
   * The move that stages a release is refused while the policy has a deny statement, no allow
   * statement, or a statement whose URN names a submission or a feature, before anything is written:
   * a release applies allow statements only, by feature type and expression.
   *
   * Does not enforce authorization — the route admits system administrators only.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @param {PolicyStatus} status - The status to set. The status route accepts `reviewed`, `approved` and `denied`.
   * @return {Promise<DataRequest>} The data request with the status set.
   * @throws {ApiNotFoundError} If no active data request exists for the ID.
   * @throws {ApiConflictError} If the request is being approved and is `requested` or `denied`, or if the move
   *   would stage a release and the policy has a deny statement, no allow statement, or a statement whose URN
   *   names a submission or a feature.
   * @memberof DataRequestService
   */
  async updateDataRequestStatus(dataRequestId: string, status: PolicyStatus): Promise<DataRequest> {
    const dataRequest = await this.dataRequestRepository.getDataRequestById(dataRequestId);

    const current = await this.policyService.getPolicyWithLock(dataRequest.policy_id);
    const stagesRelease = current.status === 'reviewed' && status === 'approved';

    if (status === 'approved') {
      this.assertDataRequestStatusTransition(dataRequestId, current.status, status, ['reviewed', 'approved']);
    }

    if (stagesRelease) {
      await this.assertPolicyStatementsApplyToRelease(dataRequest.policy_id);
    }

    await this.policyService.updatePolicyStatus(dataRequest.policy_id, status);

    if (current.status === 'approved' && status !== 'approved') {
      await this.endPolicyTeamLinks(dataRequest.policy_id);
    }

    if (status === 'denied') {
      await this.downloadScheduleService.lockActiveSchedule(dataRequest.download_id);
      await this.downloadService.withdrawDownloadVersions(dataRequest.download_id);
    }

    if (stagesRelease) {
      await this.downloadService.rerunDownload(dataRequest.download_id, dataRequest.ticket_id, 'pending');
    }

    return this.dataRequestRepository.getDataRequestById(dataRequestId);
  }

  /**
   * Soft delete a data request, withdraw every release it was given, end its download's schedule
   * and delete its policy.
   *
   * Deleting a request revokes what it gave. Its releases are withdrawn: each approved version of
   * its download becomes revoked and each pending one denied, so the requesting team no longer
   * finds the download or any version of it, and no decision is accepted for them afterwards.
   * The download's schedule, if it has one, is ended, so no further version is built.
   * The download's team link is left: a download with no team is readable by its link alone.
   * Deleting the policy through `PolicyService` also rebuilds the search grants of any team the
   * policy is still linked to (requests created before requests were fulfilled through downloads).
   *
   * The policy row is locked before anything is withdrawn, as an approval staging a release locks
   * it: an approval in flight commits its version before the withdrawal runs, and one that comes
   * after reads the deleted policy. The schedule is ended before the releases are withdrawn: a
   * scheduler tick that has claimed the schedule holds its row lock until it commits, so ending the
   * schedule waits for that tick, and the withdrawal then covers the version the tick added.
   *
   * @param {string} dataRequestId - Data request UUID.
   * @return {Promise<void>}
   * @throws {ApiNotFoundError} If no active data request exists for the ID.
   * @memberof DataRequestService
   */
  async deleteDataRequest(dataRequestId: string): Promise<void> {
    const dataRequest = await this.dataRequestRepository.getDataRequestById(dataRequestId);

    await this.policyService.getPolicyWithLock(dataRequest.policy_id);
    await this.downloadScheduleService.endActiveSchedule(dataRequest.download_id);
    await this.downloadService.withdrawDownloadVersions(dataRequest.download_id);

    await this.dataRequestRepository.deleteDataRequest(dataRequestId);
    await this.policyService.deletePolicy(dataRequest.policy_id);
  }

  /**
   * Generate a stable subject for auto-created data request tickets.
   *
   * When a feature-type scope is supplied, the scope appears in the subject so reviewers
   * can identify the requested slice without opening the ticket body. The reason excerpt
   * (up to 10 words) is appended after an em-dash when present. When no scope is supplied,
   * the legacy `Data Request - <excerpt>` format is preserved.
   *
   * @private
   * @param {string} reason - Request reason.
   * @param {string[]} [featureTypes] - Optional feature-type scope for the request.
   * @return {string} Ticket subject — scope-prefixed when feature types are supplied, otherwise the legacy format.
   * @memberof DataRequestService
   */
  private _generateTicketSubject(reason: string, featureTypes?: string[]): string {
    const trimmed = reason.trim();
    const excerpt = trimmed ? trimmed.split(/\s+/).slice(0, 10).join(' ') : '';

    if (featureTypes && featureTypes.length > 0) {
      const joined = featureTypes.join(', ');
      return excerpt ? `Data Request: ${joined} — ${excerpt}` : `Data Request: ${joined}`;
    }

    return excerpt ? `Data Request - ${excerpt}` : 'Data Request';
  }

  /**
   * Get the teams whose members are a data request's recipients: its requesting team, and every team its policy is
   * assigned to, each team once.
   *
   * @private
   * @param {DataRequest} dataRequest - The data request.
   * @return {Promise<string[]>} The team identifiers.
   * @memberof DataRequestService
   */
  private async getRecipientTeamIds(dataRequest: DataRequest): Promise<string[]> {
    const policyTeams = await this.teamPolicyService.getTeamsByPolicyId(dataRequest.policy_id);

    return [...new Set([dataRequest.team_id, ...policyTeams.map((policyTeam) => policyTeam.team_id)])];
  }

  /**
   * Validate a data request status move against an allowed current-status set.
   *
   * Pure business-rule assertion; no I/O. Called for a move to `approved` only, which the message names.
   *
   * @private
   * @param {string} dataRequestId - Data request UUID (for error context).
   * @param {PolicyStatus} currentStatus - The request's stored status.
   * @param {PolicyStatus} nextStatus - The status being moved to.
   * @param {PolicyStatus[]} allowedCurrentStatuses - Statuses from which `nextStatus` is reachable.
   * @return {void}
   * @throws {ApiConflictError} If `currentStatus` is not in `allowedCurrentStatuses`.
   * @memberof DataRequestService
   */
  private assertDataRequestStatusTransition(
    dataRequestId: string,
    currentStatus: PolicyStatus,
    nextStatus: PolicyStatus,
    allowedCurrentStatuses: PolicyStatus[]
  ): void {
    if (!allowedCurrentStatuses.includes(currentStatus)) {
      throw new ApiConflictError(
        `This data request is ${currentStatus}. It can be approved only after it is reviewed. Reload the page to see its current status.`,
        [
          'DataRequestService->updateDataRequestStatus',
          { dataRequestId, currentStatus, nextStatus, allowedCurrentStatuses }
        ]
      );
    }
  }

  /**
   * Assert that a release applies every active statement of a policy, and selects something, before one is
   * staged from it.
   *
   * A release is built from the policy's allow statements only, by feature type and expression. A
   * deny statement, or a statement whose URN names a submission or a feature, would be shown on the
   * policy but not applied, and the data it was meant to keep out would be in the release. Neither
   * can be added to a request's policy any more; one stored before that rule can still be there. A
   * policy with no allow statement, as a request created without feature types has, would stage an
   * empty release.
   *
   * @private
   * @param {string} policyId - Policy UUID.
   * @return {Promise<void>}
   * @throws {ApiConflictError} If the policy has an active deny statement, no active allow statement, or an
   *   active statement whose URN has a submission or feature part other than `*`.
   * @memberof DataRequestService
   */
  private async assertPolicyStatementsApplyToRelease(policyId: string): Promise<void> {
    const statements = await this.policyStatementService.getPolicyStatements(policyId);
    const denyStatementIds = statements
      .filter((statement) => statement.effect === PolicyEffect.DENY)
      .map((statement) => statement.policy_statement_id);

    if (denyStatementIds.length > 0) {
      throw new ApiConflictError(
        "This request's policy has a deny statement, which a data release does not apply. Remove it, or replace it with allow statements and expressions, before approving.",
        ['DataRequestService->assertPolicyStatementsApplyToRelease', { policyId, denyStatementIds }]
      );
    }

    // With no allow statement the release would select nothing, and an empty release would be staged for review.
    if (!statements.some((statement) => statement.effect === PolicyEffect.ALLOW)) {
      throw new ApiConflictError(
        "This request's policy has no allow statement, so its data release would be empty. Add a statement for each requested feature type before approving.",
        ['DataRequestService->assertPolicyStatementsApplyToRelease', { policyId }]
      );
    }

    const narrowedStatementIds = statements
      .filter((statement) => isUrnNarrowedToSubmissionOrFeature(statement.submission_feature_urn))
      .map((statement) => statement.policy_statement_id);

    if (narrowedStatementIds.length > 0) {
      throw new ApiConflictError(
        "This request's policy has a statement narrowed to a submission or a feature, which a data release does not apply. Replace it with urn:*:<feature type>:* and an expression before approving.",
        ['DataRequestService->assertPolicyStatementsApplyToRelease', { policyId, narrowedStatementIds }]
      );
    }
  }

  /**
   * End every active link between a policy and a team, so a later approval of the policy grants no
   * team search access.
   *
   * Called after the policy has left `approved`, when its status change has already withdrawn the
   * grants of the linked teams. Each team's grants are rebuilt again as its link is ended, from the
   * policies it is still linked to.
   *
   * @private
   * @param {string} policyId - Policy UUID.
   * @return {Promise<void>}
   * @memberof DataRequestService
   */
  private async endPolicyTeamLinks(policyId: string): Promise<void> {
    const teamPolicies = await this.teamPolicyService.getTeamsByPolicyId(policyId);

    // One at a time: each delete rebuilds a team's grants on the request's connection.
    for (const teamPolicy of teamPolicies) {
      await this.teamPolicyService.deleteTeamPolicy(teamPolicy.team_policy_id);
    }
  }

  /**
   * Create a request-scoped team and populate it with provided members.
   *
   * @private
   * @param {number[]} systemUserIds - Team member system user identifiers.
   * @return {Promise<Team>} Created team.
   * @memberof DataRequestService
   */
  private async _createTeamWithMembers(systemUserIds: number[]): Promise<Team> {
    const team = await this.teamService.createTeam({ name: _generateDataRequestTeamName() });
    // Remove duplicate incoming member identifiers to avoid duplicate team-member inserts.
    const uniqueMemberIds = [...new Set(systemUserIds)];

    await Promise.all(
      uniqueMemberIds.map((systemUserId) =>
        this.teamMemberService.createTeamMember({ system_user_id: systemUserId, team_id: team.team_id })
      )
    );

    return team;
  }
}
