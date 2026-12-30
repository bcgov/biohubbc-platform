import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { MAX_SERIES_SEARCH_RESULTS } from '../../../constants/series';
import { getDBConnection } from '../../../database/db';
import { defaultErrorResponses } from '../../../openapi/schemas/http-responses';
import { SeriesSearchRequestSchema, SeriesSearchResponseSchema } from '../../../openapi/schemas/series';
import { resolveContributorClientId } from '../../../request-handlers/contributor-client';
import { authorizeRequestHandler } from '../../../request-handlers/security/authorization';
import { SeriesService } from '../../../services/series-service';
import { getLogger } from '../../../utils/logger';

const defaultLog = getLogger('paths/series/search');

export const POST: Operation = [
  authorizeRequestHandler((req) => ({
    or: [{ discriminator: 'Contributor', clientId: resolveContributorClientId(req, req.body.clientId) }]
  })),
  getMatchedSeries()
];

POST.apiDoc = {
  description: `List up to ${MAX_SERIES_SEARCH_RESULTS} active series, of a contributor the caller is an active member of, whose path contains the keyword, in path order.`,
  tags: ['series'],
  security: [{ Bearer: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: SeriesSearchRequestSchema } }
  },
  responses: {
    200: {
      description: 'The matching series.',
      content: { 'application/json': { schema: SeriesSearchResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * List the series of the contributor the request was authorized for whose path contains the keyword.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getMatchedSeries(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const series = await seriesService.getMatchedSeries(req.contributor_id!, req.body.keyword);

      await connection.commit();

      return res.status(200).json({ series });
    } catch (error) {
      defaultLog.error({ label: 'getMatchedSeries', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
