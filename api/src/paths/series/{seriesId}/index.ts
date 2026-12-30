import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { getDBConnection } from '../../../database/db';
import { defaultErrorResponses } from '../../../openapi/schemas/http-responses';
import { AccessibleSeriesResponseSchema, SeriesIdPathParam } from '../../../openapi/schemas/series';
import { authorizeRequestHandler } from '../../../request-handlers/security/authorization';
import { SeriesService } from '../../../services/series-service';
import { getLogger } from '../../../utils/logger';

const defaultLog = getLogger('paths/series/{seriesId}');

export const GET: Operation = [
  authorizeRequestHandler((req) => ({
    and: [{ discriminator: 'Team', entity: 'series', seriesId: Number(req.params.seriesId) }]
  })),
  getAccessibleSeries()
];

GET.apiDoc = {
  description:
    "Get a series whose team the current user is on, with the subseries and the submissions whose own teams they are also on. Each entry of the series' path says whether the user is on that series' team.",
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [SeriesIdPathParam],
  responses: {
    200: {
      description: 'The series, with the subseries and submissions the user can open.',
      content: { 'application/json': { schema: AccessibleSeriesResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get a series with the subseries and submissions the current user can open.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getAccessibleSeries(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const result = await seriesService.getAccessibleSeries(Number(req.params.seriesId), connection.systemUserId());

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getAccessibleSeries', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
