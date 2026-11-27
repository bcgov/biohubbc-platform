import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import {
  SUBMISSION_ACTIVE_STATE_LOCK_PREFIX,
  SUBMISSION_ACTIVE_STATE_LOCK_SEED
} from '../constants/database-lock-keys';
import { getKnex, getKnexQueryBuilder } from '../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../errors/api-error';
import { CountResult } from '../models/count';
import {
  AdminSubmissionListFilters,
  AdminSubmissionListItem,
  SubmissionContributorMembership,
  SubmissionFeatureForReview,
  SubmissionFilters,
  SubmissionSummary
} from '../models/submission';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { BaseRepository } from './base-repository';
import { SECURITY_APPLIED_STATUS } from './security-repository';
import {
  buildCallerGrantsQuery,
  buildSecurityFilter,
  isEffectivelySecured,
  isSubmissionFeatureCurrent
} from './sql-fragments';

export interface ISubmissionFeature {
  id: string | null;
  type: string;
  properties: Record<string, unknown>;
  child_features: ISubmissionFeature[];
}

export interface ISpatialComponentCount {
  spatial_type: string;
  count: number;
}

export interface ISearchSubmissionCriteria {
  keyword?: string;
  spatial?: string;
}

export interface ISubmissionRecord {
  submission_id?: number;
  uuid: string;
  create_date?: string;
  create_user?: string;
  update_date?: string;
  update_user?: string;
  revision_count?: string;
}

export interface ICreateSubmission {
  uuid: string;
  system_user_id: number;
  contributor_id: number;
  name: string;
  description: string;
  comment: string;
  /** Blueprint for uploads that do not name one; null falls back to the system default blueprint. */
  default_blueprint_id: number | null;
}

export interface ICreateSubmissionWithTeam extends ICreateSubmission {
  team_id: string;
}

export const SubmissionFeatureRecord = z.object({
  submission_feature_id: z.number(),
  uuid: z.string(),
  urn: z.string(),
  submission_id: z.number(),
  feature_type_id: z.number(),
  source_id: z.string().nullable(),
  data: z.record(z.string(), z.any()),
  content_hash: z.string().nullable(),
  reconciliation: z.enum(['new', 'modified', 'unmodified']).nullable(),
  successor_submission_feature_id: z.number().nullable(),
  parent_submission_feature_id: z.number().nullable(),
  record_effective_date: z.string(),
  record_end_date: z.string().nullable(),
  create_date: z.string()
});

export type SubmissionFeatureRecord = z.infer<typeof SubmissionFeatureRecord>;

export const SubmissionFeature = z.object({
  submission_feature_id: z.number(),
  uuid: z.string(),
  urn: z.string(),
  create_date: z.string(),
  submission_id: z.number(),
  feature_type_id: z.number(),
  source_id: z.string().nullable(),
  successor_submission_feature_id: z.number().nullable(),
  terminal_submission_feature_id: z.number().nullable(),
  feature_type_name: z.string(),
  submission_name: z.string(),
  contributor_name: z.string(),
  secured: z.boolean(),
  security_reasons: z.array(z.string())
});

export type SubmissionFeature = z.infer<typeof SubmissionFeature>;

export const FeatureTypeRecord = z.object({
  feature_type_id: z.number(),
  name: z.string(),
  display_name: z.string(),
  description: z.string(),
  sort: z.number().nullable(),
  record_effective_date: z.string(),
  record_end_date: z.string().nullable(),
  create_date: z.string(),
  create_user: z.number(),
  update_date: z.string().nullable(),
  update_user: z.number().nullable(),
  revision_count: z.number()
});

export type FeatureTypeRecord = z.infer<typeof FeatureTypeRecord>;

export interface ISubmissionRecordWithSpatial {
  id: string;
  source: Record<string, unknown>;
  observation_count: number;
}

/**
 * Submission table model.
 *
 * @export
 * @interface ISubmissionModel
 */
export interface ISubmissionModel {
  submission_id?: number;
  uuid: string;
  system_user_id: number;
  team_id: string;
  comment?: string | null;
  default_blueprint_id?: number | null;
  security_review_timestamp?: string | null;
  create_date?: string;
  create_user?: number;
  update_date?: string | null;
  update_user?: number | null;
  revision_count?: number;
}

export interface ISubmissionModelWithStatus extends ISubmissionModel {
  submission_status: string;
}

/**
 * Submission source transform table model.
 *
 * @export
 * @interface ISourceTransformModel
 */
export interface ISourceTransformModel {
  source_transform_id: number;
  system_user_id: number;
  version: number;
  metadata_transform: string | null;
  metadata_index: string | null;
  record_effective_date: string;
  record_end_date: string | null;
  create_date: string;
  create_user: number;
  update_date: string | null;
  update_user: number | null;
  revision_count: number;
}

export enum SUBMISSION_STATUS_TYPE {
  'PUBLISHED' = 'Published',
  'REJECTED' = 'Rejected',
  'SYSTEM_ERROR' = 'System Error',
  //Success
  'OUT_DATED_RECORD' = 'Out Dated Record',
  'INGESTED' = 'Ingested',
  'UPLOADED' = 'Uploaded',
  'VALIDATED' = 'Validated',
  'SECURED' = 'Secured',
  'EML_INGESTED' = 'EML Ingested',
  'EML_TO_JSON' = 'EML To JSON',
  'METADATA_TO_ES' = 'Metadata To ES',
  'NORMALIZED' = 'Normalized',
  'SPATIAL_TRANSFORM_UNSECURE' = 'Spatial Transform Unsecure',
  'SPATIAL_TRANSFORM_SECURE' = 'Spatial Transform Secure',
  //Failure
  'FAILED_INGESTION' = 'Failed Ingestion',
  'FAILED_UPLOAD' = 'Failed Upload',
  'FAILED_VALIDATION' = 'Failed Validation',
  'FAILED_SECURITY' = 'Failed Security',
  'FAILED_EML_INGESTION' = 'Failed EML Ingestion',
  'FAILED_EML_TO_JSON' = 'Failed EML To JSON',
  'FAILED_METADATA_TO_ES' = 'Failed Metadata To ES',
  'FAILED_NORMALIZATION' = 'Failed Normalization',
  'FAILED_SPATIAL_TRANSFORM_UNSECURE' = 'Failed Spatial Transform Unsecure',
  'FAILED_SPATIAL_TRANSFORM_SECURE' = 'Failed Spatial Transform Secure'
}

export enum SUBMISSION_MESSAGE_TYPE {
  'NOTICE' = 'Notice',
  'ERROR' = 'Error',
  'WARNING' = 'Warning',
  'DEBUG' = 'Debug'
}

export interface ISubmissionObservationRecord {
  submission_observation_id?: number;
  submission_id: number;
  darwin_core_source: any;
  submission_security_request?: string | null;
  security_review_timestamp?: string | null;
  foi_reason?: string | boolean | null;
  record_effective_timestamp?: string | null;
  record_end_timestamp?: string | null;
  create_date?: string;
  create_user?: string;
  update_date?: string;
  update_user?: string;
  revision_count?: string;
}

export const SubmissionRecord = z.object({
  submission_id: z.number(),
  uuid: z.string(),
  security_review_timestamp: z.string().nullable(),
  submitted_timestamp: z.string(),
  system_user_id: z.number(),
  contributor_id: z.number(),
  name: z.string(),
  description: z.string().nullable(),
  comment: z.string().nullable(),
  publish_timestamp: z.string().nullable(),
  record_end_date: z.string().nullable(),
  create_date: z.string(),
  create_user: z.number(),
  update_date: z.string().nullable(),
  update_user: z.number().nullable(),
  revision_count: z.number()
});

export type SubmissionRecord = z.infer<typeof SubmissionRecord>;

export const SubmissionRecordWithSecurity = SubmissionRecord.omit({ comment: true }).extend({
  security: z.nativeEnum(SECURITY_APPLIED_STATUS),
  contributor_name: z.string(),
  last_approved_upload_date: z.string().nullable(),
  feature_types: z.array(z.string())
});

export type SubmissionRecordWithSecurity = z.infer<typeof SubmissionRecordWithSecurity>;

export const SubmissionRecordPublishedForPublic = SubmissionRecord.extend({
  security: z.nativeEnum(SECURITY_APPLIED_STATUS),
  root_feature_type_id: z.number(),
  root_feature_type_name: z.string(),
  root_feature_type_display_name: z.string()
}).omit({
  comment: true // Should not be included in public (non-admin) response
});

export type SubmissionRecordPublishedForPublic = z.infer<typeof SubmissionRecordPublishedForPublic>;

export const SubmissionMessageRecord = z.object({
  submission_message_id: z.number(),
  submission_message_type_id: z.number(),
  submission_id: z.number(),
  label: z.string(),
  message: z.string(),
  data: z.record(z.string(), z.any()).nullable(),
  create_date: z.string(),
  create_user: z.number(),
  update_date: z.string().nullable(),
  update_user: z.number().nullable(),
  revision_count: z.number()
});

export type SubmissionMessageRecord = z.infer<typeof SubmissionMessageRecord>;

/**
 * A repository class for accessing submission data.
 *
 * @export
 * @class SubmissionRepository
 * @extends {BaseRepository}
 */
export class SubmissionRepository extends BaseRepository {
  /**
   * Find the current submission's active contributor and the caller's membership in it.
   *
   * @param {string} submissionUuid Submission whose owner is checked.
   * @param {number} systemUserId Authenticated caller.
   * @return {Promise<SubmissionContributorMembership | undefined>} Membership in the active owner, if available.
   * @memberof SubmissionRepository
   */
  async findSubmissionContributorMembership(
    submissionUuid: string,
    systemUserId: number
  ): Promise<SubmissionContributorMembership | undefined> {
    const sql = SQL`
      SELECT EXISTS (
        SELECT 1 FROM contributor_system_user csu
        WHERE csu.contributor_id = c.contributor_id
          AND csu.system_user_id = ${systemUserId} AND csu.record_end_date IS NULL
      ) AS is_member
      FROM submission s
      JOIN contributor c ON c.contributor_id = s.contributor_id AND c.record_end_date IS NULL
      WHERE s.uuid = ${submissionUuid}
        AND (s.record_end_date IS NULL OR s.record_end_date > NOW());
    `;
    const response = await this.connection.sql(sql, SubmissionContributorMembership);
    return response.rows[0];
  }

  /**
   * Lock the submission's current feature state for the current transaction.
   *
   * Reconciliation and publication use the same submission-scoped advisory lock so
   * that a baseline cannot change while an upload is being classified or published.
   *
   * @param {number} submissionId Submission identifier.
   * @returns {Promise<void>}
   * @memberof SubmissionRepository
   */
  async lockSubmissionFeatureStateForSubmissionId(submissionId: number): Promise<void> {
    await this.connection.sql(SQL`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${SUBMISSION_ACTIVE_STATE_LOCK_PREFIX} || ':' || ${submissionId}::text, ${SUBMISSION_ACTIVE_STATE_LOCK_SEED})
      );
    `);
  }

  /**
   * Insert a new submission record.
   *
   * @param {ICreateSubmissionWithTeam} submissionData
   * @returns {Promise<{ submission_id: number }>}
   * @memberof SubmissionRepository
   */
  async insertSubmissionRecord(submissionData: ICreateSubmissionWithTeam): Promise<{ submission_id: number }> {
    const sqlStatement = SQL`
      INSERT INTO submission (
        uuid,
        system_user_id,
        team_id,
        contributor_id,
        name,
        description,
        comment,
        default_blueprint_id
      ) VALUES (
        ${submissionData.uuid},
        ${submissionData.system_user_id},
        ${submissionData.team_id},
        ${submissionData.contributor_id},
        ${submissionData.name},
        ${submissionData.description},
        ${submissionData.comment},
        ${submissionData.default_blueprint_id}
      )
      RETURNING
        submission_id;
    `;

    const response = await this.connection.sql<{ submission_id: number }>(sqlStatement);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert submission record', [
        'SubmissionRepository->insertSubmissionRecord',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Set the blueprint that new uploads of an active submission use when the upload request does not name one.
   *
   * @param {number} submissionId - The submission to update.
   * @param {number} blueprintId - The submission's new default blueprint.
   * @returns {Promise<void>} - Resolves after the submission's default blueprint has been updated.
   * @throws {ApiNotFoundError} - If no active submission was updated.
   * @memberof SubmissionRepository
   */
  async updateSubmissionDefaultBlueprint(submissionId: number, blueprintId: number): Promise<void> {
    const sqlStatement = SQL`
      UPDATE submission
      SET
        default_blueprint_id = ${blueprintId}
      WHERE
        submission_id = ${submissionId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sqlStatement);

    if (response.rowCount !== 1) {
      throw new ApiNotFoundError('Submission not found', [
        'SubmissionRepository->updateSubmissionDefaultBlueprint',
        { submissionId }
      ]);
    }
  }

  /**
   * Insert a new submission record.
   *
   * @param {string} uuid
   * @param {string} name
   * @param {string} description A description of the submission. Should not contain any sensitive information.
   * @param {string} comment An internal comment/description of the submission for administrative purposes. May contain
   * sensitive information. Should never be shared with the general public.
   * @param {number} contributorId
   * @param {string} teamId
   * @returns {Promise<SubmissionRecord>}
   * @memberof SubmissionRepository
   */
  async insertSubmissionRecordWithPotentialConflict(
    uuid: string,
    name: string,
    description: string,
    comment: string,
    systemUserId: number,
    contributorId: number,
    teamId: string
  ): Promise<SubmissionRecord> {
    const sqlStatement = SQL`
      INSERT INTO submission (
        uuid,
        submitted_timestamp,
        name,
        description,
        comment,
        system_user_id,
        team_id,
        contributor_id
      ) VALUES (
        ${uuid},
        now(),
        ${name},
        ${description},
        ${comment},
        ${systemUserId},
        ${teamId},
        ${contributorId}
      )
      RETURNING
        submission_id,
        uuid,
        security_review_timestamp,
        submitted_timestamp,
        system_user_id,
        contributor_id,
        name,
        description,
        comment,
        publish_timestamp,
        record_end_date,
        create_date,
        create_user,
        update_date,
        update_user,
        revision_count;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionRecord);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get or insert submission record', [
        'SubmissionRepository->insertSubmissionRecordWithPotentialConflict',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Delete feature relationships owned by features from one upload.
   *
   * @param {string} submissionUploadId Submission upload identifier whose pending feature relationships are deleted.
   * @returns {Promise<void>} Resolves after upload-owned feature relationship rows have been deleted.
   * @memberof SubmissionRepository
   */
  async deleteSubmissionFeatureRelationshipsBySubmissionUploadId(submissionUploadId: string): Promise<void> {
    const sqlStatement = SQL`
      DELETE FROM submission_feature_feature
      WHERE source_feature_id IN (
        SELECT submission_feature_id
        FROM submission_feature
        WHERE submission_upload_id = ${submissionUploadId}::uuid
          AND record_effective_date IS NULL
          AND record_end_date IS NULL
      );
    `;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Update the parent reference for a submission feature.
   *
   * @param {number} submissionFeatureId The ID of the feature to update.
   * @param {number} parentSubmissionFeatureId The ID of the parent feature.
   * @returns {Promise<void>}
   * @memberof SubmissionRepository
   */
  async updateSubmissionFeatureParent(submissionFeatureId: number, parentSubmissionFeatureId: number): Promise<void> {
    const sqlStatement = SQL`
      UPDATE submission_feature
      SET parent_submission_feature_id = ${parentSubmissionFeatureId}
      WHERE submission_feature_id = ${submissionFeatureId};
    `;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Bulk update parent references for features belonging to a submission upload.
   *
   * @param {string} submissionUploadId The submission_upload_id scope.
   * @param {{ submission_feature_id: number; parent_submission_feature_id: number }[]} pairs The child-parent pairs.
   * @returns {Promise<void>}
   * @memberof SubmissionRepository
   */
  async updateSubmissionFeatureParents(
    submissionUploadId: string,
    pairs: { submission_feature_id: number; parent_submission_feature_id: number }[]
  ): Promise<void> {
    if (!pairs.length) {
      return;
    }

    const submissionFeatureIds = pairs.map((pair) => pair.submission_feature_id);
    const parentSubmissionFeatureIds = pairs.map((pair) => pair.parent_submission_feature_id);

    const sqlStatement = SQL`
      UPDATE submission_feature AS sf
      SET parent_submission_feature_id = mappings.parent_submission_feature_id
      FROM unnest(
        ${submissionFeatureIds}::integer[],
        ${parentSubmissionFeatureIds}::integer[]
      ) AS mappings(submission_feature_id, parent_submission_feature_id)
      WHERE sf.submission_feature_id = mappings.submission_feature_id
        AND sf.submission_upload_id = ${submissionUploadId};
    `;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Get feature type id by name.
   *
   * @param {string} name
   * @returns {Promise<{ feature_type_id: number }>}
   * @memberof SubmissionRepository
   */
  async getFeatureTypeIdByName(name: string): Promise<{ feature_type_id: number }> {
    const sqlStatement = SQL`
      SELECT
        feature_type_id
      FROM
        feature_type
      WHERE
        name = ${name};
    `;

    const response = await this.connection.sql<{ feature_type_id: number }>(sqlStatement);

    if (!response.rowCount) {
      throw new ApiExecuteSQLError('Failed to get feature type record', [
        'SubmissionRepository->getFeatureTypeByName',
        'rowCount was null or undefined, expected rowCount != 0'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Fetch a submission record by primary id.
   *
   * @param {number} submissionId
   * @returns {Promise<ISubmissionModel>}
   * @memberof SubmissionRepository
   */
  async getSubmissionRecordBySubmissionId(submissionId: number): Promise<ISubmissionModel> {
    const sqlStatement = SQL`
      SELECT
        *
      FROM
        submission
      WHERE
        submission_id = ${submissionId};
    `;

    const response = await this.connection.sql<ISubmissionModel>(sqlStatement);

    if (!response.rowCount) {
      throw new ApiExecuteSQLError('Failed to get submission record', [
        'SubmissionRepository->getSubmissionRecordBySubmissionId',
        'rowCount was null or undefined, expected rowCount != 0'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Fetch a submission_id from uuid.
   *
   * @param {string} uuid - The submission UUID.
   * @returns {Promise<{ submission_id: number }>} The submission_id for the given UUID.
   * @throws {ApiNotFoundError} If no submission exists for the given UUID.
   * @memberof SubmissionRepository
   */
  async getSubmissionIdByUUID(uuid: string): Promise<{ submission_id: number }> {
    const sqlStatement = SQL`
      SELECT
        submission_id
      FROM
        submission
      WHERE
        uuid = ${uuid};
    `;

    const response = await this.connection.sql<{ submission_id: number }>(sqlStatement);
    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Submission not found', ['SubmissionRepository->getSubmissionIdByUUID', { uuid }]);
    }
    return response.rows[0];
  }

  /**
   * Get spatial component counts by survey id
   *
   * @param {string} surveyId
   * @returns {Promise<ISpatialComponentCount[]>}
   * @memberof SubmissionRepository
   */
  async getSpatialComponentCountBySurveyId(surveyId: string): Promise<ISpatialComponentCount[]> {
    const sqlStatement = SQL`
        SELECT
          features_array #> '{properties, type}' spatial_type,
          count(features_array #> '{properties, type}')::integer count
        FROM
          submission_spatial_component ssc,
          jsonb_array_elements(ssc.spatial_component -> 'features') features_array,
          submission s,
          submission_observation so
        WHERE s.uuid = ${surveyId}
        AND so.submission_id = s.submission_id
        AND ssc.submission_observation_id = so.submission_observation_id
        AND so.record_end_timestamp is null
        AND so.security_review_timestamp is not null
        GROUP BY spatial_type;
      `;
    const response = await this.connection.sql<ISpatialComponentCount>(sqlStatement);
    return response.rows;
  }

  /**
   * Fetch a submission source transform record by associated source system user id.
   *
   * @param {number} systemUserId
   * @returns {Promise<ISourceTransformModel>}
   * @memberof SubmissionRepository
   */
  async getSourceTransformRecordBySystemUserId(systemUserId: number, version?: string): Promise<ISourceTransformModel> {
    const queryBuilder = getKnexQueryBuilder()
      .select('*')
      .from('source_transform')
      .where('system_user_id', systemUserId)
      .and.where('record_end_date', null);

    if (version) {
      queryBuilder.and.where('version', version);
    }

    const response = await this.connection.knex<ISourceTransformModel>(queryBuilder);

    if (!response.rowCount) {
      throw new ApiExecuteSQLError('Failed to get submission source transform record', [
        'SubmissionRepository->getSourceTransformRecordBySystemUserId',
        'rowCount was null or undefined, expected rowCount != 0'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Fetch a submission source transform record by associated source transform id.
   *
   * @param {number} sourceTransformId
   * @returns {Promise<ISourceTransformModel>}
   * @memberof SubmissionRepository
   */
  async getSourceTransformRecordBySourceTransformId(sourceTransformId: number): Promise<ISourceTransformModel> {
    const sqlStatement = SQL`
        SELECT
          *
        FROM
          source_transform
        WHERE
          source_transform_id = ${sourceTransformId}
      `;

    const response = await this.connection.sql<ISourceTransformModel>(sqlStatement);

    if (!response.rowCount) {
      throw new ApiExecuteSQLError('Failed to get submission source transform record', [
        'SubmissionRepository->getSourceTransformRecordBySourceTransformId',
        'rowCount was null or undefined, expected rowCount != 0'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Insert a new submission status record.
   *
   * @param {number} submissionId
   * @param {SUBMISSION_STATUS_TYPE} submissionStatusType
   * @returns {Promise<{ submission_status_id: number; submission_status_type_id: number }>}
   * @memberof SubmissionRepository
   */
  async insertSubmissionStatus(
    submissionId: number,
    submissionStatusType: SUBMISSION_STATUS_TYPE
  ): Promise<{ submission_status_id: number; submission_status_type_id: number }> {
    const sqlStatement = SQL`
    INSERT INTO submission_status (
      submission_id,
      submission_status_type_id,
      event_timestamp
    ) VALUES (
      ${submissionId},
      (
        SELECT
          submission_status_type_id
        FROM
          submission_status_type
        WHERE
          name = ${submissionStatusType}
      ),
      now()
    )
    RETURNING
      submission_status_id,
      submission_status_type_id;
  `;

    const response = await this.connection.sql<{ submission_status_id: number; submission_status_type_id: number }>(
      sqlStatement
    );

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert submission status record', [
        'SubmissionRepository->insertSubmissionStatus',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Insert a submission message record.
   *
   * @param {number} submissionStatusId
   * @param {SUBMISSION_MESSAGE_TYPE} submissionMessageType
   * @returns {Promise<{ submission_message_id: number; submission_message_type_id: number }>}
   * @memberof SubmissionRepository
   */
  async insertSubmissionMessage(
    submissionStatusId: number,
    submissionMessageType: SUBMISSION_MESSAGE_TYPE,
    submissionMessage: string
  ): Promise<{ submission_message_id: number; submission_message_type_id: number }> {
    const sqlStatement = SQL`
      INSERT INTO submission_message (
        submission_status_id,
        submission_message_type_id,
        event_timestamp,
        message
      ) VALUES (
        ${submissionStatusId},
        (
          SELECT
            submission_message_type_id
          FROM
            submission_message_type
          WHERE
            name = ${submissionMessageType}
        ),
        now(),
        ${submissionMessage}
      )
      RETURNING
        submission_message_id,
        submission_message_type_id;
    `;

    const response = await this.connection.sql<{ submission_message_id: number; submission_message_type_id: number }>(
      sqlStatement
    );

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert submission message record', [
        'SubmissionRepository->insertSubmissionMessage',
        'rowCount was null or undefined, expected rowCount = 1'
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get one page of every active submission in the system, with the name of its contributor.
   *
   * @param {AdminSubmissionListFilters} filters - Optional keyword matched against the submission name.
   * @param {ApiPaginationOptions} pagination - Page, page size and a sort column restricted by the endpoint.
   * @returns {Promise<AdminSubmissionListItem[]>} The page of submissions, with stable ordering.
   * @memberof SubmissionRepository
   */
  async getAdminSubmissionList(
    filters: AdminSubmissionListFilters,
    pagination: ApiPaginationOptions
  ): Promise<AdminSubmissionListItem[]> {
    const knex = getKnex();

    // Every sortable field is a selected output column, which Postgres prefers over same-named input columns.
    const query = knex('submission as s')
      .select(
        's.submission_id',
        's.uuid',
        's.name',
        'c.client_id as contributor_name',
        's.submitted_timestamp',
        's.publish_timestamp'
      )
      .join('contributor as c', 'c.contributor_id', 's.contributor_id')
      .whereNull('s.record_end_date');

    if (filters.keyword) {
      query.whereILike('s.name', `%${filters.keyword}%`);
    }

    query
      .orderBy(pagination.sort ?? 'submitted_timestamp', pagination.order ?? 'desc')
      .orderBy('s.submission_id', 'desc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);

    const response = await this.connection.knex(query, AdminSubmissionListItem);

    return response.rows;
  }

  /**
   * Get the number of active submissions in the system matching the filters.
   *
   * @param {AdminSubmissionListFilters} filters - Optional keyword matched against the submission name.
   * @returns {Promise<number>} The number of matching submissions.
   * @memberof SubmissionRepository
   */
  async getAdminSubmissionCount(filters: AdminSubmissionListFilters): Promise<number> {
    const knex = getKnex();

    const query = knex('submission as s').select(knex.raw('count(*)::integer as count')).whereNull('s.record_end_date');

    if (filters.keyword) {
      query.whereILike('s.name', `%${filters.keyword}%`);
    }

    const response = await this.connection.knex(query, CountResult);

    return response.rows[0].count;
  }

  /**
   * Get all submissions accessible through submission-team membership.
   *
   * @param {number} systemUserId - The system user ID to fetch submissions for.
   * @param {ApiPaginationOptions} pagination
   * @param {SubmissionFilters} [filters]
   * @returns {Promise<SubmissionSummary[]>}
   * @memberof SubmissionRepository
   */
  async getSubmissionsByUserId(
    systemUserId: number,
    pagination: ApiPaginationOptions,
    filters?: SubmissionFilters
  ): Promise<SubmissionSummary[]> {
    const knex = getKnex();
    const sort = pagination.sort;
    const order = pagination.order;

    const sortColumnMap: Record<string, string> = {
      submission_id: 's.submission_id',
      name: 's.name',
      submitted_timestamp: 's.submitted_timestamp',
      security: 'security'
    };

    const requestedSort = sort ? sortColumnMap[sort] : undefined;
    const resolvedSort = requestedSort ?? 's.submitted_timestamp';
    const resolvedOrder = order === 'asc' ? 'asc' : 'desc';
    const normalizedSearch = filters?.search?.trim().toLowerCase();

    const queryBuilder = knex('team_member as tm')
      .innerJoin('team as t', function () {
        this.on('t.team_id', '=', 'tm.team_id').andOnNull('t.record_end_date');
      })
      .innerJoin('submission as s', function () {
        this.on('s.team_id', '=', 'tm.team_id').andOnNull('s.record_end_date');
      })
      .leftJoin('submission_feature as sf', function () {
        this.on('sf.submission_id', 's.submission_id').andOn(knex.raw(isSubmissionFeatureCurrent('sf')));
      })
      .leftJoin('submission_feature_security as sfs', function () {
        this.on('sfs.submission_feature_id', '=', 'sf.submission_feature_id')
          .andOn(knex.raw('sfs.record_effective_date <= now()'))
          .andOn(knex.raw('(sfs.record_end_date IS NULL OR now() < sfs.record_end_date)'));
      })
      .leftJoin('submission_regions as sr', 'sr.submission_id', 's.submission_id')
      .leftJoin('region_lookup as rl', 'rl.region_id', 'sr.region_id')
      .where('tm.system_user_id', systemUserId)
      .whereNull('tm.record_end_date')
      .select([
        's.submission_id',
        's.uuid',
        's.system_user_id',
        's.contributor_id',
        's.publish_timestamp',
        's.submitted_timestamp',
        's.name',
        's.description',
        's.comment',
        's.create_user',
        's.update_user',
        knex.raw(
          `
          CASE
            WHEN COUNT(sf.submission_feature_id) = 0 OR s.security_review_timestamp IS NULL THEN ?
            WHEN COUNT(sfs.submission_feature_security_id) = 0 THEN ?
            WHEN COUNT(sfs.submission_feature_security_id) = COUNT(sf.submission_feature_id) THEN ?
            ELSE ?
          END AS security
          `,
          [
            SECURITY_APPLIED_STATUS.PENDING,
            SECURITY_APPLIED_STATUS.UNSECURED,
            SECURITY_APPLIED_STATUS.SECURED,
            SECURITY_APPLIED_STATUS.PARTIALLY_SECURED
          ]
        ),
        knex.raw(`COALESCE(ARRAY_REMOVE(ARRAY_AGG(DISTINCT rl.region_name), NULL), '{}') AS regions`)
      ])
      .groupBy([
        's.submission_id',
        's.uuid',
        's.system_user_id',
        's.contributor_id',
        's.security_review_timestamp',
        's.publish_timestamp',
        's.submitted_timestamp',
        's.name',
        's.description',
        's.comment',
        's.create_user',
        's.update_user'
      ]);

    if (normalizedSearch) {
      queryBuilder.andWhereRaw('LOWER(s.name) LIKE ?', [`%${normalizedSearch}%`]);
    }

    this.applyPagination(queryBuilder, {
      ...pagination,
      sort: resolvedSort,
      order: resolvedOrder
    });

    const response = await this.connection.knex<SubmissionSummary>(queryBuilder);

    return response.rows;
  }

  /**
   * Count submissions accessible to the given system user through submission-team membership.
   *
   * @param {number} systemUserId
   * @param {SubmissionFilters} [filters]
   * @returns {Promise<number>}
   * @memberof SubmissionRepository
   */
  async getSubmissionsByUserIdCount(systemUserId: number, filters?: SubmissionFilters): Promise<number> {
    const normalizedSearch = filters?.search?.trim().toLowerCase();

    const sqlStatement = SQL`
      SELECT COUNT(*)::int AS count
      FROM (
        SELECT
          s.submission_id
        FROM team_member tm
        INNER JOIN team t
          ON  t.team_id = tm.team_id
          AND t.record_end_date IS NULL
        INNER JOIN submission s
          ON  s.team_id = tm.team_id
          AND s.record_end_date IS NULL
        WHERE
          tm.system_user_id = ${systemUserId}
          AND tm.record_end_date IS NULL
    `;

    if (normalizedSearch) {
      const searchPattern = `%${normalizedSearch}%`;
      sqlStatement.append(SQL` AND LOWER(s.name) LIKE ${searchPattern}`);
    }

    sqlStatement.append(SQL`
        GROUP BY s.submission_id
      ) AS counted_submissions;
    `);

    const response = await this.connection.sql(sqlStatement, z.object({ count: z.number() }));

    if (!response.rowCount) {
      return 0;
    }

    return response.rows[0].count;
  }

  /**
   * Get a submission record by id (with security status).
   *
   * Security status counts current features by effective security, so a feature secured only through an ancestor
   * counts as secured. Feature type tabs list only the types with at least one current feature the caller can see.
   *
   * @param {number} submissionId Submission identifier.
   * @param {number | null} systemUserId Caller identity used to filter feature type tabs, or null for anonymous.
   * @returns {Promise<SubmissionRecordWithSecurity>} Submission metadata, visible feature types, and security status.
   * @memberof SubmissionRepository
   */
  async getSubmissionRecordBySubmissionIdWithSecurity(
    submissionId: number,
    systemUserId: number | null
  ): Promise<SubmissionRecordWithSecurity> {
    const knex = getKnex();
    const tabSecurityFilter = buildSecurityFilter(knex, systemUserId, 'tab_submission_feature.submission_feature_id');
    // caller_grants is declared for every caller: the anonymous filter never reads it, and PostgreSQL does not
    // evaluate an unreferenced SELECT CTE.
    const query = knex.raw(
      `
      WITH caller_grants AS MATERIALIZED (?)
      SELECT
        submission.submission_id,
        submission.uuid,
        submission.security_review_timestamp,
        submission.submitted_timestamp,
        submission.system_user_id,
        submission.contributor_id,
        submission.name,
        submission.description,
        submission.publish_timestamp,
        submission.record_end_date,
        submission.create_date,
        submission.create_user,
        submission.update_date,
        submission.update_user,
        submission.revision_count,
        contributor.client_id as contributor_name,
        latest_approved_upload.create_date as last_approved_upload_date,
        submission_feature_types.feature_types,
        CASE
          WHEN submission_security.feature_count > 0 AND submission_security.searchable_feature_count = 0 THEN ?
          WHEN submission_security.secured_feature_count = 0 THEN ?
          WHEN submission_security.secured_feature_count = submission_security.feature_count THEN ?
          ELSE ?
        END as security
      FROM
        submission
      INNER JOIN
        contributor
      ON
        contributor.contributor_id = submission.contributor_id
      LEFT JOIN LATERAL (
        SELECT
          submission_upload.create_date
        FROM
          submission_upload
        WHERE
          submission_upload.submission_id = submission.submission_id
        AND
          submission_upload.decision = 'approved'
        AND
          (submission_upload.record_end_date IS NULL OR now() < submission_upload.record_end_date)
        ORDER BY
          submission_upload.create_date DESC,
          submission_upload.submission_upload_id DESC
        LIMIT 1
      ) latest_approved_upload ON TRUE
      INNER JOIN LATERAL (
        SELECT
          COALESCE(jsonb_agg(feature_types.name ORDER BY feature_types.is_root DESC, feature_types.name), '[]'::jsonb) as feature_types
        FROM (
          SELECT
            feature_type.name,
            bool_or(tab_submission_feature.parent_submission_feature_id IS NULL) as is_root
          FROM
            submission_feature tab_submission_feature
          INNER JOIN
            feature_type
          ON
            feature_type.feature_type_id = tab_submission_feature.feature_type_id
          INNER JOIN
            submission_feature_closure searchable_tab_feature
          ON
            searchable_tab_feature.source_submission_feature_id = tab_submission_feature.submission_feature_id
          AND
            searchable_tab_feature.target_submission_feature_id = tab_submission_feature.submission_feature_id
          WHERE
            tab_submission_feature.submission_id = submission.submission_id
          AND
            ${isSubmissionFeatureCurrent('tab_submission_feature')}
          AND
            ?
          GROUP BY
            feature_type.name
        ) feature_types
      ) submission_feature_types ON TRUE
      INNER JOIN LATERAL (
        SELECT
          COUNT(*)::integer AS feature_count,
          -- A current feature without its closure self-loop is not searchable yet; none being searchable means the
          -- closure rebuild after approval has not committed.
          COUNT(*) FILTER (
            WHERE EXISTS (
              SELECT 1
              FROM submission_feature_closure searchable_feature
              WHERE searchable_feature.source_submission_feature_id = current_submission_feature.submission_feature_id
                AND searchable_feature.target_submission_feature_id = current_submission_feature.submission_feature_id
            )
          )::integer AS searchable_feature_count,
          COUNT(*) FILTER (
            WHERE ${isEffectivelySecured('current_submission_feature.submission_feature_id')}
          )::integer AS secured_feature_count
        FROM
          submission_feature current_submission_feature
        WHERE
          current_submission_feature.submission_id = submission.submission_id
        AND
          ${isSubmissionFeatureCurrent('current_submission_feature')}
      ) submission_security ON TRUE
      WHERE
        submission.submission_id = ?;
    `,
      [
        buildCallerGrantsQuery(knex, systemUserId),
        SECURITY_APPLIED_STATUS.PENDING,
        SECURITY_APPLIED_STATUS.UNSECURED,
        SECURITY_APPLIED_STATUS.SECURED,
        SECURITY_APPLIED_STATUS.PARTIALLY_SECURED,
        tabSecurityFilter,
        submissionId
      ]
    );

    const response = await this.connection.knex(query, SubmissionRecordWithSecurity);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get submission record with security status', [
        'SubmissionRepository->getSubmissionRecordBySubmissionIdWithSecurity',
        `rowCount was ${response.rowCount}, expected rowCount === 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get all published submissions.
   *
   * Note: Will only return the most recent published submission for each uuid.
   *
   * @returns {Promise<SubmissionRecordPublishedForPublic[]>}
   * @memberof SubmissionRepository
   */
  async getPublishedSubmissions(): Promise<SubmissionRecordPublishedForPublic[]> {
    const sqlStatement = SQL`
      WITH RankedRows AS (
        SELECT
          t1.*,
          ROW_NUMBER() OVER (PARTITION BY t1.uuid ORDER BY t1.publish_timestamp DESC) AS rank
        FROM 
          submission t1
        WHERE
          t1.security_review_timestamp IS NOT NULL
        AND
          t1.publish_timestamp IS NOT NULL
      ),
      FilteredRows as (
        SELECT
          t2.*
        FROM 
          RankedRows t2
        WHERE
          t2.rank = 1
      )
      SELECT
        FilteredRows.submission_id,
        FilteredRows.uuid,
        FilteredRows.system_user_id,
        FilteredRows.contributor_id,
        FilteredRows.security_review_timestamp,
        FilteredRows.publish_timestamp,
        FilteredRows.submitted_timestamp,
        FilteredRows.name,
        FilteredRows.description,
        FilteredRows.record_end_date,
        FilteredRows.create_date,
        FilteredRows.create_user,
        FilteredRows.update_date,
        FilteredRows.update_user,
        FilteredRows.revision_count,
        feature_type.feature_type_id as root_feature_type_id,
        feature_type.name as root_feature_type_name,
        feature_type.display_name as root_feature_type_display_name,
        CASE
          WHEN COUNT(submission_feature_security.submission_feature_security_id) = 0 THEN ${SECURITY_APPLIED_STATUS.UNSECURED}
          WHEN COUNT(submission_feature_security.submission_feature_security_id) = COUNT(submission_feature.submission_feature_id) THEN ${SECURITY_APPLIED_STATUS.SECURED}
	      ELSE ${SECURITY_APPLIED_STATUS.PARTIALLY_SECURED}
        END as security
      FROM
        FilteredRows
      INNER JOIN
        submission_feature
      ON
        submission_feature.submission_id = FilteredRows.submission_id
      LEFT JOIN
        submission_feature_security
      ON
        submission_feature.submission_feature_id = submission_feature_security.submission_feature_id
      AND
        submission_feature_security.record_effective_date <= now()
      AND
        (submission_feature_security.record_end_date IS NULL OR now() < submission_feature_security.record_end_date)
      INNER JOIN
        feature_type
      ON
        feature_type.feature_type_id = submission_feature.feature_type_id
      WHERE
        submission_feature.parent_submission_feature_id IS NULL
      AND
        FilteredRows.security_review_timestamp IS NOT NULL
      AND
        FilteredRows.publish_timestamp IS NOT NULL
      GROUP BY
        FilteredRows.submission_id,
        FilteredRows.uuid,
        FilteredRows.system_user_id,
        FilteredRows.contributor_id,
        FilteredRows.security_review_timestamp,
        FilteredRows.publish_timestamp,
        FilteredRows.submitted_timestamp,
        FilteredRows.name,
        FilteredRows.description,
        FilteredRows.record_end_date,
        FilteredRows.create_date,
        FilteredRows.create_user,
        FilteredRows.update_date,
        FilteredRows.update_user,
        FilteredRows.revision_count,
        feature_type.feature_type_id,
        feature_type.name,
        feature_type.display_name
      ORDER BY
        FilteredRows.publish_timestamp ASC;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionRecordPublishedForPublic);

    return response.rows;
  }

  /**
   * Get all messages for a submission.
   *
   * @param {number} submissionId
   * @returns {Promise<SubmissionMessageRecord[]>}
   * @memberof SubmissionRepository
   */
  async getMessages(submissionId: number): Promise<SubmissionMessageRecord[]> {
    const sqlStatement = SQL`
      SELECT
        *
      FROM
        submission_message
      WHERE
        submission_id = ${submissionId};
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionMessageRecord);

    return response.rows;
  }

  /**
   * Creates submission message records.
   *
   * @param {(Pick<
   *       SubmissionMessageRecord,
   *       'submission_id' | 'submission_message_type_id' | 'label' | 'message' | 'data'
   *     >[])} messages
   * @returns {Promise<void>}
   * @memberof SubmissionRepository
   */
  async createMessages(
    messages: Pick<
      SubmissionMessageRecord,
      'submission_id' | 'submission_message_type_id' | 'label' | 'message' | 'data'
    >[]
  ): Promise<void> {
    const knex = getKnex();
    const queryBuilder = knex.queryBuilder().insert(messages);

    const response = await this.connection.knex(queryBuilder);

    if (response.rowCount !== messages.length) {
      throw new ApiExecuteSQLError('Failed to create submission messages', [
        'SubmissionRepository->createMessages',
        `rowCount was ${response.rowCount}, expected rowCount === ${messages.length}`
      ]);
    }
  }

  /**
   * Unpublish all submissions with the same uuid as the submission with the provided id.
   *
   * @param {number} submissionId
   * @returns {Promise<void>}
   * @memberof SubmissionRepository
   */
  async unpublishAllSubmissionsBySubmissionId(submissionId: number): Promise<void> {
    const sqlStatement = SQL`
      UPDATE 
        submission
      SET
        publish_timestamp = null
      WHERE
        uuid = (SELECT uuid FROM submission WHERE submission_id = ${submissionId});
    `;

    await this.connection.sql(sqlStatement);

    return;
  }

  /**
   * Get the root submission feature record for a submission.
   *
   * Note: A 'root' submission feature is indicated by parent_submission_feature_id being null.
   * Note: If more than one 'root' submission feature is found, returns the first one. Only one record is expected.
   *
   * @param {number} submissionId
   * @returns {(Promise<SubmissionFeatureRecord>)}
   * @memberof SubmissionRepository
   */
  async getSubmissionRootFeature(submissionId: number): Promise<SubmissionFeatureRecord> {
    const sqlStatement = SQL`
      SELECT
        *
      FROM
        submission_feature
      WHERE
        submission_id = ${submissionId}
      and
        parent_submission_feature_id is null
    `;
    sqlStatement.append(` AND ${isSubmissionFeatureCurrent('submission_feature')};`);

    const response = await this.connection.sql(sqlStatement, SubmissionFeatureRecord);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to get root submission feature record', [
        'SubmissionRepository->getSubmissionRootFeature',
        `rowCount was ${response.rowCount}, expected rowCount === 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Build the base query for submission features.
   *
   * @param {number} submissionId Submission whose current features are returned.
   * @param {Knex} knex Knex instance used to construct the query.
   * @param {number | null} systemUserId Caller identity, or null for anonymous (unsecured features only).
   * @returns {Knex.QueryBuilder} Query for distinct current submission features the caller can access.
   * @memberof SubmissionRepository
   */
  private _getSubmissionFeaturesBaseQuery(submissionId: number, knex: Knex, systemUserId: number | null) {
    const baseQuery = knex('submission_feature')
      .select(
        'submission_feature.submission_id',
        'submission_feature.submission_feature_id',
        'submission_feature.feature_type_id',
        knex.raw('feature_type.name AS feature_type_name'),
        knex.raw(`${isEffectivelySecured('submission_feature.submission_feature_id')} AS secured`)
      )
      .leftJoin('feature_type', 'feature_type.feature_type_id', 'submission_feature.feature_type_id');

    baseQuery
      .whereRaw(isSubmissionFeatureCurrent('submission_feature'))
      .where('submission_feature.submission_id', submissionId);

    const securityFilter = buildSecurityFilter(knex, systemUserId, 'submission_feature.submission_feature_id');
    if (securityFilter) {
      baseQuery.whereRaw(securityFilter);
    }
    if (systemUserId) {
      baseQuery.withMaterialized('caller_grants', buildCallerGrantsQuery(knex, systemUserId));
    }

    return knex.with('base_features', baseQuery).distinct('*').from('base_features');
  }

  /**
   * Get all submission features by submission id, paginated.
   *
   * @param {number} submissionId ID of the submission whose features should be returned.
   * @param {number | null} systemUserId Caller identity, or null for anonymous (unsecured features only).
   * @param {ApiPaginationOptions} [pagination] Optional pagination and sorting options.
   * @returns {Promise<SubmissionFeatureForReview[]>} Current submission features visible to the requesting user.
   * @memberof SubmissionRepository
   */
  async getSubmissionFeatures(
    submissionId: number,
    systemUserId: number | null,
    pagination?: ApiPaginationOptions
  ): Promise<SubmissionFeatureForReview[]> {
    const knex = getKnex();

    const baseQuery = this._getSubmissionFeaturesBaseQuery(submissionId, knex, systemUserId);

    this.applyPagination(baseQuery, pagination);

    const response = await this.connection.knex(baseQuery, SubmissionFeatureForReview);

    return response.rows;
  }

  /**
   * Get the total number of submission features for a given submission.
   *
   * @param {number} submissionId ID of the submission whose features should be counted.
   * @param {number | null} systemUserId Caller identity, or null for anonymous (unsecured features only).
   * @returns {Promise<number>} Number of current submission features visible to the requesting user.
   * @memberof SubmissionRepository
   */
  async getSubmissionFeaturesCount(submissionId: number, systemUserId: number | null): Promise<number> {
    const knex = getKnex();

    // Wrap the base query as a subquery
    const baseQuery = this._getSubmissionFeaturesBaseQuery(submissionId, knex, systemUserId);
    const countQuery = knex.from(baseQuery.as('sf_base')).select(knex.raw('count(*)::integer as count'));

    const response = await this.connection.knex(countQuery, z.object({ count: z.number() }));

    if (!response.rowCount) {
      throw new ApiExecuteSQLError('Failed to get submission feature count', [
        'SubmissionRepository->getSubmissionFeaturesCount',
        'rowCount was null or undefined, expected rowCount != 0'
      ]);
    }

    return response.rows[0].count;
  }
}
