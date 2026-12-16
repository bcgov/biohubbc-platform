import { Knex } from 'knex';
import { SQL } from 'sql-template-strings';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import {
  CreateTicketPayload,
  Ticket,
  TicketFilters,
  TicketSlug,
  TicketWithTags,
  UpdateTicketRequest
} from '../models/ticket';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import { activeTicketTagsJson } from './sql-fragments';

const TICKET_COLUMNS = [
  'ticket_id',
  'ticket_slug',
  'subject',
  'description',
  'team_id',
  'create_date',
  'priority',
  'status'
] as const;

export class TicketRepository extends BaseRepository {
  /**
   * Apply ticket filters to a base ticket query.
   *
   * @param {Knex.QueryBuilder} query
   * @param {TicketFilters} [filters]
   * @returns {Knex.QueryBuilder}
   * @memberof TicketRepository
   */
  applyFilters(query: Knex.QueryBuilder, filters?: TicketFilters): Knex.QueryBuilder {
    if (filters?.team_ids !== undefined) {
      query = filters.team_ids.length === 0 ? query.whereRaw('false') : query.whereIn('team_id', filters.team_ids);
    }

    if (filters?.status) {
      query = query.andWhere('status', filters.status);
    }

    if (filters?.search) {
      const search = `%${filters.search}%`;

      query = query.andWhere((builder) => {
        builder.whereILike('subject', search).orWhereILike('ticket_slug', search).orWhereILike('description', search);
      });
    }

    if (filters?.tag_ids !== undefined) {
      // Any match: the ticket has at least one active link to an active tag in the filter.
      const knex = getKnex();
      const tagIds = filters.tag_ids;

      query =
        tagIds.length === 0
          ? query.whereRaw('false')
          : query.whereExists(
              knex('ticket_tag')
                .select(knex.raw('1'))
                .join('tag', 'tag.tag_id', 'ticket_tag.tag_id')
                .whereRaw('ticket_tag.ticket_id = ticket.ticket_id')
                .whereIn('ticket_tag.tag_id', tagIds)
                .whereNull('ticket_tag.record_end_date')
                .whereNull('tag.record_end_date')
            );
    }

    return query;
  }

  /**
   * Serialize ticket slug generation until the transaction ends.
   *
   * Must run as its own statement before {@link getNextTicketSlug}: a statement's snapshot is taken before
   * any lock it acquires, so reading the latest slug in the locking statement could miss a ticket that a
   * concurrent transaction committed while this one waited, and generate the same slug.
   *
   * @returns {Promise<void>} Resolves once the lock is held.
   * @memberof TicketRepository
   */
  async lockTicketSlugGeneration(): Promise<void> {
    const sqlStatement = SQL`SELECT pg_advisory_xact_lock(hashtext('ticket_slug_generation'));`;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Generate the next unique ticket slug for the current UTC day in DDDNNNNN format.
   *
   * The caller must hold {@link lockTicketSlugGeneration} in the same transaction until the ticket is
   * inserted, which guarantees uniqueness without retries.
   *
   * The day's highest slug is read as a range on the unique slug index, newest first, so the read
   * does not grow with the number of tickets. It runs while the slug lock is held, and a scheduler
   * tick runs it once per due schedule.
   *
   * @returns {Promise<string>} Next ticket slug.
   * @throws {ApiExecuteSQLError} If slug generation fails.
   * @memberof TicketRepository
   */
  async getNextTicketSlug(): Promise<string> {
    const sqlStatement = SQL`
      WITH day_context AS (
        SELECT TO_CHAR((now() AT TIME ZONE 'UTC')::date, 'DDD') AS day_of_year
      ),
      latest AS (
        SELECT
          COALESCE(
            (
              SELECT RIGHT(ticket_slug, 5)::integer
              FROM ticket
              WHERE ticket_slug >= day_context.day_of_year || '00000'
                AND ticket_slug <= day_context.day_of_year || '99999'
              ORDER BY ticket_slug DESC
              LIMIT 1
            ),
            -1
          ) AS last_value
        FROM day_context
      ),
      next_value AS (
        SELECT
          day_context.day_of_year,
          latest.last_value + 1 AS next_sequence
        FROM day_context, latest
      )
      SELECT
        day_of_year || LPAD(next_sequence::text, 5, '0') AS ticket_slug
      FROM next_value;
    `;

    const response = await this.connection.sql(sqlStatement, TicketSlug);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to generate ticket slug', [
        'TicketRepository->getNextTicketSlug',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0].ticket_slug;
  }

  /**
   * Insert a new ticket record.
   *
   * @param {CreateTicketPayload} ticket - Ticket payload to persist with resolved team ID and generated slug.
   * @returns {Promise<Ticket>} The created ticket record.
   * @throws {ApiExecuteSQLError} If the insert does not affect exactly one row.
   * @memberof TicketRepository
   */
  async insertTicket(ticket: CreateTicketPayload): Promise<Ticket> {
    const knex = getKnex();
    const query = knex
      .table('ticket')
      .insert({
        subject: ticket.subject,
        description: ticket.description ?? null,
        team_id: ticket.team_id,
        ticket_slug: ticket.ticket_slug,
        priority: ticket.priority
      })
      .returning(TICKET_COLUMNS);

    const response = await this.connection.knex(query, Ticket);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert ticket record', [
        'TicketRepository->insertTicket',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get a single active ticket by UUID.
   *
   * Behavior:
   * - resolves the current active ticket record for a ticket id
   * - distinguishes "not found" from data-integrity anomalies
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<Ticket>} Matching ticket record.
   * @throws {ApiNotFoundError} If no matching active ticket exists.
   * @throws {ApiExecuteSQLError} If an unexpected row count is returned.
   * @memberof TicketRepository
   */
  async getTicketById(ticketId: string): Promise<Ticket> {
    const knex = getKnex();
    const query = knex.table('ticket').select(TICKET_COLUMNS).where('ticket_id', ticketId).whereNull('record_end_date');

    const response = await this.connection.knex(query, Ticket);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Ticket not found', ['TicketRepository->getTicketById', { ticketId }]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get ticket record', [
        'TicketRepository->getTicketById',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Find a single active ticket by UUID.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<Ticket | null>} The ticket, or null if it does not exist or is deleted.
   * @memberof TicketRepository
   */
  async findTicketById(ticketId: string): Promise<Ticket | null> {
    const knex = getKnex();
    const query = knex.table('ticket').select(TICKET_COLUMNS).where('ticket_id', ticketId).whereNull('record_end_date');

    const response = await this.connection.knex(query, Ticket);

    return response.rows[0] ?? null;
  }

  /**
   * List active tickets with optional filters.
   *
   * @param {TicketFilters} [filters] - Optional list filters.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination options.
   * @returns {Promise<Ticket[]>} Matching tickets.
   * @memberof TicketRepository
   */
  async getTickets(filters?: TicketFilters, pagination?: ApiPaginationOptions): Promise<Ticket[]> {
    const knex = getKnex();
    let query = knex.table('ticket').select(TICKET_COLUMNS).whereNull('record_end_date');
    query = this.applyFilters(query, filters);
    query = this.applyPagination(query, pagination);

    const response = await this.connection.knex(query, Ticket);

    return response.rows;
  }

  /**
   * List active tickets with their active admin-only tags, with optional filters.
   *
   * @param {TicketFilters} [filters] - Optional list filters.
   * @param {ApiPaginationOptions} [pagination] - Optional pagination options.
   * @returns {Promise<TicketWithTags[]>} Matching tickets with tags.
   * @memberof TicketRepository
   */
  async getTicketsWithTags(filters?: TicketFilters, pagination?: ApiPaginationOptions): Promise<TicketWithTags[]> {
    const knex = getKnex();
    let query = knex
      .table('ticket')
      .select([...TICKET_COLUMNS, knex.raw(`${activeTicketTagsJson('ticket.ticket_id')} AS tags`)])
      .whereNull('record_end_date');
    query = this.applyFilters(query, filters);
    query = this.applyPagination(query, pagination);

    const response = await this.connection.knex(query, TicketWithTags);

    return response.rows;
  }

  /**
   * Count active tickets with optional filters.
   *
   * @param {TicketFilters} [filters] - Optional list filters.
   * @returns {Promise<number>} Total number of matching tickets.
   * @memberof TicketRepository
   */
  async getTicketsCount(filters?: TicketFilters): Promise<number> {
    const knex = getKnex();
    let query = knex.table('ticket').whereNull('record_end_date').select(knex.raw('count(*)::integer as count'));
    query = this.applyFilters(query, filters);

    const response = await this.connection.knex(query);

    return response.rows[0]?.count ?? 0;
  }

  /**
   * Update editable fields for a ticket, including status when provided.
   *
   * @param {string} ticketId - Ticket UUID.
   * @param {UpdateTicketRequest} ticket - Partial update payload.
   * @returns {Promise<Ticket>} Updated ticket record.
   * @throws {ApiExecuteSQLError} If the update does not affect exactly one row.
   * @memberof TicketRepository
   */
  async updateTicket(ticketId: string, ticket: UpdateTicketRequest): Promise<Ticket> {
    const knex = getKnex();
    const query = knex
      .table('ticket')
      .update({
        subject: ticket.subject,
        description: ticket.description,
        priority: ticket.priority,
        status: ticket.status
      })
      .where('ticket_id', ticketId)
      .whereNull('record_end_date')
      .returning(TICKET_COLUMNS);

    const response = await this.connection.knex(query, Ticket);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update ticket record', [
        'TicketRepository->updateTicket',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Soft delete an active ticket by UUID.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<Ticket>} Deleted ticket record.
   * @throws {ApiExecuteSQLError} If the delete does not affect exactly one row.
   * @memberof TicketRepository
   */
  async deleteTicket(ticketId: string): Promise<Ticket> {
    const knex = getKnex();
    const query = knex
      .table('ticket')
      .update({ record_end_date: knex.fn.now() })
      .where('ticket_id', ticketId)
      .whereNull('record_end_date')
      .returning(TICKET_COLUMNS);

    const response = await this.connection.knex(query, Ticket);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to delete ticket record', [
        'TicketRepository->deleteTicket',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }
}
