import { IDBConnection } from '../database/db';
import { SubmissionUploadValidationMetricRepository } from '../repositories/submission-upload-validation-metric-repository';
import { DBService } from './db-service';

export class SubmissionUploadValidationMetricService extends DBService {
  submissionUploadValidationMetricRepository: SubmissionUploadValidationMetricRepository;

  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionUploadValidationMetricRepository =
      new SubmissionUploadValidationMetricRepository(connection);
  }

  async computeSubmissionUploadValidationMetrics(submissionUploadId: string): Promise<void> {
    await this.submissionUploadValidationMetricRepository.computeSubmissionUploadValidationMetrics(
      submissionUploadId
    );
  }
}