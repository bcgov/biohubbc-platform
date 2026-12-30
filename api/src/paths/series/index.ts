import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { getDBConnection } from '../../database/db';
import { defaultErrorResponses } from '../../openapi/schemas/http-responses';
import { CreateContributorSeriesRequestSchema, SeriesDetailResponseSchema } from '../../openapi/schemas/series';
import { resolveContributorClientId } from '../../request-handlers/contributor-client';
import { authorizeRequestHandler } from '../../request-handlers/security/authorization';
import { SeriesService } from '../../services/series-service';
import { getLogger } from '../../utils/logger';

const defaultLog = getLogger('paths/series');

export const POST: Operation = [
  authorizeRequestHandler((req) => ({
    or: [{ discriminator: 'Contributor', clientId: resolveContributorClientId(req, req.body.clientId) }]
  })),
  createSeries()
];

POST.apiDoc = {
  description:
    "Create a series for a contributor the caller is an active member of. The caller and the named submitters become the members of the series' team.",
  tags: ['series'],
  security: [{ Bearer: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: CreateContributorSeriesRequestSchema } }
  },
  responses: {
    201: {
      description: 'The created series.',
      content: { 'application/json': { schema: SeriesDetailResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Create a series for the contributor the request was authorized for and answer with the created series.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function createSeries(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const series = await seriesService.createSeries(
        {
          contributor_id: req.contributor_id!,
          parent_series_id: req.body.parentSeriesId,
          name: req.body.name,
          description: req.body.description ?? null
        },
        req.body.submitters ?? []
      );

      await connection.commit();

      return res.status(201).json({ series });
    } catch (error) {
      defaultLog.error({ label: 'createSeries', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
