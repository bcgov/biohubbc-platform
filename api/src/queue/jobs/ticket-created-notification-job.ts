import PgBoss from 'pg-boss';
import { BcNotifyService } from '../../services/bc-notify-service';
import { TicketService } from '../../services/ticket-service';
import { getAppBaseUrl } from '../../utils/app-url';
import { getBcNotifyAdminRecipients } from '../../utils/bc-notify-config';
import { getLogger } from '../../utils/logger';
import { withConnection } from '../with-connection';
import { buildTicketCreatedEmail } from './ticket-created-notification-message';

const defaultLog = getLogger('queue/jobs/ticket-created-notification-job');

/**
 * Ticket created notification job data interface.
 */
export interface ITicketCreatedNotificationJobData {
  /** The ticket that was created */
  ticketId: string;
}

/**
 * Mutable dependency bag used by tests to avoid stubbing module namespace exports under ESM.
 */
export const ticketCreatedNotificationJobDependencies = {
  getBcNotifyAdminRecipients,
  getAppBaseUrl
};

/**
 * Check that the queue can build ticket created notifications, so a misconfigured deployment fails
 * on start rather than on its first ticket.
 *
 * Every notification links to the frontend, so while administrator recipients are configured
 * `APP_HOST` must be usable. With no recipients the job sends nothing and never reads `APP_HOST`.
 *
 * @throws {Error} If recipients are configured and `APP_HOST` is unset or unusable.
 * @return {*}  {void}
 */
export const validateTicketCreatedNotificationConfig = (): void => {
  if (ticketCreatedNotificationJobDependencies.getBcNotifyAdminRecipients().length > 0) {
    ticketCreatedNotificationJobDependencies.getAppBaseUrl();
  }
};

/**
 * Email the configured administrators about one created ticket.
 *
 * The ticket is read and its connection released before the email is sent, so a slow BC Notify
 * holds no database connection. With no recipients configured, or a ticket that no longer exists,
 * the job completes without sending. Any other failure is logged by job and ticket id only, never by
 * recipient, and rethrown so pg-boss retries the job.
 *
 * @param {PgBoss.Job<ITicketCreatedNotificationJobData>} job The job to process.
 * @return {*}  {Promise<void>}
 */
const sendTicketCreatedNotification = async (job: PgBoss.Job<ITicketCreatedNotificationJobData>): Promise<void> => {
  const { ticketId } = job.data;

  try {
    const recipients = ticketCreatedNotificationJobDependencies.getBcNotifyAdminRecipients();

    if (recipients.length === 0) {
      defaultLog.info({
        label: 'ticketCreatedNotificationJobHandler',
        message: 'No administrator recipients are configured; nothing sent',
        jobId: job.id,
        ticketId
      });
      return;
    }

    const ticket = await withConnection((connection) => new TicketService(connection).findTicketById(ticketId));

    if (!ticket) {
      defaultLog.warn({
        label: 'ticketCreatedNotificationJobHandler',
        message: 'Ticket no longer exists; nothing sent',
        jobId: job.id,
        ticketId
      });
      return;
    }

    const email = buildTicketCreatedEmail(ticket, ticketCreatedNotificationJobDependencies.getAppBaseUrl());
    const notifyId = await new BcNotifyService().sendEmail({ recipients, ...email });

    defaultLog.info({
      label: 'ticketCreatedNotificationJobHandler',
      message: 'Ticket created notification sent',
      jobId: job.id,
      ticketId,
      notifyId,
      addressCount: recipients.length
    });
  } catch (error) {
    defaultLog.error({
      label: 'ticketCreatedNotificationJobHandler',
      message: 'Ticket created notification failed',
      jobId: job.id,
      ticketId,
      reason: error instanceof Error ? error.message : 'unknown error',
      error
    });

    throw error; // pg-boss retries per queue config; terminal failure lands in DLQ
  }
};

/**
 * Email the configured administrators about each created ticket.
 *
 * The queue is worked with pg-boss's default batch size of one, because pg-boss fails every job of a
 * batch when the handler rejects, and a larger batch would re-send emails that had already gone out.
 *
 * @param {PgBoss.Job<ITicketCreatedNotificationJobData>[]} jobs The jobs to process.
 * @return {*}  {Promise<void>}
 */
export const ticketCreatedNotificationJobHandler: PgBoss.WorkHandler<ITicketCreatedNotificationJobData> = async (
  jobs
) => {
  await Promise.all(jobs.map(sendTicketCreatedNotification));
};

/**
 * Dead Letter Queue handler for failed ticket created notification jobs.
 *
 * Log-only: the ticket exists and is visible on the admin tickets screen; only its email is lost.
 * `output` is the failure pg-boss recorded, which the BC Notify client builds without the API key or
 * any recipient address.
 *
 * @param {PgBoss.JobWithMetadata<ITicketCreatedNotificationJobData>[]} jobs The failed jobs (post-retry).
 * @return {*}  {Promise<void>}
 */
export const ticketCreatedNotificationFailedHandler: PgBoss.WorkWithMetadataHandler<
  ITicketCreatedNotificationJobData
> = (jobs) => {
  for (const job of jobs) {
    defaultLog.warn({
      label: 'ticketCreatedNotificationFailedHandler',
      message: 'Ticket created notification failed after all retries',
      jobId: job.id,
      ticketId: job.data.ticketId,
      output: job.output
    });
  }

  return Promise.resolve();
};
