import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { MAX_INTEGER_ID } from '../../../../../constants/database';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { getDBConnection } from '../../../../../database/db';
import { defaultErrorResponses } from '../../../../../openapi/schemas/http-responses';
import {
  SubmissionWithSeriesPathSchema,
  UpdateSubmissionSeriesRequestSchema
} from '../../../../../openapi/schemas/series';
import { authorizeRequestHandler } from '../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../services/series-service';
import { SubmissionService } from '../../../../../services/submission-service';
import { getLogger } from '../../../../../utils/logger';

const defaultLog = getLogger('paths/administrative/submission/{submissionId}/series');

export const PUT: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  updateSubmissionSeries()
];

PUT.apiDoc = {
  description:
    'File a submission in a series of its own contributor, or remove it from its series with a null seriesId. Repeating a request changes nothing. With a fromSeriesId, a submission that is now in another series is left where it is and the request answers 409.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      in: 'path',
      name: 'submissionId',
      required: true,
      schema: { type: 'integer', minimum: 1, maximum: MAX_INTEGER_ID }
    }
  ],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: UpdateSubmissionSeriesRequestSchema } }
  },
  responses: {
    204: { description: 'The submission is filed as requested.' },
    ...defaultErrorResponses
  }
};

/**
 * File a submission in a series, or in none, for system and data administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function updateSubmissionSeries(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const submissionService = new SubmissionService(connection);
      await submissionService.updateSubmissionSeries(
        Number(req.params.submissionId),
        req.body.seriesId,
        req.body.fromSeriesId
      );

      await connection.commit();

      return res.status(204).send();
    } catch (error) {
      defaultLog.error({ label: 'updateSubmissionSeries', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}

export const GET: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  getSubmissionSeries()
];

GET.apiDoc = {
  description:
    'Read the series an active submission is filed in, with the path from the root series down to it. The series id and path are null for a submission filed in no series.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      in: 'path',
      name: 'submissionId',
      required: true,
      schema: { type: 'integer', minimum: 1, maximum: MAX_INTEGER_ID }
    }
  ],
  responses: {
    200: {
      description: 'The submission with its series id and path.',
      content: { 'application/json': { schema: SubmissionWithSeriesPathSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Read a submission with the series it is filed in and that series' path, for system and data administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getSubmissionSeries(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const submission = await seriesService.getSubmissionWithSeriesPath(Number(req.params.submissionId));

      await connection.commit();

      return res.status(200).json(submission);
    } catch (error) {
      defaultLog.error({ label: 'getSubmissionSeries', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
