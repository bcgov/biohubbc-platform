import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { getDBConnection } from '../../../../../database/db';
import { defaultErrorResponses } from '../../../../../openapi/schemas/http-responses';
import {
  AdminSeriesListParameters,
  AdminSeriesListResponseSchema,
  SeriesIdPathParam
} from '../../../../../openapi/schemas/series';
import { authorizeRequestHandler } from '../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../services/series-service';
import { getLogger } from '../../../../../utils/logger';
import { makePaginationOptionsFromRequest } from '../../../../../utils/pagination';

const defaultLog = getLogger('paths/administrative/series/{seriesId}/subseries');

export const GET: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  getSubseriesList()
];

GET.apiDoc = {
  description: 'Get one page of the active direct subseries of a series, in the shape of the root series list.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [SeriesIdPathParam, ...AdminSeriesListParameters],
  responses: {
    200: {
      description: 'A page of subseries.',
      content: { 'application/json': { schema: AdminSeriesListResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get one page of the active direct subseries of a series for system and data administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getSubseriesList(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    const keyword = typeof req.query.keyword === 'string' ? req.query.keyword : undefined;
    const pagination = makePaginationOptionsFromRequest(req);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const result = await seriesService.getSubseriesList(Number(req.params.seriesId), { keyword }, pagination);

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getSubseriesList', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
