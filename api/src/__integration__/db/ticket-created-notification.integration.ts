// Integration test for queuing the ticket created notification in the ticket's own transaction.
//
// A ticket created with administrator recipients configured queues exactly one job, visible to other
// connections only once the ticket commits; a ticket that is rolled back leaves no job behind.
//
// Unlike most DB integration tests this one COMMITS: whether another connection sees the job is the property
// under test. The committed tickets, their teams, status rows and jobs are deleted in `after`. Each job is
// deferred an hour before its ticket commits, so a queue worker running against the same database never sends
// a real email for a test ticket.
//
// Run: make test-db
// Requires: database container running with migrations applied.

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { Ticket } from '../../models/ticket';
import { JobQueues } from '../../queue/jobs';
import { initPgBoss, stopPgBoss } from '../../queue/pg-boss-service';
import { TicketService } from '../../services/ticket-service';

const NotificationJob = z.object({
  dead_letter: z.string().nullable(),
  data: z.object({ ticketId: z.string() })
});
type NotificationJob = z.infer<typeof NotificationJob>;

/**
 * Read the notification jobs queued for a ticket, as seen by `connection`.
 *
 * @param {IDBConnection} connection The connection to read on.
 * @param {string} ticketId The ticket.
 * @returns {Promise<NotificationJob[]>} The jobs, in any state.
 */
async function readNotificationJobs(connection: IDBConnection, ticketId: string): Promise<NotificationJob[]> {
  const response = await connection.sql(
    SQL`
      SELECT dead_letter, data
      FROM pgboss.job
      WHERE name = ${JobQueues.TICKET_CREATED_NOTIFICATION}
        AND data->>'ticketId' = ${ticketId}
    `,
    NotificationJob
  );

  return response.rows;
}

/**
 * Defer a ticket's notification jobs by an hour, on the ticket's own connection.
 *
 * Run before the ticket commits: a job no worker could see is then never due within the test, so a queue worker
 * on the same database leaves it alone until `after` deletes it.
 *
 * @param {IDBConnection} connection The connection that created the ticket.
 * @param {string} ticketId The ticket.
 * @returns {Promise<void>}
 */
async function deferNotificationJobs(connection: IDBConnection, ticketId: string): Promise<void> {
  await connection.sql(SQL`
    UPDATE pgboss.job
    SET start_after = now() + interval '1 hour'
    WHERE name = ${JobQueues.TICKET_CREATED_NOTIFICATION}
      AND data->>'ticketId' = ${ticketId}
  `);
}

/**
 * Read the notification jobs queued for a ticket on a connection of its own, so only committed jobs are seen.
 *
 * @param {string} ticketId The ticket.
 * @returns {Promise<NotificationJob[]>} The committed jobs, in any state.
 */
async function readCommittedNotificationJobs(ticketId: string): Promise<NotificationJob[]> {
  const connection = getAPIUserDBConnection();
  await connection.open();

  try {
    return await readNotificationJobs(connection, ticketId);
  } finally {
    await connection.commit();
    await connection.release();
  }
}

describe('Ticket created notification job (integration)', function () {
  this.timeout(30000);

  const runId = randomUUID().slice(0, 8);
  const committedTickets: Ticket[] = [];
  let getRecipientsStub: sinon.SinonStub;

  /**
   * Create a ticket and commit it.
   *
   * @param {string} label Distinguishes this test's ticket.
   * @returns {Promise<Ticket>} The committed ticket.
   */
  async function createCommittedTicket(label: string): Promise<Ticket> {
    const connection = getAPIUserDBConnection();
    await connection.open();

    try {
      const ticket = await new TicketService(connection).createTicket({
        subject: `notify-${runId}-${label}`,
        description: null,
        priority: 'medium',
        systemUserIds: []
      });
      await deferNotificationJobs(connection, ticket.ticket_id);
      await connection.commit();
      committedTickets.push(ticket);
      return ticket;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  }

  before(async () => {
    initDBPool(defaultPoolConfig);
    await initPgBoss();
  });

  beforeEach(() => {
    getRecipientsStub = sinon
      .stub(TicketService.dependencies, 'getBcNotifyAdminRecipients')
      .returns(['ticket-notify@example.invalid']);
  });

  afterEach(() => {
    sinon.restore();
  });

  after(async () => {
    const ticketIds = committedTickets.map((ticket) => ticket.ticket_id);
    const teamIds = committedTickets.map((ticket) => ticket.team_id);
    const connection = getAPIUserDBConnection();
    await connection.open();
    await connection.sql(SQL`
      DELETE FROM pgboss.job
      WHERE name IN (${JobQueues.TICKET_CREATED_NOTIFICATION}, ${JobQueues.TICKET_CREATED_NOTIFICATION_FAILED})
        AND data->>'ticketId' = ANY(${ticketIds}::text[])
    `);
    await connection.sql(SQL`DELETE FROM ticket_status WHERE ticket_id = ANY(${ticketIds}::uuid[])`);
    await connection.sql(SQL`DELETE FROM ticket WHERE ticket_id = ANY(${ticketIds}::uuid[])`);
    await connection.sql(SQL`DELETE FROM team WHERE team_id = ANY(${teamIds}::uuid[])`);
    await connection.commit();
    await connection.release();
    await stopPgBoss();
  });

  it('queues exactly one job, with its dead letter queue, once the ticket commits', async () => {
    const ticket = await createCommittedTicket('commit');

    expect(await readCommittedNotificationJobs(ticket.ticket_id)).to.deep.equal([
      { dead_letter: JobQueues.TICKET_CREATED_NOTIFICATION_FAILED, data: { ticketId: ticket.ticket_id } }
    ]);
  });

  it('leaves no job when the ticket transaction rolls back', async () => {
    const connection = getAPIUserDBConnection();
    await connection.open();

    let ticketId: string;

    try {
      const ticket = await new TicketService(connection).createTicket({
        subject: `notify-${runId}-rollback`,
        description: null,
        priority: 'medium',
        systemUserIds: []
      });
      ticketId = ticket.ticket_id;

      // The same query finds the job inside the ticket's transaction, so an empty result after rollback means
      // the job is gone, not that the query cannot find it.
      expect(await readNotificationJobs(connection, ticketId)).to.have.lengthOf(1);
      expect(await readCommittedNotificationJobs(ticketId)).to.deep.equal([]);
    } finally {
      await connection.rollback();
      await connection.release();
    }

    expect(await readCommittedNotificationJobs(ticketId)).to.deep.equal([]);
  });

  it('queues nothing when no recipients are configured', async () => {
    getRecipientsStub.returns([]);

    const ticket = await createCommittedTicket('no-recipients');

    expect(await readCommittedNotificationJobs(ticket.ticket_id)).to.deep.equal([]);
  });
});
