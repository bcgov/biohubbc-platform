import { IDBConnection } from '../database/db';
import {
  SubmissionFeatureLifecycle,
  SubmissionFeatureListFilters,
  SubmissionFeaturePage,
  SubmissionFeatureTypeCount,
  SubmissionUploadFeatureListFilters
} from '../models/submission';
import { SubmissionFeatureRepository } from '../repositories/submission-feature-repository';
import { SubmissionFeature, SubmissionFeatureRecord } from '../repositories/submission-repository';
import { makeSearchFeatureCursorPage } from '../utils/pagination';
import { ApiCursorPaginationOptions } from '../zod-schema/pagination';
import { DBService } from './db-service';
import { FeaturePropertyService } from './feature-property-service';

/**
 * Service for submission-feature scoped operations.
 *
 * @export
 * @class SubmissionFeatureService
 * @extends {DBService}
 */
export class SubmissionFeatureService extends DBService {
  submissionFeatureRepository: SubmissionFeatureRepository;
  featurePropertyService: FeaturePropertyService;

  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionFeatureRepository = new SubmissionFeatureRepository(connection);
    this.featurePropertyService = new FeaturePropertyService(connection);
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
   * Get one cursor page of a submission's published features of one type in a lifecycle, with the type's columns.
   *
   * @param {number} submissionId ID of the submission whose features should be returned.
   * @param {SubmissionFeatureListFilters} filters Lifecycle and feature type of the published features returned.
   * @param {ApiCursorPaginationOptions} pagination Page size, sort and cursor.
   * @returns {Promise<SubmissionFeaturePage>} The page of features, the type's columns and adjacent-page cursors.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeaturePage(
    submissionId: number,
    filters: SubmissionFeatureListFilters,
    pagination: ApiCursorPaginationOptions
  ): Promise<SubmissionFeaturePage> {
    const lookahead = { ...pagination, limit: pagination.limit + 1 };
    const rows = await this.submissionFeatureRepository.getSubmissionFeatures(submissionId, filters, lookahead);
    const properties = await this.featurePropertyService.getFeatureTypeProperties(filters.featureTypeName);
    const page = makeSearchFeatureCursorPage(rows, pagination);

    return { ...page, properties };
  }

  /**
   * List the feature types of a submission's published features in a lifecycle, with the number of features of each.
   *
   * @param {number} submissionId Submission whose feature types are returned.
   * @param {SubmissionFeatureLifecycle} lifecycle Lifecycle of the published features considered.
   * @returns {Promise<SubmissionFeatureTypeCount[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionFeatureTypes(
    submissionId: number,
    lifecycle: SubmissionFeatureLifecycle
  ): Promise<SubmissionFeatureTypeCount[]> {
    return this.submissionFeatureRepository.getSubmissionFeatureTypes(submissionId, lifecycle);
  }

  /**
   * Get one cursor page of an upload's features of one type, at any lifecycle stage, with the type's columns.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose features are returned.
   * @param {SubmissionUploadFeatureListFilters} filters Feature type and reconciliation outcome of the features returned.
   * @param {ApiCursorPaginationOptions} pagination Page size, sort and cursor.
   * @returns {Promise<SubmissionFeaturePage>} The page of features, the type's columns and adjacent-page cursors.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionUploadFeaturePage(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureListFilters,
    pagination: ApiCursorPaginationOptions
  ): Promise<SubmissionFeaturePage> {
    const rows = await this.submissionFeatureRepository.getSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      filters,
      { ...pagination, limit: pagination.limit + 1 }
    );
    const properties = await this.featurePropertyService.getFeatureTypeProperties(filters.featureTypeName);
    const page = makeSearchFeatureCursorPage(rows, pagination);

    return { ...page, properties };
  }

  /**
   * List the feature types of an upload's features at any lifecycle stage, with the number of features of each.
   *
   * @param {number} submissionId Submission the upload belongs to.
   * @param {string} submissionUploadId Upload whose feature types are returned.
   * @returns {Promise<SubmissionFeatureTypeCount[]>} The feature types, ordered by name.
   * @memberof SubmissionFeatureService
   */
  async getSubmissionUploadFeatureTypes(
    submissionId: number,
    submissionUploadId: string
  ): Promise<SubmissionFeatureTypeCount[]> {
    return this.submissionFeatureRepository.getSubmissionUploadFeatureTypes(submissionId, submissionUploadId);
  }
}
