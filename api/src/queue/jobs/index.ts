/**
 * Job queue names.
 *
 * Each queue name maps to a registered job handler.
 */
export const JobQueues = {
  /**
   * Process submission features job queue for async feature processing.
   */
  PROCESS_SUBMISSION_FEATURES: 'process-submission-features',
  /**
   * Dead letter queue for failed process-submission-features jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  PROCESS_SUBMISSION_FEATURES_FAILED: 'process-submission-features-failed',
  /**
   * Reconcile durable raw feature staging against the current submission state.
   */
  RECONCILE_SUBMISSION_FEATURES: 'reconcile-submission-features',
  /**
   * Dead letter queue for reconciliation jobs.
   */
  RECONCILE_SUBMISSION_FEATURES_FAILED: 'reconcile-submission-features-failed',
  /**
   * Malware scan queue for uploaded artifacts awaiting security scans.
   */
  MALWARE_SCAN: 'malware-scan',
  /**
   * Dead letter queue for failed malware jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  MALWARE_SCAN_FAILED: 'malware-scan-failed',
  /**
   * Process download job queue for async download packaging.
   */
  PROCESS_DOWNLOAD: 'process-download',
  /**
   * Dead letter queue for failed download jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  PROCESS_DOWNLOAD_FAILED: 'process-download-failed',
  /**
   * Process download version export job queue for async CSV export packaging keyed on the shared
   * artifact group — one packaging run per group, regardless of how many user exports attach to it.
   */
  PROCESS_DOWNLOAD_VERSION_EXPORT: 'process-download-version-export',
  /**
   * Dead letter queue for failed download version export jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  PROCESS_DOWNLOAD_VERSION_EXPORT_FAILED: 'process-download-version-export-failed',
  /**
   * Index submission features job queue for async search indexing after validation.
   */
  INDEX_SUBMISSION_FEATURES: 'index-submission-features',
  /**
   * Dead letter queue for failed index-submission-features jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  INDEX_SUBMISSION_FEATURES_FAILED: 'index-submission-features-failed',
  /**
   * Compute scope anchors queue for async anchor computation after scope creation.
   */
  COMPUTE_SCOPE_ANCHORS: 'compute-scope-anchors',
  /**
   * Dead letter queue for failed compute-scope-anchors jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  COMPUTE_SCOPE_ANCHORS_FAILED: 'compute-scope-anchors-failed',
  /**
   * Compute scope feature bitmap queue for async rebuild of a scope's granted feature ids after a policy change.
   */
  COMPUTE_SCOPE_FEATURE_BITMAP: 'compute-scope-feature-bitmap',
  /**
   * Dead letter queue for failed compute-scope-feature-bitmap jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  COMPUTE_SCOPE_FEATURE_BITMAP_FAILED: 'compute-scope-feature-bitmap-failed',
  /**
   * Compute submission feature closure queue for async reachability recomputation after indexing.
   */
  COMPUTE_SUBMISSION_FEATURE_CLOSURE: 'compute-submission-feature-closure',
  /**
   * Dead letter queue for failed compute-submission-feature-closure jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  COMPUTE_SUBMISSION_FEATURE_CLOSURE_FAILED: 'compute-submission-feature-closure-failed',
  /**
   * Recurring scheduler tick that drives due download-schedule reruns. This is the infrastructure
   * cadence (a fixed interval); each schedule's own cron_expression is the per-download cadence.
   */
  POLL_DOWNLOAD_SCHEDULES: 'poll-download-schedules',
  /**
   * Dead letter queue for failed poll-download-schedules ticks.
   * Jobs are moved here after all retries are exhausted.
   */
  POLL_DOWNLOAD_SCHEDULES_FAILED: 'poll-download-schedules-failed',
  /**
   * Recurring sweep that deletes expired map tile contexts. Housekeeping only: expiry is enforced in
   * the tile SQL on every request, so a missed tick leaves no context authorizing tiles.
   */
  DELETE_EXPIRED_MARTIN_CONTEXTS: 'delete-expired-martin-contexts',
  /**
   * Dead letter queue for failed delete-expired-martin-contexts ticks.
   * Jobs are moved here after all retries are exhausted.
   */
  DELETE_EXPIRED_MARTIN_CONTEXTS_FAILED: 'delete-expired-martin-contexts-failed',
  /**
   * Submission upload security queue — automatic security screening. Evaluates active security
   * rule expressions against a submission upload's features once it is indexed and assigns each
   * rule to its matches in submission_feature_security. Records its lifecycle in submission_upload_security.
   */
  SUBMISSION_UPLOAD_SECURITY: 'submission-upload-security',
  /**
   * Dead letter queue for failed submission-upload-security jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  SUBMISSION_UPLOAD_SECURITY_FAILED: 'submission-upload-security-failed',
  /**
   * Evaluate tag rules for one ticket and add the tags of the rules that match. Queued when a data request is linked
   * to the ticket and when its submission upload finishes processing.
   */
  EVALUATE_TICKET_TAG_RULES: 'evaluate-ticket-tag-rules',
  /**
   * Dead letter queue for failed evaluate-ticket-tag-rules jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  EVALUATE_TICKET_TAG_RULES_FAILED: 'evaluate-ticket-tag-rules-failed',
  /**
   * Apply an administrator's approval of a submission upload: publish its reconciled features and queue the
   * closure rebuild, then record the `approved` decision.
   */
  APPROVE_SUBMISSION_UPLOAD: 'approve-submission-upload',
  /**
   * Dead letter queue for failed approve-submission-upload jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  APPROVE_SUBMISSION_UPLOAD_FAILED: 'approve-submission-upload-failed',
  /**
   * Email the configured administrators that a ticket was created. Queued in the transaction that creates the
   * ticket, so a ticket that is rolled back queues nothing.
   */
  TICKET_CREATED_NOTIFICATION: 'ticket-created-notification',
  /**
   * Dead letter queue for failed ticket-created-notification jobs.
   * Jobs are moved here after all retries are exhausted.
   */
  TICKET_CREATED_NOTIFICATION_FAILED: 'ticket-created-notification-failed'
} as const;

export type JobQueueName = (typeof JobQueues)[keyof typeof JobQueues];

/**
 * Queue options for `ticket-created-notification`, used by both the API (which publishes) and the worker.
 *
 * pg-boss creates a queue with the options of whichever process creates it first and never updates them, and
 * each job copies the queue's dead letter setting when it is inserted. Both processes therefore create the
 * queue with these same options, so a publish that reaches a new database before the worker does still
 * creates a queue that dead-letters.
 */
export const TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS = {
  deadLetter: JobQueues.TICKET_CREATED_NOTIFICATION_FAILED,
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true
} as const;
