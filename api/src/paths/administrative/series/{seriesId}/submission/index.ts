import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { getDBConnection } from '../../../../../database/db';
import { defaultErrorResponses } from '../../../../../openapi/schemas/http-responses';
import { paginationRequestQueryParamSchema } from '../../../../../openapi/schemas/pagination';
import { SeriesIdPathParam, SeriesSubmissionListResponseSchema } from '../../../../../openapi/schemas/series';
import { authorizeRequestHandler } from '../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../services/series-service';
import { getLogger } from '../../../../../utils/logger';
import { makePaginationOptionsFromRequest } from '../../../../../utils/pagination';

const defaultLog = getLogger('paths/administrative/series/{seriesId}/submission');

export const GET: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  getSeriesSubmissionList()
];

GET.apiDoc = {
  description:
    'Get one page of the active submissions filed directly in a series, each with the number of its active uploads. Submissions of its subseries are not included.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [
    SeriesIdPathParam,
    ...paginationRequestQueryParamSchema.filter((parameter) => parameter.name !== 'sort'),
    {
      in: 'query',
      name: 'sort',
      required: false,
      schema: {
        type: 'string',
        enum: ['submission_id', 'name', 'submitted_timestamp', 'upload_count'],
        default: 'submitted_timestamp'
      }
    }
  ],
  responses: {
    200: {
      description: 'A page of submissions.',
      content: { 'application/json': { schema: SeriesSubmissionListResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get one page of the active submissions filed directly in a series for system and data administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getSeriesSubmissionList(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    const pagination = makePaginationOptionsFromRequest(req);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const result = await seriesService.getSeriesSubmissionList(Number(req.params.seriesId), pagination);

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getSeriesSubmissionList', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
