import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../../constants/roles';
import { getDBConnection } from '../../../../../../database/db';
import { defaultErrorResponses } from '../../../../../../openapi/schemas/http-responses';
import {
  AssignableSubmissionListResponseSchema,
  AssignableSubmissionSearchRequestSchema,
  SeriesIdPathParam
} from '../../../../../../openapi/schemas/series';
import { authorizeRequestHandler } from '../../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../../services/series-service';
import { getLogger } from '../../../../../../utils/logger';

const defaultLog = getLogger('paths/administrative/series/{seriesId}/submission/search');

export const POST: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR],
        discriminator: 'SystemRole'
      }
    ]
  })),
  getAssignableSubmissions()
];

POST.apiDoc = {
  description:
    "Find active submissions of the series' contributor that can be added to the series: those not already in it whose id and name, written '<id> <name>', contain the keyword. Each result carries its current series path, or null.",
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [SeriesIdPathParam],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: AssignableSubmissionSearchRequestSchema } }
  },
  responses: {
    200: {
      description: 'The matching submissions.',
      content: { 'application/json': { schema: AssignableSubmissionListResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Find the submissions that can be added to a series for system and data administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getAssignableSubmissions(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const seriesService = new SeriesService(connection);
      const submissions = await seriesService.getAssignableSubmissions(Number(req.params.seriesId), req.body.keyword);

      await connection.commit();

      return res.status(200).json({ submissions });
    } catch (error) {
      defaultLog.error({ label: 'getAssignableSubmissions', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
