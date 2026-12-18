import PgBoss from 'pg-boss';
import { SubmissionUploadValidationMetricService } from '../../services/submission-upload-validation-metric-service';
import { getLogger } from '../../utils/logger';
import { withConnection } from '../with-connection';

const defaultLog = getLogger('queue/jobs/compute-submission-upload-validation-metric-job');

/**
 * Job data for computing validation metrics for one submission upload.
 */
export interface IComputeSubmissionUploadValidationMetricJobData {
  submissionUploadId: string;
}

/**
 * Compute and persist validation metrics for each upload in the batch.
 *
 * Each upload runs in its own transaction. Errors are logged and rethrown so pg-boss
 * can apply the queue's retry policy.
 */
export const computeSubmissionUploadValidationMetricJobHandler: PgBoss.WorkHandler<
  IComputeSubmissionUploadValidationMetricJobData
> = async (jobs) => {
  await Promise.all(
    jobs.map(async (job) => {
      const { submissionUploadId } = job.data;

      defaultLog.info({
        label: 'computeSubmissionUploadValidationMetricJobHandler',
        message: 'Processing submission upload validation metrics job',
        jobId: job.id,
        submissionUploadId
      });

      try {
        await withConnection(async (connection) => {
          const validationMetricService = new SubmissionUploadValidationMetricService(connection);
          await validationMetricService.computeSubmissionUploadValidationMetrics(submissionUploadId);
        });

        defaultLog.info({
          label: 'computeSubmissionUploadValidationMetricJobHandler',
          message: 'Submission upload validation metrics computed successfully',
          jobId: job.id,
          submissionUploadId
        });
      } catch (error) {
        defaultLog.error({
          label: 'computeSubmissionUploadValidationMetricJobHandler',
          message: 'Submission upload validation metrics job failed',
          jobId: job.id,
          submissionUploadId,
          error
        });

        throw error;
      }
    })
  );
};

/**
 * Log metric jobs that exhausted their retry attempts.
 *
 * Metric computation is derived from the upload data and can be safely retried manually;
 * exhausting retries does not change the upload lifecycle status.
 */
export const computeSubmissionUploadValidationMetricFailedHandler: PgBoss.WorkHandler<
  IComputeSubmissionUploadValidationMetricJobData
> = (jobs) => {
  for (const job of jobs) {
    const { submissionUploadId } = job.data;
    const jobOutput = (job as PgBoss.JobWithMetadata<IComputeSubmissionUploadValidationMetricJobData>).output;

    defaultLog.warn({
      label: 'computeSubmissionUploadValidationMetricFailedHandler',
      message: 'Submission upload validation metrics job failed after all retries',
      jobId: job.id,
      submissionUploadId,
      output: jobOutput ?? 'Job failed after all retries'
    });
  }

  return Promise.resolve();
};
