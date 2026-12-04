import { IDBConnection } from '../database/db';
import {
  SubmissionFeatureForReview,
  SubmissionFeatureListFilters,
  SubmissionFeatureTypeName,
  SubmissionUploadFeatureListFilters
} from '../models/submission';
import { SubmissionFeatureRepository } from '../repositories/submission-feature-repository';
import { SubmissionFeature, SubmissionFeatureRecord } from '../repositories/submission-repository';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { DBService } from './db-service';

/**
 * Service for submission-feature scoped operations.
 *
 * @export
 * @class SubmissionFeatureService
 * @extends {DBService}
 */
export class SubmissionFeatureService extends DBService {
  submissionFeatureRepository: SubmissionFeatureRepository;

  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionFeatureRepository = new SubmissionFeatureRepository(connection);
  }

  /**
   * Get a submission feature record by uuid.
   *
   * @param {string} submissionFeatureUuid
   * @returns {Promise<SubmissionFeatureRecord>}
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeatureByUuid(submissionFeatureUuid: string): Promise<SubmissionFeatureRecord> {
    return this.submissionFeatureRepository.getSubmissionFeatureByUuid(submissionFeatureUuid);
  }

  /**
   * Get a submission feature record by id.
   *
   * @param {number} submissionFeatureId
   * @returns {Promise<SubmissionFeature>}
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeatureById(submissionFeatureId: number): Promise<SubmissionFeature> {
    return this.submissionFeatureRepository.getSubmissionFeatureById(submissionFeatureId);
  }

  /**
   * Get a submission's feature by id at any lifecycle stage: unreviewed, current or superseded.
   *
   * A superseded feature carries its `successor_submission_feature_id`.
   *
   * @param {number} submissionId Submission the feature must belong to.
   * @param {number} submissionFeatureId
   * @returns {Promise<SubmissionFeature>}
   * @throws {ApiNotFoundError} If the submission has no feature with the id.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeatureBySubmissionId(
    submissionId: number,
    submissionFeatureId: number
  ): Promise<SubmissionFeature> {
    return this.submissionFeatureRepository.getSubmissionFeatureBySubmissionId(submissionId, submissionFeatureId);
  }

  /**
   * Get any feature row owned by an upload for administrative review.
   *
   * @param {number} submissionId ID of the submission that owns the upload.
   * @param {string} submissionUploadId UUID of the submission upload.
   * @param {number} submissionFeatureId ID of the feature to return.
   * @returns {Promise<SubmissionFeature>} The requested submission feature.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionUploadFeature(
    submissionId: number,
    submissionUploadId: string,
    submissionFeatureId: number
  ): Promise<SubmissionFeature> {
    return this.submissionFeatureRepository.getSubmissionUploadFeature(
      submissionId,
      submissionUploadId,
      submissionFeatureId
    );
  }

  /**
   * Count features owned by an upload that have ever been activated.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<number>} Number of upload-owned features with an effective date.
   * @memberof SubmissionFeatureService
   */
  async getActivatedSubmissionFeatureCountBySubmissionUploadId(submissionUploadId: string): Promise<number> {
    return this.submissionFeatureRepository.getActivatedSubmissionFeatureCountBySubmissionUploadId(submissionUploadId);
  }

  /**
   * Count features in a submission that have ever been activated.
   *
   * @param {number} submissionId Submission identifier.
   * @returns {Promise<number>} Number of submission features with an effective date.
   * @memberof SubmissionFeatureService
   */
  async getActivatedSubmissionFeatureCountBySubmissionId(submissionId: number): Promise<number> {
    return this.submissionFeatureRepository.getActivatedSubmissionFeatureCountBySubmissionId(submissionId);
  }

  /**
   * Get one page of a submission's published features in a lifecycle.
   *
   * @param {number} submissionId ID of the submission whose features should be returned.
   * @param {SubmissionFeatureListFilters} filters Lifecycle and feature type of the published features returned.
   * @param {ApiPaginationOptions} [pagination] Optional pagination and sorting options.
   * @returns {Promise<SubmissionFeatureForReview[]>} The page of matching features.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeatures(
    submissionId: number,
    filters: SubmissionFeatureListFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SubmissionFeatureForReview[]> {
    return this.submissionFeatureRepository.getSubmissionFeatures(submissionId, filters, pagination);
  }

  /**
   * Count a submission's published features in a lifecycle.
   *
   * @param {number} submissionId ID of the submission whose features should be counted.
   * @param {SubmissionFeatureListFilters} filters Lifecycle and feature type of the published features counted.
   * @returns {Promise<number>} Number of matching features.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeaturesCount(submissionId: number, filters: SubmissionFeatureListFilters): Promise<number> {
    return this.submissionFeatureRepository.getSubmissionFeaturesCount(submissionId, filters);
  }

  /**
   * List the feature types of a submission's published features in a lifecycle.
   *
   * @param {number} submissionId Submission whose feature types are returned.
   * @param {SubmissionFeatureListFilters} filters Lifecycle of the published features considered.
   * @returns {Promise<SubmissionFeatureTypeName[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeatureTypes(
    submissionId: number,
    filters: SubmissionFeatureListFilters
  ): Promise<SubmissionFeatureTypeName[]> {
    return this.submissionFeatureRepository.getSubmissionFeatureTypes(submissionId, filters);
  }

  /**
   * Get one page of an upload's features, at any lifecycle stage.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are returned.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type of the features returned.
   * @param {ApiPaginationOptions} [pagination] Optional pagination and sorting options.
   * @returns {Promise<SubmissionFeatureForReview[]>} The page of the upload's features.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionUploadFeatures(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SubmissionFeatureForReview[]> {
    return this.submissionFeatureRepository.getSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      filters,
      pagination
    );
  }

  /**
   * Count an upload's features, at any lifecycle stage.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are counted.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type of the features counted.
   * @returns {Promise<number>} Number of the upload's features.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionUploadFeaturesCount(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters
  ): Promise<number> {
    return this.submissionFeatureRepository.getSubmissionUploadFeaturesCount(submissionId, submissionUploadId, filters);
  }

  /**
   * List the feature types of an upload's features, at any lifecycle stage.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose feature types are returned.
   * @returns {Promise<SubmissionFeatureTypeName[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionUploadFeatureTypes(
    submissionId: number,
    submissionUploadId: string
  ): Promise<SubmissionFeatureTypeName[]> {
    return this.submissionFeatureRepository.getSubmissionUploadFeatureTypes(submissionId, submissionUploadId);
  }
}
