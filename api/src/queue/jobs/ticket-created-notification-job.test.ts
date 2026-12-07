import { expect } from 'chai';
import { describe } from 'mocha';
import { Writable } from 'node:stream';
import { inspect } from 'node:util';
import PgBoss from 'pg-boss';
import sinon from 'sinon';
import winston from 'winston';
import { getMockDBConnection } from '../../__mocks__/db';
import * as db from '../../database/db';
import { BcNotifyError } from '../../errors/bc-notify-error';
import { Ticket } from '../../models/ticket';
import { BcNotifyService } from '../../services/bc-notify-service';
import { TicketService } from '../../services/ticket-service';
import {
  ITicketCreatedNotificationJobData,
  ticketCreatedNotificationFailedHandler,
  ticketCreatedNotificationJobDependencies,
  ticketCreatedNotificationJobHandler,
  validateTicketCreatedNotificationConfig
} from './ticket-created-notification-job';

const RECIPIENTS = ['admin-one@example.com', 'admin-two@example.com'];

const TICKET: Ticket = {
  ticket_id: 'ticket-1',
  ticket_slug: '18200007',
  subject: 'New Submission',
  description: 'Submission ID: 42',
  team_id: 'team-1',
  create_date: '2026-07-01T18:15:00.000Z',
  priority: 'medium',
  status: 'open'
};

const JOB = { id: 'job-1', data: { ticketId: 'ticket-1' } } as PgBoss.Job<ITicketCreatedNotificationJobData>;

/**
 * Collect everything logged while `run` executes, as the raw entries winston receives.
 *
 * @param {() => Promise<void>} run The code to observe.
 * @return {*}  {Promise<Record<string, unknown>[]>}
 */
const captureLogs = async (run: () => Promise<void>): Promise<Record<string, unknown>[]> => {
  const entries: Record<string, unknown>[] = [];
  const transport = new winston.transports.Stream({
    level: 'silly',
    stream: new Writable({
      objectMode: true,
      write: (entry, _encoding, callback) => {
        entries.push(entry);
        callback();
      }
    })
  });
  winston.loggers.get('default').add(transport);

  try {
    await run();
  } finally {
    winston.loggers.get('default').remove(transport);
  }

  return entries;
};

/**
 * Await a promise that is expected to reject, and return what it rejected with.
 *
 * @param {Promise<unknown>} promise The promise.
 * @return {*}  {Promise<unknown>}
 */
const captureRejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  expect.fail('Expected the promise to reject');
};

describe('ticket-created-notification-job', () => {
  let connection: ReturnType<typeof getMockDBConnection>;
  let getRecipientsStub: sinon.SinonStub;
  let getAppBaseUrlStub: sinon.SinonStub;
  let findTicketStub: sinon.SinonStub;
  let sendEmailStub: sinon.SinonStub;

  beforeEach(() => {
    connection = getMockDBConnection({
      open: sinon.stub().resolves(),
      commit: sinon.stub().resolves(),
      rollback: sinon.stub().resolves(),
      release: sinon.stub()
    });
    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(connection);
    getRecipientsStub = sinon
      .stub(ticketCreatedNotificationJobDependencies, 'getBcNotifyAdminRecipients')
      .returns(RECIPIENTS);
    getAppBaseUrlStub = sinon
      .stub(ticketCreatedNotificationJobDependencies, 'getAppBaseUrl')
      .returns('https://biohub.example.gov.bc.ca');
    findTicketStub = sinon.stub(TicketService.prototype, 'findTicketById').resolves(TICKET);
    sendEmailStub = sinon.stub(BcNotifyService.prototype, 'sendEmail').resolves('notify-1');
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('ticketCreatedNotificationJobHandler', () => {
    it('emails every recipient about the ticket after releasing its connection', async () => {
      await ticketCreatedNotificationJobHandler([JOB]);

      expect(findTicketStub.calledOnceWithExactly('ticket-1')).to.be.true;
      expect(sendEmailStub.args).to.deep.equal([
        [
          {
            recipients: RECIPIENTS,
            subject: 'BioHub: new ticket 18200007',
            body: [
              'A new ticket was created in BioHub.',
              '',
              'Subject: New Submission',
              'Created: 2026-07-01 11:15 Pacific Time',
              'Link: https://biohub.example.gov.bc.ca/admin/tickets/ticket-1'
            ].join('\n')
          }
        ]
      ]);
      expect((connection.commit as sinon.SinonStub).calledOnce).to.be.true;
      expect((connection.release as sinon.SinonStub).calledBefore(sendEmailStub)).to.be.true;
    });

    it('logs and completes without sending when the ticket no longer exists', async () => {
      findTicketStub.resolves(null);

      const entries = await captureLogs(() => ticketCreatedNotificationJobHandler([JOB]));

      const warning = entries.find((entry) => entry.message === 'Ticket no longer exists; nothing sent');
      expect({ level: warning?.level, jobId: warning?.jobId, ticketId: warning?.ticketId }).to.deep.equal({
        level: 'warn',
        jobId: 'job-1',
        ticketId: 'ticket-1'
      });
      expect(sendEmailStub.callCount).to.equal(0);
    });

    it('completes without reading the ticket when no recipients are configured', async () => {
      getRecipientsStub.returns([]);

      await ticketCreatedNotificationJobHandler([JOB]);

      expect(findTicketStub.callCount).to.equal(0);
      expect(sendEmailStub.callCount).to.equal(0);
    });

    it('rethrows a failed send so pg-boss retries the job', async () => {
      const sendError = new BcNotifyError('BC Notify responded with status 503: Service unavailable', 503);
      sendEmailStub.rejects(sendError);

      expect(await captureRejection(ticketCreatedNotificationJobHandler([JOB]))).to.equal(sendError);
    });

    it('logs a failure by job and ticket, with no recipient address', async () => {
      sendEmailStub.rejects(new BcNotifyError('BC Notify responded with status 503: Service unavailable', 503));

      const entries = await captureLogs(async () => {
        await captureRejection(ticketCreatedNotificationJobHandler([JOB]));
      });

      const failure = entries.find((entry) => entry.message === 'Ticket created notification failed');
      expect({
        label: failure?.label,
        jobId: failure?.jobId,
        ticketId: failure?.ticketId,
        reason: failure?.reason
      }).to.deep.equal({
        label: 'ticketCreatedNotificationJobHandler',
        jobId: 'job-1',
        ticketId: 'ticket-1',
        reason: 'BC Notify responded with status 503: Service unavailable'
      });
      expect(inspect(entries, { depth: null })).not.to.include('@example.com');
    });

    it('logs a failure that is not an Error with an unknown reason', async () => {
      sendEmailStub.rejects({ code: 'ECONNRESET' });

      const entries = await captureLogs(async () => {
        await captureRejection(ticketCreatedNotificationJobHandler([JOB]));
      });

      const failure = entries.find((entry) => entry.message === 'Ticket created notification failed');
      expect(failure?.reason).to.equal('unknown error');
    });

    it('logs a sent notification by its notifyId and address count only', async () => {
      const entries = await captureLogs(() => ticketCreatedNotificationJobHandler([JOB]));

      const sent = entries.find((entry) => entry.message === 'Ticket created notification sent');
      expect({ notifyId: sent?.notifyId, addressCount: sent?.addressCount }).to.deep.equal({
        notifyId: 'notify-1',
        addressCount: 2
      });
      expect(inspect(entries, { depth: null })).not.to.include('@example.com');
    });
  });

  describe('validateTicketCreatedNotificationConfig', () => {
    it('reads APP_HOST when administrator recipients are configured', () => {
      validateTicketCreatedNotificationConfig();

      expect(getAppBaseUrlStub.calledOnce).to.be.true;
    });

    it('rejects an unusable APP_HOST when administrator recipients are configured', () => {
      getAppBaseUrlStub.throws(new Error('APP_HOST must be set to build links to the BioHub frontend'));

      expect(() => validateTicketCreatedNotificationConfig()).to.throw(
        Error,
        'APP_HOST must be set to build links to the BioHub frontend'
      );
    });

    it('leaves APP_HOST unread when no recipients are configured', () => {
      getRecipientsStub.returns([]);
      getAppBaseUrlStub.throws(new Error('APP_HOST must be set to build links to the BioHub frontend'));

      validateTicketCreatedNotificationConfig();

      expect(getAppBaseUrlStub.callCount).to.equal(0);
    });
  });

  describe('ticketCreatedNotificationFailedHandler', () => {
    it('logs the failure pg-boss recorded and completes', async () => {
      const output = { name: 'Error', message: 'BC Notify request timed out after 30000 ms', upstreamStatus: null };
      const failedJob = { ...JOB, output } as unknown as PgBoss.JobWithMetadata<ITicketCreatedNotificationJobData>;

      const entries = await captureLogs(() => ticketCreatedNotificationFailedHandler([failedJob]));

      const warning = entries.find((entry) => entry.message === 'Ticket created notification failed after all retries');
      expect({ level: warning?.level, ticketId: warning?.ticketId, output: warning?.output }).to.deep.equal({
        level: 'warn',
        ticketId: 'ticket-1',
        output
      });
    });
  });
});
