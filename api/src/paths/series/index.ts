import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { getDBConnection } from '../../database/db';
import { defaultErrorResponses } from '../../openapi/schemas/http-responses';
import { paginationRequestQueryParamSchema } from '../../openapi/schemas/pagination';
import {
  AccessibleSeriesListResponseSchema,
  CreateContributorSeriesRequestSchema,
  SeriesDetailResponseSchema
} from '../../openapi/schemas/series';
import { resolveContributorClientId } from '../../request-handlers/contributor-client';
import { authorizeRequestHandler } from '../../request-handlers/security/authorization';
import { SeriesService } from '../../services/series-service';
import { getLogger } from '../../utils/logger';
import { makePaginationOptionsFromRequest } from '../../utils/pagination';

const defaultLog = getLogger('paths/series');

export const GET: Operation = [
  authorizeRequestHandler(() => ({ and: [{ discriminator: 'SystemUser' }] })),
  getAccessibleSeriesList()
];

GET.apiDoc = {
  description: 'Get one page of the active series, at any level, whose team the current user is on.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [
    ...paginationRequestQueryParamSchema.filter((parameter) => parameter.name !== 'sort'),
    {
      in: 'query',
      name: 'sort',
      required: false,
      schema: { type: 'string', enum: ['path', 'contributor_name', 'create_date'], default: 'path' }
    },
    {
      in: 'query',
      name: 'keyword',
      required: false,
      schema: { type: 'string', maxLength: 200 },
      description: 'Text the series path (the names from the root down, joined by " / ") must contain, ignoring case.'
    }
  ],
  responses: {
    200: {
      description: 'A page of series.',
      content: { 'application/json': { schema: AccessibleSeriesListResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get one page of the active series whose team the current user is on.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getAccessibleSeriesList(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    const keyword = typeof req.query.keyword === 'string' ? req.query.keyword : undefined;
    const pagination = makePaginationOptionsFromRequest(req);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const result = await seriesService.getAccessibleSeriesList(connection.systemUserId(), { keyword }, pagination);

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getAccessibleSeriesList', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}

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
