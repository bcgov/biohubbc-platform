import { IDBConnection } from '../database/db';
import { ReconciliationType } from '../models/reconciliation';
import {
  CreateSubmissionFeaturePropertyGeometry,
  GeometryBoundingBox,
  SubmissionFeaturePropertyGeometry
} from '../models/submission-feature-property-geometry';
import { SubmissionFeaturePropertyGeometryRepository } from '../repositories/submission-feature-property-geometry-repository';
import { SubmissionFeatureRepository } from '../repositories/submission-feature-repository';
import { DBService } from './db-service';

export class SubmissionFeaturePropertyGeometryService extends DBService {
  submissionFeaturePropertyGeometryRepository: SubmissionFeaturePropertyGeometryRepository;
  submissionFeatureRepository: SubmissionFeatureRepository;

  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionFeaturePropertyGeometryRepository = new SubmissionFeaturePropertyGeometryRepository(connection);
    this.submissionFeatureRepository = new SubmissionFeatureRepository(connection);
  }

  /**
   * Store a spatial property value for a submission feature.
   *
   * @param {CreateSubmissionFeaturePropertyGeometry} payload - Geometry value and the feature property it belongs to.
   * @return {*}  {Promise<SubmissionFeaturePropertyGeometry>}
   * @memberof SubmissionFeaturePropertyGeometryService
   */
  createSubmissionFeaturePropertyGeometry(
    payload: CreateSubmissionFeaturePropertyGeometry
  ): Promise<SubmissionFeaturePropertyGeometry> {
    return this.submissionFeaturePropertyGeometryRepository.insertSubmissionFeaturePropertyGeometry(payload);
  }

  /**
   * Get a single stored spatial property value by its own id.
   *
   * @param {number} submissionFeaturePropertyGeometryId
   * @return {*}  {Promise<SubmissionFeaturePropertyGeometry>}
   * @memberof SubmissionFeaturePropertyGeometryService
   */
  getSubmissionFeaturePropertyGeometryById(
    submissionFeaturePropertyGeometryId: number
  ): Promise<SubmissionFeaturePropertyGeometry> {
    return this.submissionFeaturePropertyGeometryRepository.getSubmissionFeaturePropertyGeometryById(
      submissionFeaturePropertyGeometryId
    );
  }

  /**
   * Get every stored spatial property value belonging to one submission feature.
   *
   * @param {number} submissionFeatureId
   * @return {*}  {Promise<SubmissionFeaturePropertyGeometry[]>}
   * @memberof SubmissionFeaturePropertyGeometryService
   */
  getSubmissionFeaturePropertyGeometryBySubmissionFeatureId(
    submissionFeatureId: number
  ): Promise<SubmissionFeaturePropertyGeometry[]> {
    return this.submissionFeaturePropertyGeometryRepository.getSubmissionFeaturePropertyGeometryBySubmissionFeatureId(
      submissionFeatureId
    );
  }

  /**
   * Get the combined extent and count of a submission feature's published spatial properties.
   *
   * Answers whether a feature can be mapped at all, and where the map should open. The geometry
   * values themselves are deliberately not returned: they reach the browser as vector tiles from the
   * gateway, never through this API.
   *
   * @param {number} submissionId
   * @param {number} submissionFeatureId
   * @return {*}  {Promise<{ bbox: GeometryBoundingBox | null; geometry_count: number }>}
   * @memberof SubmissionFeaturePropertyGeometryService
   */
  getActiveGeometryExtent(
    submissionId: number,
    submissionFeatureId: number
  ): Promise<{ bbox: GeometryBoundingBox | null; geometry_count: number }> {
    return this.submissionFeaturePropertyGeometryRepository.getActiveGeometryExtent(submissionId, submissionFeatureId);
  }

  /**
   * Get the combined extent and count of a submission feature's published spatial properties, with the submission
   * the feature belongs to.
   *
   * The feature's own record supplies its submission, so callers identify the feature by id alone.
   *
   * @param {number} submissionFeatureId Feature to map.
   * @return {Promise<{ submissionId: number; bbox: GeometryBoundingBox | null; geometry_count: number }>} The
   * feature's submission, extent and geometry count.
   * @throws {ApiExecuteSQLError} If the feature is not a published feature.
   * @memberof SubmissionFeaturePropertyGeometryService
   */
  async getActiveGeometryExtentBySubmissionFeatureId(
    submissionFeatureId: number
  ): Promise<{ submissionId: number; bbox: GeometryBoundingBox | null; geometry_count: number }> {
    const { submission_id: submissionId } = await this.submissionFeatureRepository.getSubmissionIdBySubmissionFeatureId(
      submissionFeatureId
    );
    const extent = await this.getActiveGeometryExtent(submissionId, submissionFeatureId);

    return { submissionId, ...extent };
  }

  /**
   * Get the combined extent and count of the spatial properties of every active submission feature
   * belonging to one submission upload.
   *
   * Answers whether an upload can be mapped at all, and where the map should open. Active means not
   * ended rather than published, because an upload under review has never been approved. The
   * geometry values themselves are deliberately not returned: they reach the browser as vector
   * tiles from the gateway, never through this API.
   *
   * @param {number} submissionId
   * @param {string} submissionUploadId
   * @param {ReconciliationType | null} reconciliation Outcome whose features are framed, or null for every outcome.
   * @return {*}  {Promise<{ bbox: GeometryBoundingBox | null; geometry_count: number }>}
   * @memberof SubmissionFeaturePropertyGeometryService
   */
  getSubmissionUploadGeometryExtent(
    submissionId: number,
    submissionUploadId: string,
    reconciliation: ReconciliationType | null
  ): Promise<{ bbox: GeometryBoundingBox | null; geometry_count: number }> {
    return this.submissionFeaturePropertyGeometryRepository.getSubmissionUploadGeometryExtent(
      submissionId,
      submissionUploadId,
      reconciliation
    );
  }

  /**
   * Get the spatial extent of one current upload feature without requiring publication.
   *
   * @param {number} submissionId Submission boundary.
   * @param {string} submissionUploadId Upload boundary.
   * @param {number} submissionFeatureId Feature to map.
   * @returns {Promise<{ bbox: GeometryBoundingBox | null; geometry_count: number }>} Extent and geometry count.
   */
  async getSubmissionUploadFeatureGeometryExtent(
    submissionId: number,
    submissionUploadId: string,
    submissionFeatureId: number
  ): Promise<{ bbox: GeometryBoundingBox | null; geometry_count: number }> {
    const extent = await this.submissionFeaturePropertyGeometryRepository.getSubmissionUploadFeatureGeometryExtent(
      submissionId,
      submissionUploadId,
      submissionFeatureId
    );
    if (extent.min_x === null || extent.min_y === null || extent.max_x === null || extent.max_y === null) {
      return { bbox: null, geometry_count: 0 };
    }
    return {
      bbox: [extent.min_x, extent.min_y, extent.max_x, extent.max_y],
      geometry_count: extent.geometry_count
    };
  }
}
