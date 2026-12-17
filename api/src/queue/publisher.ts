import { DERIVED_CACHE_RECOMPUTE_DELAY_SECONDS } from '../constants/queue';
import { PROCESS_START_STATUSES, TERMINAL_UPLOAD_STATUSES } from '../constants/submission-upload';
import { IDBConnection } from '../database/db';
import { DownloadStatusEnum } from '../models/download-status';
import { SubmissionUpload } from '../models/submission-upload';
import { DownloadVersionRepository } from '../repositories/download/download-version-repository';
import { SubmissionValidationService } from '../services/submission-validation-service';
import { getLogger } from '../utils/logger';
import { JobQueues, TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS } from './jobs';
import { IApproveSubmissionUploadJobData } from './jobs/approve-submission-upload-job';
import { IComputeScopeAnchorsJobData } from './jobs/compute-scope-anchors-job';
import { IComputeScopeFeatureBitmapJobData } from './jobs/compute-scope-feature-bitmap-job';
import { IComputeSubmissionFeatureClosureJobData } from './jobs/compute-submission-feature-closure-job';
import { IEvaluateTicketTagRulesJobData } from './jobs/evaluate-ticket-tag-rules-job';
import { IIndexSubmissionFeaturesJobData } from './jobs/index-submission-features-job';
import { IMalwareScanJobData } from './jobs/malware-scan-job';
import { IProcessDownloadJobData } from './jobs/process-download-job';
import { IReconcileSubmissionFeaturesJobData } from './jobs/reconcile-submission-features-job';
import { ISubmissionUploadSecurityJobData } from './jobs/submission-upload-security-job';
import { ITicketCreatedNotificationJobData } from './jobs/ticket-created-notification-job';
import { getPgBoss } from './pg-boss-service';

const defaultLog = getLogger('queue/publisher');

/**
 * Mutable dependency bag used by tests to avoid stubbing module namespace exports under ESM.
 *
 * Testing convention: for publisher behavior, prefer stubbing this bag so all
 * queue-publish entry points use a single seam.
 */
export interface PublisherDependencies {
  getPgBoss: typeof getPgBoss;
  createSubmissionValidationService: (connection: IDBConnection) => SubmissionValidationService;
}

export const publisherDependencies: PublisherDependencies = {
  getPgBoss,
  createSubmissionValidationService: (connection: IDBConnection) => new SubmissionValidationService(connection)
};

/**
 * Options for publishing a job.
 */
export interface IPublishOptions {
  /** Number of retry attempts on failure (default: 2) */
  retryLimit?: number;
  /** Delay in seconds between retries (default: 60) */
  retryDelay?: number;
  /** Use exponential backoff for retries (default: true) */
  retryBackoff?: boolean;
  /** Job expiration time in seconds (default: 3600 = 1 hour) */
  expireInSeconds?: number;
  /** Delay job start until this date/time */
  startAfter?: Date | string;
  /** Unique key to prevent duplicate jobs */
  singletonKey?: string;
  /** Job priority (higher = processed first) */
  priority?: number;
}

/**
 * Result of publishing a job.
 * Discriminated union allows caller to handle different outcomes.
 */
export type PublishJobResult =
  | { status: 'published'; jobId: string }
  | { status: 'blocked'; message: string; existingStatus: string }
  | { status: 'duplicate'; message: string };

/**
 * Options for process submission features jobs.
 *
 * Singleton key is per-submission-upload.
 * pg-boss won't dequeue a new job for the same singleton key while the current one is active.
 * Expiry matches the downstream feature-pipeline stages: streaming a large archive with media can
 * take well over ten minutes, and pg-boss retries an expired job without stopping the original.
 */
const PROCESS_SUBMISSION_FEATURES_OPTIONS: IPublishOptions = {
  retryLimit: 2,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60 * 2 // 2 hours
};

/**
 * Options for malware scan jobs.
 * Scans can take longer for large tarballs.
 */
const MALWARE_SCAN_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60 // 60 minutes
};

/**
 * Options for process download jobs.
 * Generous timeout — large downloads stream millions of rows via cursor and may take significant time.
 * Includes S3 upload which may have transient failures.
 */
const PROCESS_DOWNLOAD_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60 * 4 // 4 hours
};

/**
 * Job data for the version-export packaging worker.
 *
 * Keyed on the shared artifact group rather than a per-user export: N user requests for the same
 * export shape resolve onto one group, and the worker packages that group exactly once.
 */
export interface IProcessDownloadVersionExportJobData {
  /** The download_version_export_artifact_group ID to package. */
  downloadVersionExportArtifactGroupId: string;
}

/**
 * Options for process download version export jobs.
 *
 * Shorter budget than `PROCESS_DOWNLOAD` because exports read already-finalized Parquet artifacts
 * (the expensive feature-gathering work is done) — the bounded work is read-one-row-group /
 * write-one-CSV-chunk / upload-one-zip per feature type, sequentially.
 */
const PROCESS_DOWNLOAD_VERSION_EXPORT_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60 // 1 hour
};

/**
 * Publish a process submission features job to the queue.
 *
 * Queues slow operations (indexing, regions) for submission feature processing.
 * Also creates a submission_validation record for tracking.
 *
 * Blocks if the upload lifecycle is terminal or an active validation record exists.
 *
 * Caller provides the pre-resolved submission_upload bridge record — avoids
 * redundant lookups since the caller (ArtifactSecurityService) already has it.
 * Singleton key is per-submission-upload to keep queue identity aligned with the
 * upload lifecycle row and validation record.
 *
 * @param {IDBConnection} connection Database connection for submission validation tracking
 * @param {SubmissionUpload} submissionUpload Pre-resolved bridge record
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success, blocked, or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishProcessSubmissionFeaturesJob = async (
  connection: IDBConnection,
  submissionUpload: SubmissionUpload,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  const { submission_upload_id: submissionUploadId, submission_id: submissionId } = submissionUpload;

  try {
    if (TERMINAL_UPLOAD_STATUSES.includes(submissionUpload.status)) {
      defaultLog.warn({
        label: 'publishProcessSubmissionFeaturesJob',
        message: 'Blocked: submission upload is terminal',
        submissionUploadId,
        uploadStatus: submissionUpload.status
      });

      return {
        status: 'blocked',
        message: `Submission upload is terminal with status '${submissionUpload.status}'`,
        existingStatus: submissionUpload.status
      };
    }

    if (!PROCESS_START_STATUSES.includes(submissionUpload.status)) {
      defaultLog.warn({
        label: 'publishProcessSubmissionFeaturesJob',
        message: 'Blocked: submission upload is not process-startable',
        submissionUploadId,
        uploadStatus: submissionUpload.status
      });

      return {
        status: 'blocked',
        message: `Submission upload is not process-startable with status '${submissionUpload.status}'`,
        existingStatus: submissionUpload.status
      };
    }

    const submissionValidationService = publisherDependencies.createSubmissionValidationService(connection);

    // Check for existing validation record by submission_upload_id
    const existingValidation = await submissionValidationService.getSubmissionValidationBySubmissionUploadId(
      submissionUploadId
    );

    if (existingValidation) {
      if (existingValidation.status !== 'failed' && existingValidation.status !== 'invalid') {
        defaultLog.warn({
          label: 'publishProcessSubmissionFeaturesJob',
          message: 'Blocked: validation record already exists',
          submissionUploadId,
          existingStatus: existingValidation.status,
          existingJobId: existingValidation.job_id
        });

        return {
          status: 'blocked',
          message: `Validation already exists with status '${existingValidation.status}'`,
          existingStatus: existingValidation.status
        };
      }

      defaultLog.info({
        label: 'publishProcessSubmissionFeaturesJob',
        message: 'Retrying validation for non-terminal upload',
        submissionUploadId,
        uploadStatus: submissionUpload.status,
        existingStatus: existingValidation.status,
        previousJobId: existingValidation.job_id
      });
    }

    const boss = publisherDependencies.getPgBoss();
    const mergedOptions = { ...PROCESS_SUBMISSION_FEATURES_OPTIONS, ...options };

    // Ensure queue exists before sending jobs
    await boss.createQueue(JobQueues.PROCESS_SUBMISSION_FEATURES);

    const db = {
      executeSql: async (text: string, values: any[]) => {
        const result = await connection.query(text, values);
        return { rows: result.rows, rowCount: result.rowCount };
      }
    };

    // Full bridge record travels through the queue — handler uses it directly
    const jobData: SubmissionUpload = submissionUpload;

    // Use singletonKey to prevent duplicate concurrent jobs for the same submission upload.
    const jobId = await boss.send(JobQueues.PROCESS_SUBMISSION_FEATURES, jobData, {
      ...mergedOptions,
      singletonKey: `submission-upload-${submissionUploadId}`,
      db
    });

    // jobId is null when pg-boss rejects the job (e.g., duplicate singletonKey still active)
    if (jobId) {
      // Create submission validation record for tracking
      await submissionValidationService.createSubmissionValidation(submissionUploadId, submissionId, jobId);

      defaultLog.info({
        label: 'publishProcessSubmissionFeaturesJob',
        message: 'Process submission features job published',
        jobId,
        submissionUploadId
      });

      return { status: 'published', jobId };
    } else {
      defaultLog.warn({
        label: 'publishProcessSubmissionFeaturesJob',
        message: 'Job not published (duplicate or throttled)',
        submissionUploadId
      });

      return { status: 'duplicate', message: 'Job already exists for this submission upload' };
    }
  } catch (error) {
    defaultLog.error({
      label: 'publishProcessSubmissionFeaturesJob',
      message: 'Failed to publish job',
      submissionUploadId,
      error
    });
    throw error;
  }
};

/**
 * Publish a malware scan job to the queue.
 *
 * Queues ClamAV scanning for an uploaded artifact.
 *
 * @param {IDBConnection} connection Database connection for submission validation tracking
 * @param {IMalwareScanJobData} data Job data containing artifactSecurityId
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishMalwareScanJob = async (
  connection: IDBConnection,
  data: IMalwareScanJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();
    const mergedOptions = { ...MALWARE_SCAN_OPTIONS, ...options };

    await boss.createQueue(JobQueues.MALWARE_SCAN);

    const db = {
      executeSql: async (text: string, values: any[]) => {
        const result = await connection.query(text, values);
        return { rows: result.rows, rowCount: result.rowCount };
      }
    };

    // Use singletonKey to prevent duplicate concurrent jobs for the same artifact security record
    const jobId = await boss.send(JobQueues.MALWARE_SCAN, data, {
      ...mergedOptions,
      singletonKey: `artifact-security-${data.artifactSecurityId}`,
      db
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishMalwareScanJob',
        message: 'Malware scan job published',
        jobId,
        artifactSecurityId: data.artifactSecurityId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishMalwareScanJob',
      message: 'Job not published (duplicate or throttled)',
      artifactSecurityId: data.artifactSecurityId
    });

    return { status: 'duplicate', message: 'Job already exists for this artifact security record' };
  } catch (error) {
    defaultLog.error({
      label: 'publishMalwareScanJob',
      message: 'Failed to publish job',
      artifactSecurityId: data.artifactSecurityId,
      error
    });
    throw error;
  }
};

/**
 * Publish a process download job to the queue.
 *
 * Queues async packaging of a download version's selected features into Parquet files. The version
 * is the unit of materialization: the job is keyed `download-version-{id}` so a re-run enqueues
 * independent work that can't collide with an earlier version's in-flight job.
 *
 * Only a `pending` version is enqueued; any other status means the version is already in flight or
 * finished, so the publish is treated as a duplicate.
 *
 * @param {IDBConnection} connection Database connection for the transactional job insert
 * @param {IProcessDownloadJobData} data Job data containing downloadVersionId
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws {ApiNotFoundError} When the download version does not exist.
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishProcessDownloadJob = async (
  connection: IDBConnection,
  data: IProcessDownloadJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    // Resolve the version directly; a missing version throws ApiNotFoundError from the repository.
    const version = await new DownloadVersionRepository(connection).getDownloadVersion(data.downloadVersionId);

    // Only a pending version is enqueueable — any other status is already in flight or terminal.
    if (version.status !== DownloadStatusEnum.PENDING) {
      defaultLog.warn({
        label: 'publishProcessDownloadJob',
        message: 'Download version is not in pending status',
        downloadVersionId: data.downloadVersionId,
        currentStatus: version.status
      });

      return { status: 'duplicate', message: 'Job already exists for this download version' };
    }

    const boss = publisherDependencies.getPgBoss();
    const mergedOptions = { ...PROCESS_DOWNLOAD_OPTIONS, ...options };

    await boss.createQueue(JobQueues.PROCESS_DOWNLOAD);

    // Insert the job in the same transaction as the business data via the `db` option.
    // This prevents ghost jobs (job exists but data rolled back) and lost jobs (data committed but job never sent).
    const db = {
      executeSql: async (text: string, values: any[]) => {
        const result = await connection.query(text, values);
        return { rows: result.rows, rowCount: result.rowCount };
      }
    };

    // Use singletonKey to prevent duplicate concurrent jobs for the same download version
    const jobId = await boss.send(JobQueues.PROCESS_DOWNLOAD, data, {
      ...mergedOptions,
      singletonKey: `download-version-${data.downloadVersionId}`,
      db
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishProcessDownloadJob',
        message: 'Process download job published',
        jobId,
        downloadVersionId: data.downloadVersionId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishProcessDownloadJob',
      message: 'Job not published (duplicate or throttled)',
      downloadVersionId: data.downloadVersionId
    });

    return { status: 'duplicate', message: 'Job already exists for this download version' };
  } catch (error) {
    defaultLog.error({
      label: 'publishProcessDownloadJob',
      message: 'Failed to publish job',
      downloadVersionId: data.downloadVersionId,
      error
    });
    throw error;
  }
};

/**
 * Publish a process download version export job to the queue.
 *
 * Queues async CSV export packaging for a shared artifact group. The job is keyed on the group
 * (`singletonKey: export-group-{id}`), so N user exports that attach to the same group trigger
 * exactly one packaging run — the dedupe winner enqueues, every later attach reuses the in-flight
 * or finished group without re-queueing.
 *
 * The caller (the request-time service) creates the export row and resolves the group inside an
 * open transaction and passes the same connection here; pg-boss's `db` option makes the job insert
 * participate in that transaction, so the row and the job either both commit or both roll back — no
 * ghost jobs and no orphaned exports.
 *
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishProcessDownloadVersionExportJob = async (
  connection: IDBConnection,
  data: IProcessDownloadVersionExportJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();
    const mergedOptions = { ...PROCESS_DOWNLOAD_VERSION_EXPORT_OPTIONS, ...options };

    await boss.createQueue(JobQueues.PROCESS_DOWNLOAD_VERSION_EXPORT);

    // Insert the job in the same transaction as the business data via the
    // `db` option. Prevents ghost jobs (job exists but data rolled back) and
    // lost jobs (data committed but job never sent).
    const db = {
      executeSql: async (text: string, values: any[]) => {
        const result = await connection.query(text, values);
        return { rows: result.rows, rowCount: result.rowCount };
      }
    };

    const jobId = await boss.send(JobQueues.PROCESS_DOWNLOAD_VERSION_EXPORT, data, {
      ...mergedOptions,
      singletonKey: `export-group-${data.downloadVersionExportArtifactGroupId}`,
      db
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishProcessDownloadVersionExportJob',
        message: 'Process download version export job published',
        jobId,
        downloadVersionExportArtifactGroupId: data.downloadVersionExportArtifactGroupId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishProcessDownloadVersionExportJob',
      message: 'Job not published (duplicate or throttled)',
      downloadVersionExportArtifactGroupId: data.downloadVersionExportArtifactGroupId
    });

    return { status: 'duplicate', message: 'Job already exists for this export artifact group' };
  } catch (error) {
    defaultLog.error({
      label: 'publishProcessDownloadVersionExportJob',
      message: 'Failed to publish job',
      downloadVersionExportArtifactGroupId: data.downloadVersionExportArtifactGroupId,
      error
    });
    throw error;
  }
};

/**
 * Shared retry and timeout policy for reconciliation, indexing and approval pipeline stages.
 *
 * Each stage runs in one transaction that can take a long time for large uploads. pg-boss retries an expired job
 * without stopping its handler, so an expiry shorter than the stage leaves the original attempt running and its
 * retries queued behind the upload row lock.
 */
const FEATURE_PIPELINE_STAGE_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60 * 2 // 2 hours
};

/**
 * Publish durable feature reconciliation in the caller's transaction.
 *
 * @param {IDBConnection} connection Active database connection.
 * @param {IReconcileSubmissionFeaturesJobData} data Upload scope.
 * @param {IPublishOptions} [options={}] Optional pg-boss overrides.
 * @returns {Promise<PublishJobResult>} Publish result.
 */
export const publishReconcileSubmissionFeaturesJob = async (
  connection: IDBConnection,
  data: IReconcileSubmissionFeaturesJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();
    await boss.createQueue(JobQueues.RECONCILE_SUBMISSION_FEATURES);
    const jobId = await boss.send(JobQueues.RECONCILE_SUBMISSION_FEATURES, data, {
      ...FEATURE_PIPELINE_STAGE_OPTIONS,
      ...options,
      singletonKey: `submission-upload-reconcile-${data.submissionUploadId}`,
      db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishReconcileSubmissionFeaturesJob',
        message: 'Reconciliation job published',
        jobId,
        submissionUploadId: data.submissionUploadId
      });
      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishReconcileSubmissionFeaturesJob',
      message: 'Reconciliation job not published because it already exists',
      submissionUploadId: data.submissionUploadId
    });
    return { status: 'duplicate', message: 'Reconciliation job already exists' };
  } catch (error) {
    defaultLog.error({
      label: 'publishReconcileSubmissionFeaturesJob',
      message: 'Failed to publish reconciliation job',
      submissionUploadId: data.submissionUploadId,
      error
    });
    throw error;
  }
};

/**
 * Publish an index submission features job to the queue.
 *
 * Queues async deep property indexing/validation for a submission upload. Uses the caller's
 * DB connection via pg-boss's `db` option so the job insert participates in
 * the same transaction — if the caller rolls back, the job is never visible.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {IIndexSubmissionFeaturesJobData} data Upload scope.
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishIndexSubmissionFeaturesJob = async (
  connection: IDBConnection,
  data: IIndexSubmissionFeaturesJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();
    const mergedOptions = { ...FEATURE_PIPELINE_STAGE_OPTIONS, ...options };

    await boss.createQueue(JobQueues.INDEX_SUBMISSION_FEATURES);

    // Use singletonKey to prevent duplicate concurrent indexing jobs for the same submission upload.
    // Pass caller's connection via db option so job insert is part of the same transaction
    const jobId = await boss.send(JobQueues.INDEX_SUBMISSION_FEATURES, data, {
      ...mergedOptions,
      singletonKey: `submission-upload-idx-${data.submissionUploadId}`,
      db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishIndexSubmissionFeaturesJob',
        message: 'Index submission features job published',
        jobId,
        submissionUploadId: data.submissionUploadId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishIndexSubmissionFeaturesJob',
      message: 'Job not published (duplicate or throttled)',
      submissionUploadId: data.submissionUploadId
    });

    return { status: 'duplicate', message: 'Job already exists for this submission upload' };
  } catch (error) {
    defaultLog.error({
      label: 'publishIndexSubmissionFeaturesJob',
      message: 'Failed to publish job',
      submissionUploadId: data.submissionUploadId,
      error
    });
    throw error;
  }
};

/**
 * Queue a delayed derived-cache recompute, unless one is already queued under the same singleton key.
 *
 * The job starts `DERIVED_CACHE_RECOMPUTE_DELAY_SECONDS` after the first request, and the queue's `short` policy
 * keeps one queued job per singleton key, so later requests before it starts are absorbed into it. The job reads
 * the latest state when it runs, so it covers every change committed before it starts. The insert runs in the
 * caller's transaction.
 *
 * @template T Job payload type.
 * @param {IDBConnection} connection Caller's transaction.
 * @param {string} queueName Queue to send to; its policy must be `short`.
 * @param {T} data Job payload, used only when no job is queued for the key.
 * @param {IPublishOptions} options Job options.
 * @param {string} singletonKey Key identifying the recompute.
 * @returns {Promise<string | null>} New job id, or null when an already-queued job absorbed this request.
 */
async function sendDelayedRecomputeJob<T extends object>(
  connection: IDBConnection,
  queueName: string,
  data: T,
  options: IPublishOptions,
  singletonKey: string
): Promise<string | null> {
  const boss = publisherDependencies.getPgBoss();

  await boss.createQueue(queueName);

  return boss.send(queueName, data, {
    ...options,
    startAfter: DERIVED_CACHE_RECOMPUTE_DELAY_SECONDS,
    singletonKey,
    db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
  });
}

/**
 * Options for compute scope anchors jobs.
 */
const COMPUTE_SCOPE_ANCHORS_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 30 // 30 minutes
};

/**
 * Publish a compute scope anchors job to the queue.
 *
 * Queues async anchor computation for a security scope. Each scope gets its
 * own delayed singleton job, and each (scope, submission) pair for runs limited
 * to one submission, so a burst of policy or security-rule edits coalesces into
 * one queued recompute without dropping recomputes for other scopes or
 * submissions.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {IComputeScopeAnchorsJobData} data Job data containing securityScopeId
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishComputeScopeAnchorsJob = async (
  connection: IDBConnection,
  data: IComputeScopeAnchorsJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const mergedOptions = { ...COMPUTE_SCOPE_ANCHORS_OPTIONS, ...options };

    // A whole-scope run and each submission-limited run coalesce separately: a queued run for one submission
    // must not absorb a policy change or another submission's change, which it would not recompute.
    const singletonKey =
      data.submissionId === null
        ? `scope-anchors-${data.securityScopeId}`
        : `scope-anchors-${data.securityScopeId}-submission-${data.submissionId}`;

    const jobId = await sendDelayedRecomputeJob(
      connection,
      JobQueues.COMPUTE_SCOPE_ANCHORS,
      data,
      mergedOptions,
      singletonKey
    );

    if (jobId) {
      defaultLog.info({
        label: 'publishComputeScopeAnchorsJob',
        message: 'Compute scope anchors job published',
        jobId,
        securityScopeId: data.securityScopeId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishComputeScopeAnchorsJob',
      message: 'Job not published; the queued job for this key was rescheduled',
      securityScopeId: data.securityScopeId
    });

    return { status: 'duplicate', message: 'Job already exists for this security scope' };
  } catch (error) {
    defaultLog.error({
      label: 'publishComputeScopeAnchorsJob',
      message: 'Failed to publish job',
      securityScopeId: data.securityScopeId,
      error
    });
    throw error;
  }
};

/**
 * Options for compute scope feature bitmap jobs.
 */
const COMPUTE_SCOPE_FEATURE_BITMAP_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 30 // 30 minutes
};

/**
 * Queue the refresh of one submission's part of a scope's bitmap, to start at once, unless one is already queued
 * under the same singleton key. The insert runs in the caller's transaction.
 *
 * @param {IDBConnection} connection Caller's transaction.
 * @param {IComputeScopeFeatureBitmapJobData} data Job payload, used only when no job is queued for the key.
 * @param {IPublishOptions} options Job options.
 * @param {string} singletonKey Key identifying the scope and submission.
 * @returns {Promise<string | null>} New job id, or null when an already-queued job absorbed this request.
 */
async function sendSubmissionBitmapRefreshJob(
  connection: IDBConnection,
  data: IComputeScopeFeatureBitmapJobData,
  options: IPublishOptions,
  singletonKey: string
): Promise<string | null> {
  const boss = publisherDependencies.getPgBoss();

  await boss.createQueue(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP);

  return boss.send(JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP, data, {
    ...options,
    singletonKey,
    db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
  });
}

/**
 * Publish a compute scope feature bitmap job to the queue.
 *
 * Queues the async rebuild of a security scope's `feature_ids` bitmap, or the
 * refresh of one submission's part of it. Each scope gets its own singleton
 * job, and each (scope, submission) pair for refreshes limited to one
 * submission, so repeated requests coalesce into one queued job without
 * dropping rebuilds for other scopes or refreshes for other submissions.
 *
 * A full build is delayed, so a burst of policy edits becomes one build. A
 * refresh is not: it is cheap, and until it runs the submission's features can
 * be missing from the bitmap.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {IComputeScopeFeatureBitmapJobData} data Job data containing securityScopeId and submissionId
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishComputeScopeFeatureBitmapJob = async (
  connection: IDBConnection,
  data: IComputeScopeFeatureBitmapJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const mergedOptions = { ...COMPUTE_SCOPE_FEATURE_BITMAP_OPTIONS, ...options };

    // A full build and each submission-limited refresh coalesce separately: a queued refresh for one submission
    // must not absorb a policy change or another submission's change, which it would not write.
    const singletonKey =
      data.submissionId === null
        ? `scope-feature-bitmap-${data.securityScopeId}`
        : `scope-feature-bitmap-${data.securityScopeId}-submission-${data.submissionId}`;

    const jobId =
      data.submissionId === null
        ? await sendDelayedRecomputeJob(
            connection,
            JobQueues.COMPUTE_SCOPE_FEATURE_BITMAP,
            data,
            mergedOptions,
            singletonKey
          )
        : await sendSubmissionBitmapRefreshJob(connection, data, mergedOptions, singletonKey);

    if (jobId) {
      defaultLog.info({
        label: 'publishComputeScopeFeatureBitmapJob',
        message: 'Compute scope feature bitmap job published',
        jobId,
        securityScopeId: data.securityScopeId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishComputeScopeFeatureBitmapJob',
      message: 'Job not published; the queued job for this key was rescheduled',
      securityScopeId: data.securityScopeId
    });

    return { status: 'duplicate', message: 'Job already exists for this security scope' };
  } catch (error) {
    defaultLog.error({
      label: 'publishComputeScopeFeatureBitmapJob',
      message: 'Failed to publish job',
      securityScopeId: data.securityScopeId,
      error
    });
    throw error;
  }
};

/**
 * Options for compute submission feature closure jobs.
 * The job rebuilds the closure of the upload's whole submission, then recomputes its security coverage.
 * Generous 2 hour expiry covers worst-case recompute on the largest closures without the job
 * expiring mid-flight.
 */
const COMPUTE_SUBMISSION_FEATURE_CLOSURE_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60 * 2 // 2 hours
};

/**
 * Publish a compute submission feature closure job to the queue.
 *
 * Queues the async reachability-closure recompute for a submission upload. Uses the caller's
 * DB connection so the job insert participates in the same transaction — if the caller rolls back,
 * the job is never visible. Delayed and coalesced per upload: a queued job reads feature state when it runs, so
 * it covers every change committed before it starts.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {IComputeSubmissionFeatureClosureJobData} data Upload scope.
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishComputeSubmissionFeatureClosureJob = async (
  connection: IDBConnection,
  data: IComputeSubmissionFeatureClosureJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const mergedOptions = { ...COMPUTE_SUBMISSION_FEATURE_CLOSURE_OPTIONS, ...options };

    const jobId = await sendDelayedRecomputeJob(
      connection,
      JobQueues.COMPUTE_SUBMISSION_FEATURE_CLOSURE,
      data,
      mergedOptions,
      `closure-recompute-${data.submissionUploadId}`
    );

    if (jobId) {
      defaultLog.info({
        label: 'publishComputeSubmissionFeatureClosureJob',
        message: 'Compute submission feature closure job published',
        jobId,
        submissionUploadId: data.submissionUploadId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishComputeSubmissionFeatureClosureJob',
      message: 'Job not published; the queued job for this upload was rescheduled',
      submissionUploadId: data.submissionUploadId
    });

    return { status: 'duplicate', message: 'Job already exists for this submission upload' };
  } catch (error) {
    defaultLog.error({
      label: 'publishComputeSubmissionFeatureClosureJob',
      message: 'Failed to publish job',
      submissionUploadId: data.submissionUploadId,
      error
    });
    throw error;
  }
};

/**
 * Options for automatic security screening jobs.
 *
 * Generous expiry (2 hours) covers uploads with many active rules. Backoff
 * avoids hammering the DB if a transient error occurs.
 */
const SUBMISSION_UPLOAD_SECURITY_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 60 * 2 // 2 hours
};

/**
 * Publish a submission upload security (automatic screening) job to the queue.
 *
 * Queues screening for a submission upload once it has been indexed. Uses the caller's DB
 * connection via pg-boss's `db` option so the job insert participates in the same transaction
 * as the `indexed` transition — if the caller rolls back, the job is never visible.
 *
 * `singletonKey: screening-${submissionUploadId}` paired with `policy: 'short'` on the
 * queue prevents two concurrent screening jobs for the same upload.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {ISubmissionUploadSecurityJobData} data Job data containing submissionId and submissionUploadId
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishSubmissionUploadSecurityJob = async (
  connection: IDBConnection,
  data: ISubmissionUploadSecurityJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();
    const mergedOptions = { ...SUBMISSION_UPLOAD_SECURITY_OPTIONS, ...options };

    await boss.createQueue(JobQueues.SUBMISSION_UPLOAD_SECURITY);

    // Use singletonKey to prevent duplicate concurrent screening jobs for the same upload.
    // Pass caller's connection via db option so job insert is part of the same transaction.
    const jobId = await boss.send(JobQueues.SUBMISSION_UPLOAD_SECURITY, data, {
      ...mergedOptions,
      singletonKey: `screening-${data.submissionUploadId}`,
      db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishSubmissionUploadSecurityJob',
        message: 'Submission upload security job published',
        jobId,
        submissionId: data.submissionId,
        submissionUploadId: data.submissionUploadId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishSubmissionUploadSecurityJob',
      message: 'Job not published (duplicate or throttled)',
      submissionId: data.submissionId,
      submissionUploadId: data.submissionUploadId
    });

    return { status: 'duplicate', message: 'Job already exists for this submission upload' };
  } catch (error) {
    defaultLog.error({
      label: 'publishSubmissionUploadSecurityJob',
      message: 'Failed to publish job',
      submissionId: data.submissionId,
      submissionUploadId: data.submissionUploadId,
      error
    });
    throw error;
  }
};

/**
 * Delay before a ticket tag rule evaluation runs, so evaluations queued close together for one ticket coalesce.
 */
const TICKET_TAG_RULE_EVALUATION_COOLDOWN_SECONDS = 10;

const TICKET_TAG_RULE_EVALUATION_OPTIONS: IPublishOptions = {
  retryLimit: 3,
  retryDelay: 60,
  retryBackoff: true,
  expireInSeconds: 60 * 15 // 15 minutes
};

/**
 * Publish an evaluate ticket tag rules job to the queue.
 *
 * Each ticket gets its own delayed singleton job (`singletonKey: ticket-tag-rules-${ticketId}` with `policy: 'short'`
 * on the queue), so evaluations queued while one is waiting collapse into one.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {IEvaluateTicketTagRulesJobData} data Job data containing ticketId
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishEvaluateTicketTagRulesJob = async (
  connection: IDBConnection,
  data: IEvaluateTicketTagRulesJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();
    const mergedOptions = { ...TICKET_TAG_RULE_EVALUATION_OPTIONS, ...options };

    await boss.createQueue(JobQueues.EVALUATE_TICKET_TAG_RULES);

    const startAfter =
      mergedOptions.startAfter ?? new Date(Date.now() + TICKET_TAG_RULE_EVALUATION_COOLDOWN_SECONDS * 1000);

    const jobId = await boss.send(JobQueues.EVALUATE_TICKET_TAG_RULES, data, {
      ...mergedOptions,
      startAfter,
      singletonKey: `ticket-tag-rules-${data.ticketId}`,
      db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishEvaluateTicketTagRulesJob',
        message: 'Evaluate ticket tag rules job published',
        jobId,
        ticketId: data.ticketId
      });

      return { status: 'published', jobId };
    }

    defaultLog.debug({
      label: 'publishEvaluateTicketTagRulesJob',
      message: 'Job not published (duplicate or throttled)',
      ticketId: data.ticketId
    });

    return { status: 'duplicate', message: 'Job already exists for this ticket' };
  } catch (error) {
    defaultLog.error({
      label: 'publishEvaluateTicketTagRulesJob',
      message: 'Failed to publish job',
      ticketId: data.ticketId,
      error
    });
    throw error;
  }
};

/**
 * Publish an approve submission upload job to the queue.
 *
 * Queued in the same transaction that records the `approving` decision, so an upload can never be left
 * `approving` without a durable job to finish the approval. One job per upload is queued at a time.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {IApproveSubmissionUploadJobData} data Job data containing submissionUploadId
 * @param {IPublishOptions} [options={}] Job options
 * @return {*}  {Promise<PublishJobResult>} Result indicating success or duplicate
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it;
 *         callers' surrounding transaction rolls back automatically.
 */
export const publishApproveSubmissionUploadJob = async (
  connection: IDBConnection,
  data: IApproveSubmissionUploadJobData,
  options: IPublishOptions = {}
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();
    // Activation updates every feature row of the upload and its predecessors, so it uses the feature pipeline policy.
    const mergedOptions = { ...FEATURE_PIPELINE_STAGE_OPTIONS, ...options };

    await boss.createQueue(JobQueues.APPROVE_SUBMISSION_UPLOAD);

    const jobId = await boss.send(JobQueues.APPROVE_SUBMISSION_UPLOAD, data, {
      ...mergedOptions,
      singletonKey: `submission-upload-approve-${data.submissionUploadId}`,
      db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
    });

    if (jobId) {
      defaultLog.info({
        label: 'publishApproveSubmissionUploadJob',
        message: 'Approve submission upload job published',
        jobId,
        submissionUploadId: data.submissionUploadId
      });

      return { status: 'published', jobId };
    }

    defaultLog.warn({
      label: 'publishApproveSubmissionUploadJob',
      message: 'Job not published (duplicate or throttled)',
      submissionUploadId: data.submissionUploadId
    });

    return { status: 'duplicate', message: 'Job already exists for this submission upload' };
  } catch (error) {
    defaultLog.error({
      label: 'publishApproveSubmissionUploadJob',
      message: 'Failed to publish job',
      submissionUploadId: data.submissionUploadId,
      error
    });
    throw error;
  }
};

/**
 * How long a ticket created notification job may run before pg-boss fails it and retries.
 *
 * pg-boss does not stop a handler that outlives its expiry, so the expiry must exceed one send:
 * `BC_NOTIFY_MAX_REQUEST_TIMEOUT_MS` (60 seconds) plus reading the ticket.
 */
export const TICKET_CREATED_NOTIFICATION_EXPIRE_SECONDS = 120;

const TICKET_CREATED_NOTIFICATION_OPTIONS: IPublishOptions = {
  retryLimit: TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS.retryLimit,
  retryDelay: TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS.retryDelay,
  retryBackoff: TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS.retryBackoff,
  expireInSeconds: TICKET_CREATED_NOTIFICATION_EXPIRE_SECONDS
};

/**
 * Publish a ticket created notification job to the queue.
 *
 * Queued in the transaction that creates the ticket, so the job exists exactly when the ticket is
 * committed. Both queues are created here with the worker's options (see
 * `TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS`). The queue keeps pg-boss's standard policy and the job
 * carries no singleton key: a ticket is created once, so there is nothing to deduplicate, and a
 * publish never returns without a job.
 *
 * @param {IDBConnection} connection Database connection for transactional job insert
 * @param {ITicketCreatedNotificationJobData} data Job data containing ticketId
 * @return {*}  {Promise<PublishJobResult>} The published job's id
 * @throws Rethrows any error from pg-boss (`boss.createQueue` / `boss.send`) after logging it, and throws
 *         if pg-boss inserts no job; callers' surrounding transaction rolls back automatically.
 */
export const publishTicketCreatedNotificationJob = async (
  connection: IDBConnection,
  data: ITicketCreatedNotificationJobData
): Promise<PublishJobResult> => {
  try {
    const boss = publisherDependencies.getPgBoss();

    // The dead letter queue must exist before the queue that names it.
    await boss.createQueue(JobQueues.TICKET_CREATED_NOTIFICATION_FAILED);
    // A copy, because pg-boss writes its defaults into the options object it is given.
    await boss.createQueue(JobQueues.TICKET_CREATED_NOTIFICATION, { ...TICKET_CREATED_NOTIFICATION_QUEUE_OPTIONS });

    const jobId = await boss.send(JobQueues.TICKET_CREATED_NOTIFICATION, data, {
      ...TICKET_CREATED_NOTIFICATION_OPTIONS,
      db: { executeSql: (text: string, values: any[]) => connection.query(text, values) }
    });

    if (!jobId) {
      throw new Error('pg-boss did not insert the ticket created notification job');
    }

    defaultLog.info({
      label: 'publishTicketCreatedNotificationJob',
      message: 'Ticket created notification job published',
      jobId,
      ticketId: data.ticketId
    });

    return { status: 'published', jobId };
  } catch (error) {
    defaultLog.error({
      label: 'publishTicketCreatedNotificationJob',
      message: 'Failed to publish job',
      ticketId: data.ticketId,
      error
    });
    throw error;
  }
};
