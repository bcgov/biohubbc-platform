import { SubmissionUpload } from '../models/submission-upload';

/**
 * Processing lifecycle stages in execution order.
 *
 * Reprocessing from a stage supersedes the history rows of that stage and every later one, so the
 * order here decides which `submission_upload_status` rows a transition end-dates.
 */
export const SUBMISSION_UPLOAD_PROCESSING_STAGES: SubmissionUpload['status'][] = [
  'uploaded',
  'ingesting',
  'ingested',
  'reconciled',
  'promoted',
  'indexing',
  'indexed'
];

/**
 * How long a request that starts, decides, re-indexes or deletes an upload waits for a lock before it gives up.
 *
 * The wait is for the submission's uploads, or for its feature state, which the closure job holds while it waits for
 * automatic screening. The request fails after this long and is answered with a retry message, instead of waiting past
 * the gateway's timeout. The limit is for each lock, so a request that waits for two can take twice as long: an upload
 * start locks the uploads and then the feature state, and requests queued for the same row wait in two steps.
 * A PostgreSQL interval, used in `SET LOCAL lock_timeout`.
 */
export const SUBMISSION_UPLOAD_LOCK_TIMEOUT = '5s';

/**
 * Terminal failure outcomes of a processing attempt. Both are superseded when processing restarts.
 */
export const SUBMISSION_UPLOAD_FAILURE_STATUSES: SubmissionUpload['status'][] = ['invalid', 'failed'];

/**
 * Upload statuses that represent a terminal ingestion lifecycle: the final stage plus every
 * failure outcome.
 *
 * Used by queue guards (for example in `process-submission-features-job`) to
 * short-circuit work once the upload has reached a final non-retryable state.
 */
export const TERMINAL_UPLOAD_STATUSES: SubmissionUpload['status'][] = [
  'indexed',
  ...SUBMISSION_UPLOAD_FAILURE_STATUSES
];

/**
 * Processing stages during which an attempt can still end in `invalid` or `failed`: every stage
 * before the terminal `indexed`.
 */
export const ACTIVE_UPLOAD_PROCESSING_STAGES: SubmissionUpload['status'][] = SUBMISSION_UPLOAD_PROCESSING_STAGES.filter(
  (status) => !TERMINAL_UPLOAD_STATUSES.includes(status)
);

/**
 * Upload statuses from which processing is allowed to start or resume.
 *
 * Used by process-stage initialization guards to allow first-run (`uploaded`)
 * and idempotent automatic retry (`ingesting`) while rejecting failures from this
 * or any later lifecycle stage.
 */
export const PROCESS_START_STATUSES: SubmissionUpload['status'][] = ['uploaded', 'ingesting'];

/**
 * Upload statuses from which indexing is allowed to start or resume.
 *
 * Used by index-stage initialization guards to allow first-run (`reconciled`)
 * and idempotent resume (`indexing`) while rejecting terminal states.
 */
export const INDEX_START_STATUSES: SubmissionUpload['status'][] = ['reconciled', 'indexing'];

/**
 * Upload statuses from which reconciliation may start.
 *
 * Reconciliation runs inside one transaction, so there is no intermediate status to resume from.
 */
export const RECONCILE_START_STATUSES: SubmissionUpload['status'][] = ['ingested'];

/**
 * Statuses from which an administrator can re-index an upload. `failed` is accepted only after the upload reached
 * `reconciled`, because indexing needs reconciled features.
 */
export const REINDEX_START_STATUSES: SubmissionUpload['status'][] = ['indexed', 'invalid', 'failed'];
