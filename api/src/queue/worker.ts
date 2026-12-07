import { SubmissionUpload } from '../models/submission-upload';
import { getLogger } from '../utils/logger';
import { JobQueues, TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS } from './jobs';
import {
  approveSubmissionUploadFailedHandler,
  approveSubmissionUploadJobHandler,
  IApproveSubmissionUploadJobData
} from './jobs/approve-submission-upload-job';
import {
  computeScopeAnchorsFailedHandler,
  computeScopeAnchorsJobHandler,
  IComputeScopeAnchorsJobData
} from './jobs/compute-scope-anchors-job';
import {
  computeScopeFeatureBitmapFailedHandler,
  computeScopeFeatureBitmapJobHandler,
  IComputeScopeFeatureBitmapJobData
} from './jobs/compute-scope-feature-bitmap-job';
import {
  computeSubmissionFeatureClosureFailedHandler,
  computeSubmissionFeatureClosureJobHandler,
  IComputeSubmissionFeatureClosureJobData
} from './jobs/compute-submission-feature-closure-job';
import {
  deleteExpiredMartinContextsFailedHandler,
  deleteExpiredMartinContextsJobHandler,
  IDeleteExpiredMartinContextsJobData
} from './jobs/delete-expired-martin-contexts-job';
import {
  evaluateTicketTagRulesFailedHandler,
  evaluateTicketTagRulesJobHandler,
  IEvaluateTicketTagRulesJobData
} from './jobs/evaluate-ticket-tag-rules-job';
import {
  IIndexSubmissionFeaturesJobData,
  indexSubmissionFeaturesFailedHandler,
  indexSubmissionFeaturesJobHandler
} from './jobs/index-submission-features-job';
import { IMalwareScanJobData, malwareScanFailedHandler, malwareScanJobHandler } from './jobs/malware-scan-job';
import {
  IPollDownloadSchedulesJobData,
  pollDownloadSchedulesFailedHandler,
  pollDownloadSchedulesJobHandler
} from './jobs/poll-download-schedules-job';
import {
  IProcessDownloadJobData,
  processDownloadFailedHandler,
  processDownloadJobHandler
} from './jobs/process-download-job';
import {
  processDownloadVersionExportFailedHandler,
  processDownloadVersionExportJobHandler
} from './jobs/process-download-version-export-job';
import {
  processSubmissionFeaturesFailedHandler,
  processSubmissionFeaturesJobHandler
} from './jobs/process-submission-features-job';
import {
  IReconcileSubmissionFeaturesJobData,
  reconcileSubmissionFeaturesFailedHandler,
  reconcileSubmissionFeaturesJobHandler
} from './jobs/reconcile-submission-features-job';
import {
  ISubmissionUploadSecurityJobData,
  submissionUploadSecurityFailedHandler,
  submissionUploadSecurityJobHandler
} from './jobs/submission-upload-security-job';
import {
  ITicketCreatedNotificationJobData,
  ticketCreatedNotificationFailedHandler,
  ticketCreatedNotificationJobHandler
} from './jobs/ticket-created-notification-job';
import { getPgBoss } from './pg-boss-service';
import { IProcessDownloadVersionExportJobData } from './publisher';

const defaultLog = getLogger('queue/worker');

/**
 * Mutable dependency bag used by tests to avoid stubbing module namespace exports under ESM.
 *
 * Testing convention: worker registration tests should stub this bag instead of
 * stubbing imported job modules directly.
 */
export interface WorkerDependencies {
  getPgBoss: typeof getPgBoss;
  processSubmissionFeaturesJobHandler: typeof processSubmissionFeaturesJobHandler;
  processSubmissionFeaturesFailedHandler: typeof processSubmissionFeaturesFailedHandler;
  reconcileSubmissionFeaturesJobHandler: typeof reconcileSubmissionFeaturesJobHandler;
  reconcileSubmissionFeaturesFailedHandler: typeof reconcileSubmissionFeaturesFailedHandler;
  malwareScanJobHandler: typeof malwareScanJobHandler;
  malwareScanFailedHandler: typeof malwareScanFailedHandler;
  processDownloadJobHandler: typeof processDownloadJobHandler;
  processDownloadFailedHandler: typeof processDownloadFailedHandler;
  processDownloadVersionExportJobHandler: typeof processDownloadVersionExportJobHandler;
  processDownloadVersionExportFailedHandler: typeof processDownloadVersionExportFailedHandler;
  indexSubmissionFeaturesJobHandler: typeof indexSubmissionFeaturesJobHandler;
  indexSubmissionFeaturesFailedHandler: typeof indexSubmissionFeaturesFailedHandler;
  computeScopeAnchorsJobHandler: typeof computeScopeAnchorsJobHandler;
  computeScopeAnchorsFailedHandler: typeof computeScopeAnchorsFailedHandler;
  computeScopeFeatureBitmapJobHandler: typeof computeScopeFeatureBitmapJobHandler;
  computeScopeFeatureBitmapFailedHandler: typeof computeScopeFeatureBitmapFailedHandler;
  computeSubmissionFeatureClosureJobHandler: typeof computeSubmissionFeatureClosureJobHandler;
  computeSubmissionFeatureClosureFailedHandler: typeof computeSubmissionFeatureClosureFailedHandler;
  pollDownloadSchedulesJobHandler: typeof pollDownloadSchedulesJobHandler;
  pollDownloadSchedulesFailedHandler: typeof pollDownloadSchedulesFailedHandler;
  deleteExpiredMartinContextsJobHandler: typeof deleteExpiredMartinContextsJobHandler;
  deleteExpiredMartinContextsFailedHandler: typeof deleteExpiredMartinContextsFailedHandler;
  submissionUploadSecurityJobHandler: typeof submissionUploadSecurityJobHandler;
  submissionUploadSecurityFailedHandler: typeof submissionUploadSecurityFailedHandler;
  evaluateTicketTagRulesJobHandler: typeof evaluateTicketTagRulesJobHandler;
  evaluateTicketTagRulesFailedHandler: typeof evaluateTicketTagRulesFailedHandler;
  approveSubmissionUploadJobHandler: typeof approveSubmissionUploadJobHandler;
  approveSubmissionUploadFailedHandler: typeof approveSubmissionUploadFailedHandler;
  ticketCreatedNotificationJobHandler: typeof ticketCreatedNotificationJobHandler;
  ticketCreatedNotificationFailedHandler: typeof ticketCreatedNotificationFailedHandler;
}

export const workerDependencies: WorkerDependencies = {
  getPgBoss,
  processSubmissionFeaturesJobHandler,
  processSubmissionFeaturesFailedHandler,
  reconcileSubmissionFeaturesJobHandler,
  reconcileSubmissionFeaturesFailedHandler,
  malwareScanJobHandler,
  malwareScanFailedHandler,
  processDownloadJobHandler,
  processDownloadFailedHandler,
  processDownloadVersionExportJobHandler,
  processDownloadVersionExportFailedHandler,
  indexSubmissionFeaturesJobHandler,
  indexSubmissionFeaturesFailedHandler,
  computeScopeAnchorsJobHandler,
  computeScopeAnchorsFailedHandler,
  computeScopeFeatureBitmapJobHandler,
  computeScopeFeatureBitmapFailedHandler,
  computeSubmissionFeatureClosureJobHandler,
  computeSubmissionFeatureClosureFailedHandler,
  pollDownloadSchedulesJobHandler,
  pollDownloadSchedulesFailedHandler,
  deleteExpiredMartinContextsJobHandler,
  deleteExpiredMartinContextsFailedHandler,
  submissionUploadSecurityJobHandler,
  submissionUploadSecurityFailedHandler,
  evaluateTicketTagRulesJobHandler,
  evaluateTicketTagRulesFailedHandler,
  approveSubmissionUploadJobHandler,
  approveSubmissionUploadFailedHandler,
  ticketCreatedNotificationJobHandler,
  ticketCreatedNotificationFailedHandler
};

/**
 * Register all job handlers with pg-boss.
 *
 * Add new job handler registrations here as they are created.
 *
 * @return {*}  {Promise<void>}
 */
export const registerWorkers = async (): Promise<void> => {
  const boss = workerDependencies.getPgBoss();

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.PROCESS_SUBMISSION_FEATURES_FAILED);

  // Create main queue with dead letter queue and retry configuration.
  // policy: 'short' — enforces singleton_key uniqueness for queued (created) jobs.
  // Without this, the default 'standard' policy ignores singletonKey entirely.
  await boss.createQueue(JobQueues.PROCESS_SUBMISSION_FEATURES, {
    deadLetter: JobQueues.PROCESS_SUBMISSION_FEATURES_FAILED,
    retryLimit: 2,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.MALWARE_SCAN_FAILED);

  await boss.createQueue(JobQueues.MALWARE_SCAN, {
    deadLetter: JobQueues.MALWARE_SCAN_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true
  });

  // Register process submission features job handler
  await boss.work<SubmissionUpload>(
    JobQueues.PROCESS_SUBMISSION_FEATURES,
    workerDependencies.processSubmissionFeaturesJobHandler
  );

  // Register dead letter queue handler for failed jobs
  await boss.work<SubmissionUpload>(
    JobQueues.PROCESS_SUBMISSION_FEATURES_FAILED,
    workerDependencies.processSubmissionFeaturesFailedHandler
  );

  await boss.createQueue(JobQueues.RECONCILE_SUBMISSION_FEATURES_FAILED);
  await boss.createQueue(JobQueues.RECONCILE_SUBMISSION_FEATURES, {
    deadLetter: JobQueues.RECONCILE_SUBMISSION_FEATURES_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });
  await boss.work<IReconcileSubmissionFeaturesJobData>(
    JobQueues.RECONCILE_SUBMISSION_FEATURES,
    workerDependencies.reconcileSubmissionFeaturesJobHandler
  );
  await boss.work<IReconcileSubmissionFeaturesJobData>(
    JobQueues.RECONCILE_SUBMISSION_FEATURES_FAILED,
    workerDependencies.reconcileSubmissionFeaturesFailedHandler
  );

  // Register malware scan job handler
  await boss.work<IMalwareScanJobData>(JobQueues.MALWARE_SCAN, workerDependencies.malwareScanJobHandler);

  // Register dead letter queue handler for failed malware scan jobs
  await boss.work<IMalwareScanJobData>(JobQueues.MALWARE_SCAN_FAILED, workerDependencies.malwareScanFailedHandler);

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.PROCESS_DOWNLOAD_FAILED);

  // Create main queue with dead letter queue and retry configuration
  await boss.createQueue(JobQueues.PROCESS_DOWNLOAD, {
    deadLetter: JobQueues.PROCESS_DOWNLOAD_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true
  });

  // Register process download job handler
  await boss.work<IProcessDownloadJobData>(JobQueues.PROCESS_DOWNLOAD, workerDependencies.processDownloadJobHandler);

  // Register dead letter queue handler for failed download jobs
  await boss.work<IProcessDownloadJobData>(
    JobQueues.PROCESS_DOWNLOAD_FAILED,
    workerDependencies.processDownloadFailedHandler
  );

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.PROCESS_DOWNLOAD_VERSION_EXPORT_FAILED);

  // Create main queue with dead letter queue and retry configuration.
  // policy: 'short' — enforces singletonKey uniqueness for queued (created) jobs.
  // Without this, the default 'standard' policy ignores singletonKey entirely,
  // and two concurrent export requests for the same group would both run.
  await boss.createQueue(JobQueues.PROCESS_DOWNLOAD_VERSION_EXPORT, {
    deadLetter: JobQueues.PROCESS_DOWNLOAD_VERSION_EXPORT_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  // Register dead letter queue handler for failed download version export jobs
  await boss.work<IProcessDownloadVersionExportJobData>(
    JobQueues.PROCESS_DOWNLOAD_VERSION_EXPORT_FAILED,
    workerDependencies.processDownloadVersionExportFailedHandler
  );

  // Register process download version export job handler
  await boss.work<IProcessDownloadVersionExportJobData>(
    JobQueues.PROCESS_DOWNLOAD_VERSION_EXPORT,
    workerDependencies.processDownloadVersionExportJobHandler
  );

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.INDEX_SUBMISSION_FEATURES_FAILED);

  // Create main queue with dead letter queue and retry configuration
  await boss.createQueue(JobQueues.INDEX_SUBMISSION_FEATURES, {
    deadLetter: JobQueues.INDEX_SUBMISSION_FEATURES_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  // Register index submission features job handler
  await boss.work<IIndexSubmissionFeaturesJobData>(
    JobQueues.INDEX_SUBMISSION_FEATURES,
    workerDependencies.indexSubmissionFeaturesJobHandler
  );

  // Register dead letter queue handler for failed index submission features jobs
  await boss.work<IIndexSubmissionFeaturesJobData>(
    JobQueues.INDEX_SUBMISSION_FEATURES_FAILED,
    workerDependencies.indexSubmissionFeaturesFailedHandler
  );

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.COMPUTE_SCOPE_ANCHORS_FAILED);

  // Create main queue with dead letter queue and retry configuration.
  // policy: 'short' enforces the per-scope singletonKey used by anchor jobs.
  await boss.createQueue(JobQueues.COMPUTE_SCOPE_ANCHORS, {
    deadLetter: JobQueues.COMPUTE_SCOPE_ANCHORS_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  // Register compute scope anchors job handler
  await boss.work<IComputeScopeAnchorsJobData>(
    JobQueues.COMPUTE_SCOPE_ANCHORS,
    workerDependencies.computeScopeAnchorsJobHandler
  );

  // Register dead letter queue handler for failed compute scope anchors jobs
  await boss.work<IComputeScopeAnchorsJobData>(
    JobQueues.COMPUTE_SCOPE_ANCHORS_FAILED,
    workerDependencies.computeScopeAnchorsFailedHandler
  );

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP_FAILED);

  // Create main queue with dead letter queue and retry configuration.
  // policy: 'short' enforces the singletonKey used by bitmap jobs: per scope, or per scope and submission.
  await boss.createQueue(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, {
    deadLetter: JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  // Register compute scope feature bitmap job handler
  await boss.work<IComputeScopeFeatureBitmapJobData>(
    JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP,
    workerDependencies.computeScopeFeatureBitmapJobHandler
  );

  // Register dead letter queue handler for failed compute scope feature bitmap jobs
  await boss.work<IComputeScopeFeatureBitmapJobData>(
    JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP_FAILED,
    workerDependencies.computeScopeFeatureBitmapFailedHandler
  );

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.COMPUTE_SUBMISSION_FEATURE_CLOSURE_FAILED);

  // Create main queue with dead letter queue and retry configuration.
  // policy: 'short' — enforces singletonKey uniqueness for queued (created) jobs.
  // Without this, the default 'standard' policy ignores singletonKey entirely,
  // and two concurrent recomputes for the same upload would both run.
  await boss.createQueue(JobQueues.COMPUTE_SUBMISSION_FEATURE_CLOSURE, {
    deadLetter: JobQueues.COMPUTE_SUBMISSION_FEATURE_CLOSURE_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  // Register compute submission feature closure job handler
  await boss.work<IComputeSubmissionFeatureClosureJobData>(
    JobQueues.COMPUTE_SUBMISSION_FEATURE_CLOSURE,
    workerDependencies.computeSubmissionFeatureClosureJobHandler
  );

  // Register dead letter queue handler for failed compute submission feature closure jobs
  await boss.work<IComputeSubmissionFeatureClosureJobData>(
    JobQueues.COMPUTE_SUBMISSION_FEATURE_CLOSURE_FAILED,
    workerDependencies.computeSubmissionFeatureClosureFailedHandler
  );

  // Hourly UTC infrastructure tick. The per-download cadence is the schedule row's own
  // cron_expression; this fixed interval is just how often the worker scans for due schedules.
  const POLL_DOWNLOAD_SCHEDULES_CRON = '0 * * * *';

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.POLL_DOWNLOAD_SCHEDULES_FAILED);

  // Create main queue with dead letter queue and retry configuration. No policy:'short' — the tick
  // carries no singletonKey, so the default 'standard' policy is correct; the next interval re-scans
  // anything a missed tick left due.
  await boss.createQueue(JobQueues.POLL_DOWNLOAD_SCHEDULES, {
    deadLetter: JobQueues.POLL_DOWNLOAD_SCHEDULES_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true
  });

  // Register poll download schedules job handler
  await boss.work<IPollDownloadSchedulesJobData>(
    JobQueues.POLL_DOWNLOAD_SCHEDULES,
    workerDependencies.pollDownloadSchedulesJobHandler
  );

  // Register dead letter queue handler for failed poll download schedules ticks
  await boss.work<IPollDownloadSchedulesJobData>(
    JobQueues.POLL_DOWNLOAD_SCHEDULES_FAILED,
    workerDependencies.pollDownloadSchedulesFailedHandler
  );

  // Schedule the recurring tick. The queue must already exist (created + worked above) before it can
  // be scheduled. tz UTC keeps the infra cadence stable across DST regardless of server timezone.
  await boss.schedule(JobQueues.POLL_DOWNLOAD_SCHEDULES, POLL_DOWNLOAD_SCHEDULES_CRON, {}, { tz: 'UTC' });

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.SUBMISSION_UPLOAD_SECURITY_FAILED);

  // Create main queue with dead letter queue and retry configuration.
  // policy: 'short' — enforces singletonKey uniqueness for queued jobs so two concurrent
  // screening runs for the same upload are not created.
  await boss.createQueue(JobQueues.SUBMISSION_UPLOAD_SECURITY, {
    deadLetter: JobQueues.SUBMISSION_UPLOAD_SECURITY_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  // Register submission upload security (automatic screening) job handler
  await boss.work<ISubmissionUploadSecurityJobData>(
    JobQueues.SUBMISSION_UPLOAD_SECURITY,
    workerDependencies.submissionUploadSecurityJobHandler
  );

  // Register dead letter queue handler for failed submission upload security jobs
  await boss.work<ISubmissionUploadSecurityJobData>(
    JobQueues.SUBMISSION_UPLOAD_SECURITY_FAILED,
    workerDependencies.submissionUploadSecurityFailedHandler
  );

  // Sweep expired map tile contexts every 15 minutes (UTC). Housekeeping only: the tile SQL
  // enforces expiry on every request, so a missed sweep cannot expose an expired context, and the
  // creation cap counts only unexpired rows, so a missed sweep frees no headroom either. A context
  // is one row, so the interval is set to stay well inside a context lifetime rather than to keep
  // storage down.
  const DELETE_EXPIRED_MARTIN_CONTEXTS_CRON = '*/15 * * * *';

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.DELETE_EXPIRED_MARTIN_CONTEXTS_FAILED);

  // No policy:'short' — the tick carries no singletonKey, so the default 'standard' policy is
  // correct; the next interval collects whatever a missed tick left behind.
  await boss.createQueue(JobQueues.DELETE_EXPIRED_MARTIN_CONTEXTS, {
    deadLetter: JobQueues.DELETE_EXPIRED_MARTIN_CONTEXTS_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true
  });

  // Register delete expired tile contexts job handler
  await boss.work<IDeleteExpiredMartinContextsJobData>(
    JobQueues.DELETE_EXPIRED_MARTIN_CONTEXTS,
    workerDependencies.deleteExpiredMartinContextsJobHandler
  );

  // Register dead letter queue handler for failed sweeps
  await boss.work<IDeleteExpiredMartinContextsJobData>(
    JobQueues.DELETE_EXPIRED_MARTIN_CONTEXTS_FAILED,
    workerDependencies.deleteExpiredMartinContextsFailedHandler
  );

  // Schedule the recurring sweep. The queue must already exist (created + worked above).
  await boss.schedule(JobQueues.DELETE_EXPIRED_MARTIN_CONTEXTS, DELETE_EXPIRED_MARTIN_CONTEXTS_CRON, {}, { tz: 'UTC' });

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.EVALUATE_TICKET_TAG_RULES_FAILED);

  // policy: 'short' enforces the per-ticket singletonKey, so evaluations queued close together run once.
  await boss.createQueue(JobQueues.EVALUATE_TICKET_TAG_RULES, {
    deadLetter: JobQueues.EVALUATE_TICKET_TAG_RULES_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  await boss.work<IEvaluateTicketTagRulesJobData>(
    JobQueues.EVALUATE_TICKET_TAG_RULES,
    workerDependencies.evaluateTicketTagRulesJobHandler
  );

  await boss.work<IEvaluateTicketTagRulesJobData>(
    JobQueues.EVALUATE_TICKET_TAG_RULES_FAILED,
    workerDependencies.evaluateTicketTagRulesFailedHandler
  );

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.APPROVE_SUBMISSION_UPLOAD_FAILED);

  // policy: 'short' enforces the per-upload singletonKey, so one approval job per upload is queued at a time.
  await boss.createQueue(JobQueues.APPROVE_SUBMISSION_UPLOAD, {
    deadLetter: JobQueues.APPROVE_SUBMISSION_UPLOAD_FAILED,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    policy: 'short'
  });

  await boss.work<IApproveSubmissionUploadJobData>(
    JobQueues.APPROVE_SUBMISSION_UPLOAD,
    workerDependencies.approveSubmissionUploadJobHandler
  );

  await boss.work<IApproveSubmissionUploadJobData>(
    JobQueues.APPROVE_SUBMISSION_UPLOAD_FAILED,
    workerDependencies.approveSubmissionUploadFailedHandler
  );

  // Create dead letter queue first (must exist before main queue references it)
  await boss.createQueue(JobQueues.TICKET_CREATED_NOTIFICATION_FAILED);

  // The publisher creates the queue with these same options, so either process may create it first. Standard
  // policy and the default batch size of one: each job is one ticket's email, sent once.
  await boss.createQueue(JobQueues.TICKET_CREATED_NOTIFICATION, { ...TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS });

  await boss.work<ITicketCreatedNotificationJobData>(
    JobQueues.TICKET_CREATED_NOTIFICATION,
    workerDependencies.ticketCreatedNotificationJobHandler
  );

  // The failure reason is the job's `output`, which pg-boss returns only with metadata.
  await boss.work<ITicketCreatedNotificationJobData>(
    JobQueues.TICKET_CREATED_NOTIFICATION_FAILED,
    { includeMetadata: true },
    workerDependencies.ticketCreatedNotificationFailedHandler
  );

  defaultLog.info({
    label: 'registerWorkers',
    message: 'Workers registered',
    queues: Object.values(JobQueues)
  });
};
