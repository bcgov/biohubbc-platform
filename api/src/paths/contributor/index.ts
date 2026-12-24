import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { getDBConnection } from '../../database/db';
import { GetContributorsResponseSchema } from '../../openapi/schemas/contributor';
import { defaultErrorResponses } from '../../openapi/schemas/http-responses';
import { authorizeRequestHandler } from '../../request-handlers/security/authorization';
import { ContributorService } from '../../services/contributor-service';
import { getLogger } from '../../utils/logger';

const defaultLog = getLogger('paths/contributor');

export const GET: Operation = [
  authorizeRequestHandler(() => ({ and: [{ discriminator: 'SystemUser' }] })),
  getContributors()
];

GET.apiDoc = {
  description: 'Get the active contributors the current user is an active member of.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  responses: {
    200: {
      description: 'The contributors, by client id.',
      content: { 'application/json': { schema: GetContributorsResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get the active contributors the current user is an active member of.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getContributors(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const contributorService = new ContributorService(connection);
      const contributors = await contributorService.getContributorsBySystemUserId(connection.systemUserId());

      await connection.commit();

      return res.status(200).json({ contributors });
    } catch (error) {
      defaultLog.error({ label: 'getContributors', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
