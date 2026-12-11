import { v4 } from 'uuid';
import { IDBConnection } from '../database/db';
import { HTTP400 } from '../errors/http-error';
import { PolicyStatus } from '../models/policy';
import { Team } from '../models/team';
import {
  CreateTicketRequest,
  Ticket,
  TicketFilters,
  TicketWithHistory,
  TicketWithTags,
  UpdateTicketRequest
} from '../models/ticket';
import { CreateTicketReferenceRequest, TicketReference } from '../models/ticket-reference';
import { publishTicketCreatedNotificationJob } from '../queue/publisher';
import { TicketRepository } from '../repositories/ticket-repository';
import { TicketTagRepository } from '../repositories/ticket-tag-repository';
import { getBcNotifyAdminRecipients } from '../utils/bc-notify-config';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { TeamService } from './access-policy/team-service';
import { BoardTicketService } from './board-ticket-service';
import { DataRequestService } from './data-request-service';
import { DBService } from './db-service';
import { DownloadService } from './download/download-service';
import { TicketCommentService } from './ticket-comment-service';
import { TicketReferenceService } from './ticket-reference-service';
import { TicketStatusService } from './ticket-status-service';
import { TicketSystemUserService } from './ticket-system-user-service';
import { SubmissionUploadService } from './upload/submission-upload-service';
import { UserService } from './user-service';

/**
 * Tickets, their status history, references and team.
 *
 * Creating a ticket queues an email to the configured administrators in the same transaction, so the email goes
 * out only for a ticket that commits.
 *
 * @export
 * @class TicketService
 * @extends {DBService}
 */
export class TicketService extends DBService {
  /**
   * Mutable dependency bag used by tests to avoid stubbing module namespace exports under ESM.
   */
  static readonly dependencies = {
    getBcNotifyAdminRecipients,
    publishTicketCreatedNotificationJob
  };

  teamService: TeamService;
  ticketRepository: TicketRepository;
  ticketCommentService: TicketCommentService;
  ticketStatusService: TicketStatusService;
  ticketReferenceService: TicketReferenceService;
  dataRequestService: DataRequestService;
  ticketSystemUserService: TicketSystemUserService;
  submissionUploadService: SubmissionUploadService;
  downloadService: DownloadService;
  userService: UserService;
  ticketTagRepository: TicketTagRepository;
  boardTicketService: BoardTicketService;

  /**
   * Creates an instance of TicketService.
   *
   * @param {IDBConnection} connection - Database connection object.
   * @memberof TicketService
   */
  constructor(connection: IDBConnection) {
    super(connection);
    this.teamService = new TeamService(connection);
    this.ticketRepository = new TicketRepository(connection);
    this.ticketCommentService = new TicketCommentService(connection);
    this.ticketStatusService = new TicketStatusService(connection);
    this.ticketReferenceService = new TicketReferenceService(connection);
    this.dataRequestService = new DataRequestService(connection);
    this.ticketSystemUserService = new TicketSystemUserService(connection);
    this.submissionUploadService = new SubmissionUploadService(connection);
    this.downloadService = new DownloadService(connection);
    this.userService = new UserService(connection);
    this.ticketTagRepository = new TicketTagRepository(connection);
    this.boardTicketService = new BoardTicketService(connection);
  }

  /**
   * Create a new ticket and write its initial status entry.
   *
   * When administrator recipients are configured, a `ticket-created-notification` job is queued in this
   * transaction: it exists only if the ticket commits, and the email is sent by the worker after commit, so a
   * BC Notify failure never fails ticket creation. A failure to queue the job fails the transaction.
   *
   * @param {CreateTicketRequest} ticket - Ticket payload to create.
   * @returns {Promise<Ticket>} The newly created ticket.
   * @memberof TicketService
   */
  async createTicket(ticket: CreateTicketRequest): Promise<Ticket> {
    const { systemUserIds, ...ticketData } = ticket;

    // Ticket creation always provisions a dedicated ticket team plus a unique ticket slug.
    const team = await this.createTicketTeam({ systemUserIds: systemUserIds ?? [] });

    // The slug lock is held until commit; it must be taken before the latest slug is read.
    await this.ticketRepository.lockTicketSlugGeneration();
    const slug = await this.ticketRepository.getNextTicketSlug();

    const createdTicket = await this.ticketRepository.insertTicket({
      ...ticketData,
      team_id: team.team_id,
      ticket_slug: slug
    });

    // Initialize status history with the ticket's initial status.
    await this.ticketStatusService.insertTicketStatus(createdTicket.ticket_id, createdTicket.status);

    if (TicketService.dependencies.getBcNotifyAdminRecipients().length > 0) {
      await TicketService.dependencies.publishTicketCreatedNotificationJob(this.connection, {
        ticketId: createdTicket.ticket_id
      });
    }

    return createdTicket;
  }

  /**
   * Create an internal team record for ticket ownership.
   *
   * @param {{ systemUserIds: number[] }} params - System user IDs to add as initial team members.
   * @returns {Promise<Team>} Created ticket ownership team.
   * @memberof TicketService
   */
  private async createTicketTeam({ systemUserIds }: { systemUserIds: number[] }): Promise<Team> {
    // Ticket team membership is explicit input from ticket creation only.
    // Data-request flows intentionally do not backfill requester identifiers onto ticket teams.
    const team = await this.teamService.createTeam({
      name: `Ticket Team ${v4()}`,
      description: 'Auto-generated team for ticket system users.',
      system_user_ids: systemUserIds
    });

    return team;
  }

  /**
   * Get a ticket's core fields by its UUID.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<Ticket>} The ticket.
   * @throws {ApiNotFoundError} If the ticket does not exist or is deleted.
   * @memberof TicketService
   */
  async getTicketById(ticketId: string): Promise<Ticket> {
    return this.ticketRepository.getTicketById(ticketId);
  }

  /**
   * Find a ticket's core fields by its UUID.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<Ticket | null>} The ticket, or null if it does not exist or is deleted.
   * @memberof TicketService
   */
  async findTicketById(ticketId: string): Promise<Ticket | null> {
    return this.ticketRepository.findTicketById(ticketId);
  }

  /**
   * Get a ticket by its UUID with related history and assignment collections.
   *
   * The ticket's linked download versions (its data releases) are returned to system admins only.
   * Every other caller, a member of the ticket's team included, gets an empty `download_versions`
   * and causes no release query.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<TicketWithHistory>} Ticket core fields with status log, comments, references, data requests,
   *   submission uploads, download versions and ticket system users.
   * @memberof TicketService
   */
  async getTicket(ticketId: string): Promise<TicketWithHistory> {
    // Resolved before the parallel reads so the release read is issued for system admins only.
    const isSystemAdministrator = await this.userService.isSystemAdministrator();

    // Read all timeline/relationship collections in parallel to keep detail view latency predictable.
    const [
      ticket,
      statuses,
      comments,
      references,
      dataRequests,
      submissionUploads,
      downloadVersions,
      ticketSystemUsers
    ] = await Promise.all([
      this.ticketRepository.getTicketById(ticketId),
      this.ticketStatusService.getTicketStatus(ticketId),
      this.ticketCommentService.getTicketComments(ticketId),
      this.ticketReferenceService.getTicketReferencesForTicket(ticketId),
      this.dataRequestService.findDataRequestsByTicketId(ticketId),
      this.submissionUploadService.findSubmissionUploadsByTicketId(ticketId),
      isSystemAdministrator ? this.downloadService.findDownloadVersionsByTicketId(ticketId) : [],
      this.ticketSystemUserService.getActiveTicketSystemUsersByTicketId(ticketId)
    ]);

    return {
      ...ticket,
      statuses,
      comments,
      references,
      data_requests: dataRequests,
      submission_uploads: submissionUploads,
      download_versions: downloadVersions,
      ticket_system_users: ticketSystemUsers
    };
  }

  /**
   * Add references linking this ticket to one or more target tickets.
   *
   * @param {string} ticketId - Source ticket UUID.
   * @param {CreateTicketReferenceRequest} payload - Ticket reference payload.
   * @returns {Promise<TicketReference[]>} Created ticket references.
   * @memberof TicketService
   */
  async createTicketReference(ticketId: string, payload: CreateTicketReferenceRequest): Promise<TicketReference[]> {
    return Promise.all(
      payload.references.map((reference) =>
        this.ticketReferenceService.createTicketReference({
          source_ticket_id: ticketId,
          target_ticket_id: reference.target_ticket_id,
          relationship: reference.relationship
        })
      )
    );
  }

  /**
   * Delete a ticket reference by identifier.
   *
   * @param {string} ticketId - Ticket UUID.
   * @param {string} ticketReferenceId - Ticket reference UUID.
   * @returns {Promise<void>}
   * @memberof TicketService
   */
  async deleteTicketReference(ticketId: string, ticketReferenceId: string): Promise<void> {
    await this.ticketReferenceService.deleteTicketReference(ticketId, ticketReferenceId);
  }

  /**
   * List tickets with optional filters.
   *
   * @param {TicketFilters} [filters] - Optional ticket list filters.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination options.
   * @returns {Promise<Ticket[]>} Matching tickets.
   * @memberof TicketService
   */
  async getTickets(filters?: TicketFilters, pagination?: ApiPaginationOptions): Promise<Ticket[]> {
    return this.ticketRepository.getTickets(filters, pagination);
  }

  /**
   * List tickets with their admin-only tags, with optional filters. Administrative callers only.
   *
   * @param {TicketFilters} [filters] - Optional ticket list filters, including `tag_ids` (any match).
   * @param {ApiPaginationOptions} [pagination] - Optional pagination options.
   * @returns {Promise<TicketWithTags[]>} Matching tickets with tags.
   * @memberof TicketService
   */
  async getTicketsWithTags(filters?: TicketFilters, pagination?: ApiPaginationOptions): Promise<TicketWithTags[]> {
    return this.ticketRepository.getTicketsWithTags(filters, pagination);
  }

  /**
   * Count tickets with optional filters.
   *
   * @param {TicketFilters} [filters] - Optional ticket list filters.
   * @returns {Promise<number>} Total count of matching tickets.
   * @memberof TicketService
   */
  async getTicketsCount(filters?: TicketFilters): Promise<number> {
    return this.ticketRepository.getTicketsCount(filters);
  }

  /**
   * Update ticket fields, including status when provided.
   *
   * @param {string} ticketId - Ticket UUID.
   * @param {UpdateTicketRequest} ticket - Partial ticket update payload.
   * @returns {Promise<Ticket>} Updated ticket record.
   * @memberof TicketService
   */
  async updateTicket(ticketId: string, ticket: UpdateTicketRequest): Promise<Ticket> {
    // Closing is gated by linked data-request workflow state, and by data releases still to be decided.
    if (ticket.status === 'closed') {
      const dataRequests = await this.dataRequestService.findDataRequestsByTicketId(ticketId);
      this.assertCanCloseTicket(dataRequests.map((dataRequest) => dataRequest.status));
      await this.assertNoBlockingDataReleases(ticketId, 'close');
    }

    const updates = Object.fromEntries(
      Object.entries({
        subject: ticket.subject,
        description: ticket.description,
        priority: ticket.priority,
        status: ticket.status
      }).filter(([, value]) => value !== undefined)
    );

    if (Object.keys(updates).length === 0) {
      throw new HTTP400('No fields provided for update');
    }

    const updatedTicket = await this.ticketRepository.updateTicket(ticketId, updates);

    // Record every explicit status change in status history.
    if (ticket.status !== undefined) {
      await this.ticketStatusService.insertTicketStatus(ticketId, ticket.status);
    }

    return updatedTicket;
  }

  /**
   * Assert that a ticket can be closed based on linked data-request statuses.
   *
   * @private
   * @param {PolicyStatus[]} dataRequestStatuses - Linked statuses.
   * @returns {void}
   * @memberof TicketService
   */
  private assertCanCloseTicket(dataRequestStatuses: PolicyStatus[]): void {
    // Tickets can only be closed once linked requests are fully resolved.
    // requested and reviewed are treated as "unaddressed".
    const blockedStatuses = new Set(['requested', 'reviewed']);
    const hasBlockedStatuses = dataRequestStatuses.some((status) => blockedStatuses.has(status));

    if (hasBlockedStatuses) {
      throw new HTTP400('Cannot close tickets that have unaddressed data requests');
    }
  }

  /**
   * Assert that no data release on a ticket stands in the way of closing or deleting it.
   *
   * A release is decided, and an approved one revoked, from its ticket only. A pending release on a closed ticket
   * leaves the open queue, so it blocks closing and deleting: an admin approves or denies it first. An approved
   * release on a deleted ticket would stay served with nothing left to revoke it from, so it blocks deleting: an
   * admin resets and denies it first. Releases of the downloads in `withdrawnDownloadIds` are not counted: the
   * caller withdraws them itself.
   *
   * This is checked when the ticket is closed or deleted only: a decision reset to pending, or a data request
   * approved, on a ticket that is already closed still leaves a pending release there, decidable from the closed
   * ticket. The read takes no lock, so a decision reset that commits between this check and the delete can leave
   * a pending release on a deleted ticket; it is never served.
   *
   * @private
   * @param {string} ticketId - Ticket UUID.
   * @param {'close' | 'delete'} action - What is being done to the ticket.
   * @param {string[]} [withdrawnDownloadIds=[]] - Downloads whose releases the caller withdraws.
   * @returns {Promise<void>}
   * @memberof TicketService
   */
  private async assertNoBlockingDataReleases(
    ticketId: string,
    action: 'close' | 'delete',
    withdrawnDownloadIds: string[] = []
  ): Promise<void> {
    const downloadVersions = await this.downloadService.findDownloadVersionsByTicketId(ticketId);
    const decisions = downloadVersions
      .filter((downloadVersion) => !withdrawnDownloadIds.includes(downloadVersion.download_id))
      .map((downloadVersion) => downloadVersion.decision);

    if (decisions.includes('pending')) {
      throw new HTTP400(`Cannot ${action} tickets that have undecided data releases`);
    }

    if (action === 'delete' && decisions.includes('approved')) {
      throw new HTTP400('Cannot delete tickets that have approved data releases. Reset and deny them first.');
    }
  }

  /**
   * Soft delete an active ticket, its linked data requests, and its tag links.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<void>}
   * @memberof TicketService
   */
  async deleteTicket(ticketId: string): Promise<void> {
    // Delete uses the same "unaddressed request" gate as close.
    const dataRequests = await this.dataRequestService.findDataRequestsByTicketId(ticketId);
    this.assertCanDeleteTicket(dataRequests.map((dataRequest) => dataRequest.status));
    // Deleting a data request withdraws its download's releases, so only other pending or approved releases block.
    await this.assertNoBlockingDataReleases(
      ticketId,
      'delete',
      dataRequests.map((dataRequest) => dataRequest.download_id)
    );

    await Promise.all(
      dataRequests.map((dataRequest) => this.dataRequestService.deleteDataRequest(dataRequest.data_request_id))
    );

    await this.ticketTagRepository.deleteTicketTagsByTicketId(ticketId);
    await this.boardTicketService.deleteBoardTicketsByTicketId(ticketId);
    await this.ticketRepository.deleteTicket(ticketId);
  }

  /**
   * Assert that a ticket can be deleted based on linked data-request statuses.
   *
   * @private
   * @param {PolicyStatus[]} dataRequestStatuses - Linked statuses.
   * @returns {void}
   * @memberof TicketService
   */
  private assertCanDeleteTicket(dataRequestStatuses: PolicyStatus[]): void {
    // Prevent deletion while linked requests are still in progress.
    const blockedStatuses = new Set(['requested', 'reviewed']);
    const hasBlockedStatuses = dataRequestStatuses.some((status) => blockedStatuses.has(status));

    if (hasBlockedStatuses) {
      throw new HTTP400('Cannot delete tickets that have unaddressed data requests');
    }
  }
}
