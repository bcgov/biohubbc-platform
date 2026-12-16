// Integration test for the data release gate on closing and deleting a ticket: a ticket
// that holds a pending release cannot be closed or deleted, and one that holds an approved
// release cannot be deleted, because a release is decided and revoked from its ticket only.
//
// Pattern 1 (service + repository), transaction-rollback isolation.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadService } from '../../services/download/download-service';
import { TicketService } from '../../services/ticket-service';

describe('Ticket data release gate (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let ticketService: TicketService;
  let downloadService: DownloadService;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    ticketService = new TicketService(connection);
    downloadService = new DownloadService(connection);
    sinon
      .stub(DownloadService.dependencies, 'publishProcessDownloadJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /** A ticket with one pending release of a download that belongs to no data request, as a scheduled run leaves it. */
  async function createTicketWithPendingRelease(): Promise<{
    ticketId: string;
    downloadId: string;
    downloadVersionId: string;
  }> {
    const { policy_id } = await new DownloadPolicyService(connection).createDownloadPolicy({
      name: `Gate test policy ${randomUUID().slice(0, 8)}`,
      description: null,
      expressionId: null
    });
    const { download_id } = await downloadService.createDownload({
      policyId: policy_id,
      format: 'parquet',
      requestedBy: connection.systemUserId()
    });
    const ticket = await ticketService.createTicket({
      subject: `Gate test ${randomUUID().slice(0, 8)}`,
      description: null,
      priority: 'medium'
    });
    const version = await downloadService.rerunDownload(download_id, ticket.ticket_id, 'pending');

    return { ticketId: ticket.ticket_id, downloadId: download_id, downloadVersionId: version.download_version_id };
  }

  /** Mark the version built, so it can be approved. */
  async function markBuilt(downloadVersionId: string): Promise<void> {
    await connection.sql(SQL`
      UPDATE download_version SET status = 'ready' WHERE download_version_id = ${downloadVersionId};
    `);
  }

  async function readTicket(ticketId: string): Promise<{ status: string; is_deleted: boolean }> {
    const result = await connection.sql(SQL`
      SELECT status, record_end_date IS NOT NULL AS is_deleted FROM ticket WHERE ticket_id = ${ticketId};
    `);

    return result.rows[0];
  }

  async function expectRefused(action: Promise<unknown>, message: string): Promise<void> {
    let thrown: Error | null = null;
    try {
      await action;
    } catch (error) {
      thrown = error as Error;
    }

    expect(thrown?.message).to.equal(message);
  }

  it('refuses to close a ticket while its release is pending, and closes it once the release is denied', async () => {
    const { ticketId, downloadId, downloadVersionId } = await createTicketWithPendingRelease();

    await expectRefused(
      ticketService.updateTicket(ticketId, { status: 'closed' }),
      'Cannot close tickets that have undecided data releases'
    );
    expect((await readTicket(ticketId)).status).to.equal('open');

    await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'denied');
    await ticketService.updateTicket(ticketId, { status: 'closed' });

    expect((await readTicket(ticketId)).status).to.equal('closed');
  });

  it('refuses to delete a ticket while its release is pending', async () => {
    const { ticketId } = await createTicketWithPendingRelease();

    await expectRefused(
      ticketService.deleteTicket(ticketId),
      'Cannot delete tickets that have undecided data releases'
    );
    expect((await readTicket(ticketId)).is_deleted).to.equal(false);
  });

  it('closes but refuses to delete a ticket whose release is approved, and deletes it once the release is revoked', async () => {
    const { ticketId, downloadId, downloadVersionId } = await createTicketWithPendingRelease();
    await markBuilt(downloadVersionId);
    await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'approved');

    await ticketService.updateTicket(ticketId, { status: 'closed' });
    expect((await readTicket(ticketId)).status).to.equal('closed');

    await expectRefused(
      ticketService.deleteTicket(ticketId),
      'Cannot delete tickets that have approved data releases. Reset and deny them first.'
    );
    expect((await readTicket(ticketId)).is_deleted).to.equal(false);

    // The admin's revoke from the ticket: reset the decision, then deny.
    await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'pending');
    await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, 'denied');
    await ticketService.deleteTicket(ticketId);

    expect((await readTicket(ticketId)).is_deleted).to.equal(true);
  });
});
