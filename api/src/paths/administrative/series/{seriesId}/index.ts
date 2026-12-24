import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../constants/roles';
import { getDBConnection } from '../../../../database/db';
import { defaultErrorResponses } from '../../../../openapi/schemas/http-responses';
import { SeriesDetailResponseSchema, SeriesIdPathParam } from '../../../../openapi/schemas/series';
import { authorizeRequestHandler } from '../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../services/series-service';
import { getLogger } from '../../../../utils/logger';

const defaultLog = getLogger('paths/administrative/series/{seriesId}');

export const GET: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  getSeries()
];

GET.apiDoc = {
  description: 'Get one active series with its contributor, its depth and its path from the root series down.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [SeriesIdPathParam],
  responses: {
    200: {
      description: 'The series.',
      content: { 'application/json': { schema: SeriesDetailResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get one active series with its contributor, its depth and its path for system and data administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getSeries(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const series = await seriesService.getSeries(Number(req.params.seriesId));

      await connection.commit();

      return res.status(200).json({ series });
    } catch (error) {
      defaultLog.error({ label: 'getSeries', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
