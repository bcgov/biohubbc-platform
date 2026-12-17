import { SQL } from 'sql-template-strings';
import { z } from 'zod';
import {
  SUBMISSION_UPLOAD_INGESTION_LOCK_PREFIX,
  SUBMISSION_UPLOAD_INGESTION_LOCK_SEED
} from '../../constants/database-lock-keys';
import { SUBMISSION_UPLOAD_LOCK_TIMEOUT } from '../../constants/submission-upload';
import { getKnex } from '../../database/db';
import { ApiExecuteSQLError, ApiNotFoundError } from '../../errors/api-error';
import { CountResult } from '../../models/count';
import {
  AdminSubmissionUpload,
  AdminSubmissionUploadListFilters,
  AdminSubmissionUploadListItem,
  CreateSubmissionUploadWithTeam,
  SubmissionUpload,
  SubmissionUploadDecision,
  SubmissionUploadFilters,
  SubmissionUploadJobStatus,
  SubmissionUploadScope,
  TicketSubmissionUpload,
  UpdateSubmissionUpload
} from '../../models/submission-upload';
import {
  SubmissionUploadDecisionHistoryRow,
  SubmissionUploadDecisionRow
} from '../../models/submission-upload-decision';
import { TicketSubmissionUploadScope } from '../../models/tag-rule';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { BaseRepository } from '../base-repository';

export class SubmissionUploadRepository extends BaseRepository {
  /**
   * List active uploads for one submission without multiplying rows by attached artifacts.
   *
   * @param {number} submissionId Submission whose uploads are listed.
   * @param {ApiPaginationOptions} pagination Page size, offset and validated sort.
   * @returns {Promise<AdminSubmissionUpload[]>} One page of upload records, with stable ordering.
   */
  async listAdminSubmissionUploads(
    submissionId: number,
    pagination: ApiPaginationOptions
  ): Promise<AdminSubmissionUpload[]> {
    const knex = getKnex();
    const query = knex('submission_upload as su')
      .select(
        'su.submission_upload_id',
        'su.upload_id',
        'su.status',
        'su.decision',
        'su.ticket_id',
        'su.comment',
        'su.create_date',
        'su.create_user',
        'u.user_identifier as submitted_by_identifier'
      )
      .leftJoin('system_user as u', 'u.system_user_id', 'su.create_user')
      .where('su.submission_id', submissionId)
      .whereNull('su.record_end_date')
      .orderBy(`su.${pagination.sort ?? 'create_date'}`, pagination.order ?? 'desc')
      .orderBy('su.submission_upload_id', 'desc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);

    const response = await this.connection.knex(query, AdminSubmissionUpload);
    return response.rows;
  }

  /**
   * Get one page of the active uploads of every active submission, with the submission each belongs to.
   *
   * @param {AdminSubmissionUploadListFilters} filters Optional keyword matched against the submission name.
   * @param {ApiPaginationOptions} pagination Page, page size and a sort column restricted by the endpoint.
   * @returns {Promise<AdminSubmissionUploadListItem[]>} One page of upload records, with stable ordering.
   * @memberof SubmissionUploadRepository
   */
  async getAdminSubmissionUploadList(
    filters: AdminSubmissionUploadListFilters,
    pagination: ApiPaginationOptions
  ): Promise<AdminSubmissionUploadListItem[]> {
    const knex = getKnex();

    // Every sortable field is a selected output column, which Postgres prefers over same-named input columns.
    const query = knex('submission_upload as su')
      .select(
        'su.submission_upload_id',
        'su.submission_id',
        's.name as submission_name',
        'su.upload_id',
        'su.status',
        'su.decision',
        'su.ticket_id',
        'su.comment',
        'su.create_date',
        'su.create_user',
        'u.user_identifier as submitted_by_identifier'
      )
      .join('submission as s', 's.submission_id', 'su.submission_id')
      .leftJoin('system_user as u', 'u.system_user_id', 'su.create_user')
      .whereNull('su.record_end_date')
      .whereNull('s.record_end_date');

    if (filters.keyword) {
      query.whereILike('s.name', `%${filters.keyword}%`);
    }

    query
      .orderBy(pagination.sort ?? 'create_date', pagination.order ?? 'desc')
      .orderBy('su.submission_upload_id', 'desc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);

    const response = await this.connection.knex(query, AdminSubmissionUploadListItem);

    return response.rows;
  }

  /**
   * Count the active uploads of every active submission matching the filters.
   *
   * @param {AdminSubmissionUploadListFilters} filters Optional keyword matched against the submission name.
   * @returns {Promise<number>} Number of matching uploads.
   * @memberof SubmissionUploadRepository
   */
  async getAdminSubmissionUploadCount(filters: AdminSubmissionUploadListFilters): Promise<number> {
    const knex = getKnex();

    const query = knex('submission_upload as su')
      .select(knex.raw('count(*)::integer as count'))
      .join('submission as s', 's.submission_id', 'su.submission_id')
      .whereNull('su.record_end_date')
      .whereNull('s.record_end_date');

    if (filters.keyword) {
      query.whereILike('s.name', `%${filters.keyword}%`);
    }

    const response = await this.connection.knex(query, CountResult);

    return response.rows[0].count;
  }

  /**
   * Get one active upload of a submission, in the shape administrators list uploads with.
   *
   * @param {SubmissionUploadScope} scope Submission and upload ownership boundary.
   * @returns {Promise<AdminSubmissionUpload>} The upload record.
   * @throws {ApiNotFoundError} When the upload is not an active upload of the submission.
   * @memberof SubmissionUploadRepository
   */
  async getAdminSubmissionUpload(scope: SubmissionUploadScope): Promise<AdminSubmissionUpload> {
    const knex = getKnex();
    const query = knex('submission_upload as su')
      .select(
        'su.submission_upload_id',
        'su.upload_id',
        'su.status',
        'su.decision',
        'su.ticket_id',
        'su.comment',
        'su.create_date',
        'su.create_user',
        'u.user_identifier as submitted_by_identifier'
      )
      .leftJoin('system_user as u', 'u.system_user_id', 'su.create_user')
      .where('su.submission_id', scope.submissionId)
      .where('su.submission_upload_id', scope.submissionUploadId)
      .whereNull('su.record_end_date');

    const response = await this.connection.knex(query, AdminSubmissionUpload);

    if (!response.rowCount) {
      throw new ApiNotFoundError('Submission upload not found', [
        'SubmissionUploadRepository->getAdminSubmissionUpload',
        scope
      ]);
    }

    return response.rows[0];
  }

  /**
   * Count active uploads belonging to one submission.
   *
   * @param {number} submissionId Submission whose uploads are counted.
   * @returns {Promise<number>} Number of active uploads.
   */
  async countAdminSubmissionUploads(submissionId: number): Promise<number> {
    const knex = getKnex();
    const query = knex('submission_upload')
      .select(knex.raw('count(*)::integer as count'))
      .where('submission_id', submissionId)
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, CountResult);
    return response.rows[0].count;
  }

  /**
   * Get a single active submission_upload record by ID.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record.
   * @returns {Promise<SubmissionUpload>} - The requested submission_upload record.
   * @throws {ApiNotFoundError} - If the record is not found.
   * @throws {ApiExecuteSQLError} - If an unexpected row count is returned.
   * @memberof SubmissionUploadRepository
   */
  async getSubmissionUpload(submissionUploadId: string): Promise<SubmissionUpload> {
    const sqlStatement = SQL`
      SELECT
        submission_upload_id,
        submission_id,
        upload_id,
        team_id,
        status,
        decision,
        ticket_id,
        blueprint_id,
        comment
      FROM
        submission_upload
      WHERE
        submission_upload_id = ${submissionUploadId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionUpload);
    const methodLabel = 'SubmissionUploadRepository->getSubmissionUpload';

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Submission upload not found', [methodLabel, { submissionUploadId }]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        methodLabel,
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get and lock a single active submission_upload record by ID.
   *
   * Uses `FOR NO KEY UPDATE` to serialize concurrent workers attempting to start
   * process-stage work for the same submission_upload_id. Feature pipeline jobs hold this lock for
   * their whole stage transaction, so it must not be `FOR UPDATE`: that mode conflicts with the
   * `FOR KEY SHARE` lock taken by foreign key checks, and would block inserts of rows that reference
   * the upload (such as reviews) until the stage commits.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record.
   * @returns {Promise<SubmissionUpload>} - The locked submission_upload record.
   * @throws {ApiNotFoundError} - If the record is not found.
   * @throws {ApiExecuteSQLError} - If an unexpected row count is returned.
   * @memberof SubmissionUploadRepository
   */
  async getSubmissionUploadWithLock(submissionUploadId: string): Promise<SubmissionUpload> {
    const sqlStatement = SQL`
      SELECT
        submission_upload_id,
        submission_id,
        upload_id,
        team_id,
        status,
        decision,
        ticket_id,
        blueprint_id,
        successor_submission_upload_id,
        comment
      FROM
        submission_upload
      WHERE
        submission_upload_id = ${submissionUploadId}
        AND record_end_date IS NULL
      FOR NO KEY UPDATE;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionUpload);
    const methodLabel = 'SubmissionUploadRepository->getSubmissionUploadWithLock';

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Submission upload not found', [methodLabel, { submissionUploadId }]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        methodLabel,
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Try to take the per-upload ingestion advisory lock for the current transaction.
   *
   * The lock is released when the transaction commits or rolls back. It does not block:
   * callers decide how to handle an upload whose ingestion is already running elsewhere.
   *
   * @param {string} submissionUploadId Submission upload identifier.
   * @returns {Promise<boolean>} True when the lock was acquired.
   * @memberof SubmissionUploadRepository
   */
  async tryLockSubmissionUploadIngestion(submissionUploadId: string): Promise<boolean> {
    const sqlStatement = SQL`
      SELECT pg_try_advisory_xact_lock(
        hashtextextended(${SUBMISSION_UPLOAD_INGESTION_LOCK_PREFIX} || ':' || ${submissionUploadId}::text, ${SUBMISSION_UPLOAD_INGESTION_LOCK_SEED})
      ) AS locked;
    `;

    const response = await this.connection.sql(sqlStatement, z.object({ locked: z.boolean() }));

    return response.rows[0].locked;
  }

  /**
   * Get a single active submission_upload record by submission UUID and submission_upload_id.
   * Use to validate that an upload belongs to the given submission (e.g. path parameter validation).
   *
   * @param {string} submissionUuid - The submission UUID (submission.uuid).
   * @param {string} submissionUploadId - The submission_upload_id.
   * @returns {Promise<SubmissionUpload>} - The requested submission_upload record.
   * @throws {ApiNotFoundError} - If the record is not found or does not belong to the submission.
   * @throws {ApiExecuteSQLError} - If an unexpected row count is returned.
   * @memberof SubmissionUploadRepository
   */
  async getSubmissionUploadBySubmissionUuid(
    submissionUuid: string,
    submissionUploadId: string
  ): Promise<SubmissionUpload> {
    const sqlStatement = SQL`
      SELECT
        su.submission_upload_id,
        su.submission_id,
        su.upload_id,
        su.team_id,
        su.status,
        su.decision,
        su.ticket_id,
        su.blueprint_id,
        su.comment,
        su.create_date,
        su.record_end_date
      FROM
        submission_upload su
      INNER JOIN submission s ON s.submission_id = su.submission_id
      WHERE
        s.uuid = ${submissionUuid}
        AND su.submission_upload_id = ${submissionUploadId}
        AND su.record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionUpload);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Submission upload not found', [
        'SubmissionUploadRepository->getSubmissionUploadBySubmissionUuid',
        { submissionUuid, submissionUploadId }
      ]);
    }
    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'SubmissionUploadRepository->getSubmissionUploadBySubmissionUuid',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Get a single active submission_upload record by submission ID and submission_upload_id.
   * Use to validate that an upload belongs to the given submission.
   *
   * @param {number} submissionId - The submission ID.
   * @param {string} submissionUploadId - The submission_upload_id.
   * @returns {Promise<SubmissionUpload>} - The requested submission_upload record.
   * @throws {ApiNotFoundError} - If the record is not found or does not belong to the submission.
   * @throws {ApiExecuteSQLError} - If an unexpected row count is returned.
   * @memberof SubmissionUploadRepository
   */
  async getSubmissionUploadBySubmissionId(submissionId: number, submissionUploadId: string): Promise<SubmissionUpload> {
    const sqlStatement = SQL`
      SELECT
        su.submission_upload_id,
        su.submission_id,
        su.upload_id,
        su.team_id,
        su.status,
        su.decision,
        su.ticket_id,
        su.blueprint_id,
        su.comment,
        su.record_end_date
      FROM
        submission_upload su
      WHERE
        su.submission_id = ${submissionId}
        AND su.submission_upload_id = ${submissionUploadId}
        AND su.record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionUpload);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Submission upload not found', [
        'SubmissionUploadRepository->getSubmissionUploadBySubmissionId',
        { submissionId, submissionUploadId }
      ]);
    }
    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'SubmissionUploadRepository->getSubmissionUploadBySubmissionId',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Retrieves submission_upload records with optional filters and pagination.
   *
   * @param {number} submissionId - The ID of the submission.
   * @param {SubmissionUploadFilters} filters - Filters to apply to the query (e.g., type).
   * @param {ApiPaginationOptions} [pagination] - Pagination options to limit and offset results.
   * @returns {Promise<SubmissionUpload[]>} - A list of submission_upload records matching the filters.
   * @memberof SubmissionUploadRepository
   */
  async getSubmissionUploadsBySubmissionId(
    submissionId: number,
    filters?: SubmissionUploadFilters,
    pagination?: ApiPaginationOptions
  ): Promise<SubmissionUpload[]> {
    const knex = getKnex();

    let query = knex
      .select(
        'submission_upload.submission_upload_id',
        'submission_upload.submission_id',
        'submission_upload.upload_id',
        'submission_upload.team_id',
        'submission_upload.status',
        'submission_upload.decision',
        'submission_upload.ticket_id',
        'submission_upload.blueprint_id',
        'submission_upload.comment'
      )
      .from('submission_upload')
      .join('upload_artifact as ua', 'ua.upload_id', 'submission_upload.upload_id')
      .where('submission_upload.submission_id', submissionId)
      .whereNull('submission_upload.record_end_date')
      .whereNull('ua.record_end_date');

    if (filters?.role) {
      query = query.andWhere('role', filters.role);
    }

    // Apply pagination and sorting
    query = this.applyPagination(query, pagination);

    const response = await this.connection.knex(query, SubmissionUpload);

    return response.rows;
  }

  /**
   * Get the submission and upload ids of a ticket's active submission uploads.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<TicketSubmissionUploadScope[]>} Active upload scopes of the ticket.
   * @memberof SubmissionUploadRepository
   */
  async getActiveSubmissionUploadScopesByTicketId(ticketId: string): Promise<TicketSubmissionUploadScope[]> {
    const knex = getKnex();
    const query = knex('submission_upload')
      .select('submission_id', 'submission_upload_id')
      .where('ticket_id', ticketId)
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, TicketSubmissionUploadScope);

    return response.rows;
  }

  /**
   * Find ticket-scoped submission upload timeline records.
   *
   * @param {string} ticketId - Ticket UUID.
   * @returns {Promise<TicketSubmissionUpload[]>} Submission upload timeline records associated with the ticket.
   * @memberof SubmissionUploadRepository
   */
  async findSubmissionUploadsByTicketId(ticketId: string): Promise<TicketSubmissionUpload[]> {
    const sqlStatement = SQL`
      SELECT
        su.submission_upload_id,
        su.submission_id,
        su.upload_id,
        su.create_date,
        s.name AS submission_name,
        s.description AS submission_description,
        su.comment AS submission_comment,
        submitter.user_identifier AS submitted_by_identifier,
        su.status AS upload_status,
        su.decision,
        sv.validation,
        json_build_object(
          'validation',
          COALESCE(reviews.validation, '[]'::json),
          'security',
          COALESCE(reviews.security, '[]'::json)
        ) AS reviews
      FROM
        submission_upload su
      INNER JOIN
        submission s
      ON
        s.submission_id = su.submission_id
      LEFT JOIN
        "system_user" submitter
      ON
        submitter.system_user_id = s.system_user_id
      LEFT JOIN LATERAL (
        SELECT
          json_build_object(
            'submission_validation_id', sv.submission_validation_id,
            'job_id', sv.job_id,
            'status', sv.status,
            'metadata', sv.metadata,
            'started_at', sv.started_at,
            'ended_at', sv.ended_at,
            'create_date', sv.create_date
          ) AS validation
        FROM
          submission_validation sv
        WHERE
          sv.submission_upload_id = su.submission_upload_id
        ORDER BY
          sv.create_date DESC
        LIMIT 1
      ) sv ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          json_agg(
            json_build_object(
              'submission_upload_review_id', sur.submission_upload_review_id,
              'submission_upload_id', sur.submission_upload_id,
              'name', sur.name,
              'description', sur.description,
              'scope', sur.scope,
              'status', sur.status,
              'requested_by', sur.requested_by
            )
            ORDER BY sur.create_date DESC, sur.submission_upload_review_id DESC
          ) FILTER (WHERE sur.scope = 'validation') AS validation,
          json_agg(
            json_build_object(
              'submission_upload_review_id', sur.submission_upload_review_id,
              'submission_upload_id', sur.submission_upload_id,
              'name', sur.name,
              'description', sur.description,
              'scope', sur.scope,
              'status', sur.status,
              'requested_by', sur.requested_by
            )
            ORDER BY sur.create_date DESC, sur.submission_upload_review_id DESC
          ) FILTER (WHERE sur.scope = 'security') AS security
        FROM
          submission_upload_review sur
        WHERE
          sur.submission_upload_id = su.submission_upload_id
          AND sur.record_end_date IS NULL
      ) reviews ON TRUE
      WHERE
        su.ticket_id = ${ticketId}
        AND su.record_end_date IS NULL
        AND s.record_end_date IS NULL
      ORDER BY
        su.create_date ASC;
    `;

    const response = await this.connection.sql(sqlStatement, TicketSubmissionUpload);
    return response.rows;
  }

  /**
   * Insert a new submission_upload record and link the prior upload as its predecessor.
   *
   * The caller must serialize submission upload creation before invoking this method. Failed and
   * deleted uploads remain eligible predecessors because upload lineage is append-only.
   *
   * @param {CreateSubmissionUploadWithTeam} submissionUpload - The data to create a new submission_upload.
   * @returns {Promise<{ submission_upload_id: string }>} - The ID of the newly created submission_upload.
   * @throws {ApiExecuteSQLError} - If the insert fails.
   * @memberof SubmissionUploadRepository
   */
  async insertSubmissionUpload(
    submissionUpload: CreateSubmissionUploadWithTeam
  ): Promise<{ submission_upload_id: string }> {
    const sqlStatement = SQL`
      WITH predecessor AS (
        SELECT submission_upload_id
        FROM submission_upload
        WHERE submission_id = ${submissionUpload.submission_id}
        ORDER BY create_date DESC, submission_upload_id DESC
        LIMIT 1
        FOR NO KEY UPDATE
      ),
      inserted AS (
        INSERT INTO submission_upload (
          submission_id,
          upload_id,
          team_id,
          ticket_id,
          status,
          blueprint_id,
          comment
        ) VALUES (
          ${submissionUpload.submission_id},
          ${submissionUpload.upload_id},
          ${submissionUpload.team_id},
          ${submissionUpload.ticket_id},
          ${submissionUpload.status},
          ${submissionUpload.blueprint_id},
          ${submissionUpload.comment ?? null}
        )
        RETURNING submission_upload_id
      ),
      linked AS (
        UPDATE submission_upload prior
        SET successor_submission_upload_id = inserted.submission_upload_id
        FROM predecessor, inserted
        WHERE prior.submission_upload_id = predecessor.submission_upload_id
          AND prior.successor_submission_upload_id IS NULL
        RETURNING prior.submission_upload_id
      )
      SELECT inserted.submission_upload_id
      FROM inserted
      WHERE NOT EXISTS (SELECT 1 FROM predecessor)
        OR EXISTS (SELECT 1 FROM linked);
    `;

    const response = await this.connection.sql(sqlStatement, z.object({ submission_upload_id: z.string() }));

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to insert submission_upload record', [
        'SubmissionUploadRepository->insertSubmissionUpload',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Update an existing submission_upload record.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record to update.
   * @param {UpdateSubmissionUpload} submissionUpload - The updated data for the record.
   * @returns {Promise<{ submission_upload_id: string }>} - The ID of the updated submission_upload.
   * @throws {ApiExecuteSQLError} - If the update fails.
   * @memberof SubmissionUploadRepository
   */
  async updateSubmissionUpload(
    submissionUploadId: string,
    submissionUpload: UpdateSubmissionUpload
  ): Promise<{ submission_upload_id: string }> {
    const sqlStatement = SQL`
      UPDATE submission_upload
      SET
        submission_id = COALESCE(${submissionUpload.submission_id}, submission_id),
        upload_id = COALESCE(${submissionUpload.upload_id}, upload_id),
        ticket_id = COALESCE(${submissionUpload.ticket_id}, ticket_id)
      WHERE
        submission_upload_id = ${submissionUploadId}
      RETURNING submission_upload_id;
    `;

    const response = await this.connection.sql(sqlStatement);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update submission_upload record', [
        'SubmissionUploadRepository->updateSubmissionUpload',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Set the blueprint an active submission_upload record is indexed with.
   *
   * Only `SubmissionUploadService.reindexSubmissionUpload` should call this: it holds the row lock, validates the
   * blueprint and queues the re-index that rebuilds the upload's property rows against it.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record to update.
   * @param {number} blueprintId - The blueprint to index the upload with.
   * @returns {Promise<void>} Resolves after the active record is updated.
   * @throws {ApiExecuteSQLError} - If no active record was updated.
   * @memberof SubmissionUploadRepository
   */
  async updateSubmissionUploadBlueprint(submissionUploadId: string, blueprintId: number): Promise<void> {
    const sqlStatement = SQL`
      UPDATE submission_upload
      SET
        blueprint_id = ${blueprintId}
      WHERE
        submission_upload_id = ${submissionUploadId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sqlStatement);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update submission_upload blueprint', [
        'SubmissionUploadRepository->updateSubmissionUploadBlueprint',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }
  }

  /**
   * Set the processing status of an active submission_upload record.
   *
   * Only `SubmissionUploadService.transitionSubmissionUploadStatus` should call this: it holds the
   * row lock, validates the transition and records the history row around this write.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record to update.
   * @param {SubmissionUploadJobStatus} status - The processing status to persist.
   * @returns {Promise<{ submission_upload_id: string }>} - The ID of the updated submission_upload.
   * @throws {ApiExecuteSQLError} - If no active record was updated.
   * @memberof SubmissionUploadRepository
   */
  async updateSubmissionUploadStatus(
    submissionUploadId: string,
    status: SubmissionUploadJobStatus
  ): Promise<{ submission_upload_id: string }> {
    const sqlStatement = SQL`
      UPDATE submission_upload
      SET
        status = ${status}
      WHERE
        submission_upload_id = ${submissionUploadId}
        AND record_end_date IS NULL
      RETURNING submission_upload_id;
    `;

    const response = await this.connection.sql(sqlStatement);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update submission_upload status', [
        'SubmissionUploadRepository->updateSubmissionUploadStatus',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Record the human review decision on an active submission_upload record.
   *
   * Only `SubmissionUploadService.updateSubmissionUploadDecision` should call this: it holds the row
   * lock and applies the lifecycle effects of the decision around this write.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record to update.
   * @param {SubmissionUploadDecision} decision - The decision to persist.
   * @returns {Promise<SubmissionUploadDecisionRow>} - The updated id, decision and audit revision.
   * @throws {ApiExecuteSQLError} - If no active record was updated.
   * @memberof SubmissionUploadRepository
   */
  async updateSubmissionUploadDecision(
    submissionUploadId: string,
    decision: SubmissionUploadDecision
  ): Promise<SubmissionUploadDecisionRow> {
    const sqlStatement = SQL`
      UPDATE submission_upload
      SET
        decision = ${decision}
      WHERE
        submission_upload_id = ${submissionUploadId}
        AND record_end_date IS NULL
      RETURNING
        submission_upload_id,
        decision,
        revision_count;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionUploadDecisionRow);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to update submission_upload decision', [
        'SubmissionUploadRepository->updateSubmissionUploadDecision',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Find every upload of a submission with its decision, newest first, including soft-deleted uploads.
   *
   * @param {string} submissionUuid - The submission UUID to look up.
   * @returns {Promise<SubmissionUploadDecisionHistoryRow[]>} - One row per upload of the submission.
   * @memberof SubmissionUploadRepository
   */
  async findSubmissionUploadDecisionHistoryBySubmissionUuid(
    submissionUuid: string
  ): Promise<SubmissionUploadDecisionHistoryRow[]> {
    const sqlStatement = SQL`
      SELECT
        su.submission_id,
        su.submission_upload_id,
        su.decision,
        su.record_end_date,
        su.create_date
      FROM
        submission_upload su
      INNER JOIN submission s ON s.submission_id = su.submission_id
      WHERE
        s.uuid = ${submissionUuid}
      ORDER BY
        su.create_date DESC,
        su.submission_upload_id DESC;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionUploadDecisionHistoryRow);

    return response.rows;
  }

  /**
   * Get an active submission_upload record by upload_id (reverse lookup).
   *
   * @param {string} uploadId - The upload_id to look up.
   * @returns {Promise<SubmissionUpload>} - The submission_upload record.
   * @throws {ApiNotFoundError} - If the record is not found.
   * @throws {ApiExecuteSQLError} - If an unexpected row count is returned.
   * @memberof SubmissionUploadRepository
   */
  async getSubmissionUploadByUploadId(uploadId: string): Promise<SubmissionUpload> {
    const sqlStatement = SQL`
      SELECT
        submission_upload_id,
        submission_id,
        upload_id,
        team_id,
        status,
        decision,
        ticket_id,
        blueprint_id,
        comment
      FROM
        submission_upload
      WHERE
        upload_id = ${uploadId}
        AND record_end_date IS NULL;
    `;

    const response = await this.connection.sql(sqlStatement, SubmissionUpload);

    if (response.rowCount === 0) {
      throw new ApiNotFoundError('Submission upload not found', [
        'SubmissionUploadRepository->getSubmissionUploadByUploadId',
        { uploadId }
      ]);
    }

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Unexpected row count', [
        'SubmissionUploadRepository->getSubmissionUploadByUploadId',
        `expected rowCount=1, actual rowCount=${response.rowCount}`
      ]);
    }

    return response.rows[0];
  }

  /**
   * Soft-delete a single active submission_upload record by setting record_end_date to now.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record to soft-delete.
   * @returns {Promise<void>} Resolves after the active upload row has been soft-deleted.
   * @throws {ApiExecuteSQLError} - If no active record is found.
   * @memberof SubmissionUploadRepository
   */
  async softDeleteSubmissionUpload(submissionUploadId: string): Promise<void> {
    const sqlStatement = SQL`
      UPDATE submission_upload
      SET record_end_date = NOW()
      WHERE submission_upload_id = ${submissionUploadId}
        AND record_end_date IS NULL
      RETURNING submission_upload_id;
    `;

    const response = await this.connection.sql(sqlStatement);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to soft-delete submission_upload record', [
        'SubmissionUploadRepository->softDeleteSubmissionUpload',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }
  }

  /**
   * Soft-delete all active submission_upload records for a given submission.
   *
   * @param {number} submissionId - The submission ID whose uploads should be soft-deleted.
   * @returns {Promise<number>} - The number of records soft-deleted.
   * @memberof SubmissionUploadRepository
   */
  async softDeleteSubmissionUploadsBySubmissionId(submissionId: number): Promise<number> {
    const sqlStatement = SQL`
      UPDATE submission_upload
      SET record_end_date = NOW()
      WHERE submission_id = ${submissionId}
        AND record_end_date IS NULL
      RETURNING submission_upload_id;
    `;

    const response = await this.connection.sql(sqlStatement);

    return response.rowCount ?? 0;
  }

  /**
   * Limit how long the rest of this transaction waits for any one lock, to `SUBMISSION_UPLOAD_LOCK_TIMEOUT`.
   *
   * Run by a request before it locks upload rows. Background jobs do not run it: they wait for the lock.
   *
   * @returns {Promise<void>}
   * @memberof SubmissionUploadRepository
   */
  async setSubmissionUploadLockTimeout(): Promise<void> {
    await this.setLocalLockTimeout(SUBMISSION_UPLOAD_LOCK_TIMEOUT);
  }

  /**
   * Lock all active upload rows for a submission in a deterministic order.
   *
   * This serializes bulk upload mutations with single-upload approval and deletion operations.
   *
   * @param {number} submissionId Submission identifier.
   * @returns {Promise<void>} Resolves after every active upload row for the submission is locked.
   * @memberof SubmissionUploadRepository
   */
  async lockSubmissionUploadsForSubmissionId(submissionId: number): Promise<void> {
    const sqlStatement = SQL`
      SELECT submission_upload_id
      FROM submission_upload
      WHERE submission_id = ${submissionId}
        AND record_end_date IS NULL
      ORDER BY submission_upload_id
      FOR NO KEY UPDATE;
    `;

    await this.connection.sql(sqlStatement);
  }

  /**
   * Soft-delete a single active submission_upload record by ID.
   *
   * @param {string} submissionUploadId - The ID of the submission_upload record to soft-delete.
   * @returns {Promise<void>} Resolves after the active upload row has been soft-deleted.
   * @throws {ApiExecuteSQLError} - If the soft-delete fails.
   * @memberof SubmissionUploadRepository
   */
  async deleteSubmissionUpload(submissionUploadId: string): Promise<void> {
    const sqlStatement = SQL`
      UPDATE submission_upload
      SET record_end_date = NOW()
      WHERE submission_upload_id = ${submissionUploadId}
        AND record_end_date IS NULL
      RETURNING submission_upload_id;
    `;

    const response = await this.connection.sql(sqlStatement);

    if (response.rowCount !== 1) {
      throw new ApiExecuteSQLError('Failed to soft-delete submission_upload record', [
        'SubmissionUploadRepository->deleteSubmissionUpload',
        `rowCount was ${response.rowCount}, expected 1`
      ]);
    }
  }
}
