import { Ticket } from '../../models/ticket';
import { formatPacificTime } from '../../utils/pacific-time';

/**
 * Build the plain-text email that tells administrators a ticket was created.
 *
 * Only the slug, subject, creation time and id are read, so the description and anything that
 * identifies a requester, an upload or a feature cannot reach the email. The output depends only on
 * its inputs, so a retried job sends identical content, which BC Notify recognizes as a duplicate
 * within its deduplication window.
 *
 * @param {Pick<Ticket, 'ticket_id' | 'ticket_slug' | 'subject' | 'create_date'>} ticket The new ticket.
 * @param {string} appBaseUrl The frontend's origin, with no trailing slash.
 * @throws {Error} If the ticket's creation time cannot be parsed.
 * @return {*}  {{ subject: string; body: string }}
 */
export const buildTicketCreatedEmail = (
  ticket: Pick<Ticket, 'ticket_id' | 'ticket_slug' | 'subject' | 'create_date'>,
  appBaseUrl: string
): { subject: string; body: string } => {
  // A subject is a single line; collapsing it stops a line break in it from passing for another field.
  const ticketSubject = ticket.subject.replace(/\s+/g, ' ').trim();

  return {
    subject: `BioHub: new ticket ${ticket.ticket_slug}`,
    body: [
      'A new ticket was created in BioHub.',
      '',
      `Subject: ${ticketSubject}`,
      `Created: ${formatPacificTime(new Date(ticket.create_date))}`,
      `Link: ${appBaseUrl}/admin/tickets/${ticket.ticket_id}`
    ].join('\n')
  };
};
