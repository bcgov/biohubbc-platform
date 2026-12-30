import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../constants/roles';
import { getDBConnection } from '../../../database/db';
import { defaultErrorResponses } from '../../../openapi/schemas/http-responses';
import {
  AdminSeriesListParameters,
  AdminSeriesListResponseSchema,
  CreateAdminSeriesRequestSchema,
  SeriesDetailResponseSchema
} from '../../../openapi/schemas/series';
import { authorizeRequestHandler } from '../../../request-handlers/security/authorization';
import { SeriesService } from '../../../services/series-service';
import { getLogger } from '../../../utils/logger';
import { makePaginationOptionsFromRequest } from '../../../utils/pagination';

const defaultLog = getLogger('paths/administrative/series');

export const GET: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  getSeriesList()
];

GET.apiDoc = {
  description:
    'Get one page of the active root series of every contributor, each with the numbers of its subseries and submissions.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: AdminSeriesListParameters,
  responses: {
    200: {
      description: 'A page of root series.',
      content: { 'application/json': { schema: AdminSeriesListResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get one page of the active root series of every contributor for system and data administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getSeriesList(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    const keyword = typeof req.query.keyword === 'string' ? req.query.keyword : undefined;
    const pagination = makePaginationOptionsFromRequest(req);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const result = await seriesService.getSeriesList({ keyword }, pagination);

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getSeriesList', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}

export const POST: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  createSeries()
];

POST.apiDoc = {
  description:
    "Create a series for a contributor, as a root series or under a parent series of the same contributor. The caller and the named submitters become the members of the series' team.",
  tags: ['series'],
  security: [{ Bearer: [] }],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: CreateAdminSeriesRequestSchema } }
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
 * Create a series for any contributor and answer with the created series.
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
          contributor_id: req.body.contributorId,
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
