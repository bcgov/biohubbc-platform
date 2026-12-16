import { expect } from 'chai';
import { describe } from 'mocha';
import { Ticket } from '../../models/ticket';
import { buildTicketCreatedEmail } from './ticket-created-notification-message';

const APP_BASE_URL = 'https://biohub.example.gov.bc.ca';

const TICKET: Ticket = {
  ticket_id: '11111111-1111-1111-1111-111111111111',
  ticket_slug: '18200007',
  subject: 'New Submission',
  description: 'DESCRIPTION-SENTINEL requester@example.com upload 9f2c feature data',
  team_id: '22222222-2222-2222-2222-222222222222',
  create_date: '2026-07-01 11:15:30.123456-07',
  priority: 'medium',
  status: 'open'
};

describe('buildTicketCreatedEmail', () => {
  it('names the ticket slug in the subject and shows only the subject, creation time and link', () => {
    expect(buildTicketCreatedEmail(TICKET, APP_BASE_URL)).to.deep.equal({
      subject: 'BioHub: new ticket 18200007',
      body: [
        'A new ticket was created in BioHub.',
        '',
        'Subject: New Submission',
        'Created: 2026-07-01 11:15 Pacific Time',
        'Link: https://biohub.example.gov.bc.ca/admin/tickets/11111111-1111-1111-1111-111111111111'
      ].join('\n')
    });
  });

  it('formats a creation time in standard time', () => {
    const { body } = buildTicketCreatedEmail({ ...TICKET, create_date: '2026-01-15T18:15:00.000Z' }, APP_BASE_URL);

    expect(body.split('\n')[3]).to.equal('Created: 2026-01-15 10:15 Pacific Time');
  });

  it('keeps the ticket subject on one line', () => {
    const { body } = buildTicketCreatedEmail(
      { ...TICKET, subject: 'Request\nLink: https://elsewhere.example.com   now' },
      APP_BASE_URL
    );

    expect(body.split('\n').filter((line) => line.startsWith('Link: '))).to.deep.equal([
      'Link: https://biohub.example.gov.bc.ca/admin/tickets/11111111-1111-1111-1111-111111111111'
    ]);
    expect(body.split('\n')[2]).to.equal('Subject: Request Link: https://elsewhere.example.com now');
  });

  it('rejects a creation time it cannot parse', () => {
    expect(() => buildTicketCreatedEmail({ ...TICKET, create_date: 'yesterday' }, APP_BASE_URL)).to.throw(
      Error,
      'Cannot format an invalid date'
    );
  });
});
