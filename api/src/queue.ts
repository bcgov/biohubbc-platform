import { defaultPoolConfig, initDBPool } from './database/db';
import { initDBConstants } from './database/db-constants';
import { initPgBoss, stopPgBoss } from './queue/pg-boss-service';
import { registerWorkers } from './queue/worker';
import { getAppBaseUrl } from './utils/app-url';
import { getBcNotifyAdminRecipients, validateBcNotifyConfig } from './utils/bc-notify-config';
import { getLogger } from './utils/logger';

const defaultLog = getLogger('queue');

/**
 * Start the queue process.
 *
 * @return {*}  {Promise<void>}
 */
const startQueue = async (): Promise<void> => {
  defaultLog.info({ label: 'startQueue', message: 'Initializing queue process' });

  // Email may be left unconfigured, but a value that is set and unusable is rejected here rather
  // than by every send. Ticket notifications link to the frontend, so emailing administrators needs
  // a usable APP_HOST.
  validateBcNotifyConfig();
  if (getBcNotifyAdminRecipients().length > 0) {
    getAppBaseUrl();
  }

  // Initialize database pool
  initDBPool(defaultPoolConfig);
  await initDBConstants();

  // Initialize pg-boss
  await initPgBoss();

  // Register job handlers
  await registerWorkers();

  defaultLog.info({ label: 'startQueue', message: 'Queue process running' });
};

/**
 * Gracefully shutdown the queue process.
 *
 * @param {string} signal - The signal that triggered the shutdown
 * @return {*}  {Promise<void>}
 */
const shutdown = async (signal: string): Promise<void> => {
  defaultLog.info({ label: 'shutdown', message: `Received ${signal}, shutting down` });
  await stopPgBoss();
  process.exit(0);
};

// Handle graceful shutdown signals
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Start the queue process
startQueue().catch((error) => {
  // An Error serializes to `{}` through the logger's JSON formatter, so the reason the queue refused
  // to start is spelled out here: this line is the only account of the failure an operator gets.
  defaultLog.error({
    label: 'startQueue',
    message: `Failed to start queue: ${error instanceof Error ? error.message : 'unknown error'}`,
    error
  });
  process.exit(1);
});
