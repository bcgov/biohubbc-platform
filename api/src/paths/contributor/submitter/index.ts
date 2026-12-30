import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { getDBConnection } from '../../../database/db';
import { GetContributorSubmittersResponseSchema } from '../../../openapi/schemas/contributor';
import { defaultErrorResponses } from '../../../openapi/schemas/http-responses';
import { resolveContributorClientId } from '../../../request-handlers/contributor-client';
import { authorizeRequestHandler } from '../../../request-handlers/security/authorization';
import { ContributorSystemUserService } from '../../../services/contributor-system-user-service';
import { getLogger } from '../../../utils/logger';

const defaultLog = getLogger('paths/contributor/submitter');

export const GET: Operation = [
  authorizeRequestHandler((req) => ({
    or: [
      {
        discriminator: 'Contributor',
        clientId: resolveContributorClientId(
          req,
          typeof req.query.clientId === 'string' ? req.query.clientId : undefined
        )
      }
    ]
  })),
  getContributorSubmitters()
];

GET.apiDoc = {
  description:
    'Get the other active members of a contributor the caller is an active member of, each with the identity claims that name them as a submitter. Only people are listed, not service accounts.',
  tags: ['series'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      in: 'query',
      name: 'clientId',
      required: false,
      schema: { type: 'string', minLength: 1, maxLength: 100 },
      description:
        "Contributor client ID whose members are listed. When omitted, defaults to the token's clientId or azp. Active membership in the contributor is required."
    }
  ],
  responses: {
    200: {
      description: 'The members, by display name.',
      content: { 'application/json': { schema: GetContributorSubmittersResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get the other members of the contributor the request was authorized for who can be named as submitters.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getContributorSubmitters(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const contributorSystemUserService = new ContributorSystemUserService(connection);
      const submitters = await contributorSystemUserService.getContributorSubmitters(
        req.contributor_id!,
        connection.systemUserId()
      );

      await connection.commit();

      return res.status(200).json({ submitters });
    } catch (error) {
      defaultLog.error({ label: 'getContributorSubmitters', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
