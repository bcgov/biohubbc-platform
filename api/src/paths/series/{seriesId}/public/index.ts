import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { getAPIUserDBConnection } from '../../../../database/db';
import { defaultErrorResponses } from '../../../../openapi/schemas/http-responses';
import { PublicSeriesResponseSchema, SeriesIdPathParam } from '../../../../openapi/schemas/series';
import { SeriesService } from '../../../../services/series-service';
import { getLogger } from '../../../../utils/logger';

const defaultLog = getLogger('paths/series/{seriesId}/public');

export const GET: Operation = [getPublicSeries()];

GET.apiDoc = {
  description:
    'Get a public series: its name, description, path from the root series down, and its public direct subseries. A series is public once it, or a series under it, holds published data that is not secured. A series that does not exist, has ended or is not public gives the same 404.',
  tags: ['series'],
  parameters: [SeriesIdPathParam],
  responses: {
    200: {
      description: 'The public series and its public subseries.',
      content: { 'application/json': { schema: PublicSeriesResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get a public series and its public direct subseries, for anyone.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getPublicSeries(): RequestHandler {
  return async (req, res) => {
    const connection = getAPIUserDBConnection();

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const result = await seriesService.getPublicSeries(Number(req.params.seriesId));

      await connection.commit();

      // A stored copy would keep showing the series after its last open data is ended or secured.
      res.setHeader('Cache-Control', 'no-store');

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getPublicSeries', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
