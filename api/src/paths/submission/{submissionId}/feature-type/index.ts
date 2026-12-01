import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../constants/roles';
import { getDBConnection } from '../../../../database/db';
import { defaultErrorResponses } from '../../../../openapi/schemas/http-responses';
import { SubmissionFeatureTypeListResponseSchema } from '../../../../openapi/schemas/submission';
import { authorizeRequestHandler } from '../../../../request-handlers/security/authorization';
import { SubmissionService } from '../../../../services/submission-service';
import { getLogger } from '../../../../utils/logger';

const defaultLog = getLogger('paths/submission/{submissionId}/feature-type');

export const GET: Operation = [
  authorizeRequestHandler((req) => ({
    or: [
      {
        discriminator: 'Team',
        entity: 'submission',
        submissionId: Number(req.params.submissionId)
      },
      {
        discriminator: 'SystemRole',
        validSystemRoles: [SYSTEM_ROLE.DATA_ADMINISTRATOR]
      }
    ]
  })),
  getSubmissionFeatureTypes()
];

GET.apiDoc = {
  description:
    "Retrieves the feature types of the submission's published (approved), current features: the types its feature list holds. Available to active members of the submission's team and to data and system administrators, regardless of the features' security.",
  tags: ['submission'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      description: 'Submission ID.',
      in: 'path',
      name: 'submissionId',
      schema: { type: 'integer', minimum: 1 },
      required: true
    }
  ],
  responses: {
    200: {
      description: "The feature types of the submission's features.",
      content: {
        'application/json': {
          schema: SubmissionFeatureTypeListResponseSchema
        }
      }
    },
    ...defaultErrorResponses
  }
};

/**
 * Retrieves the feature types of the submission's published, current features.
 *
 * @returns {RequestHandler}
 */
export function getSubmissionFeatureTypes(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token!);
    const submissionId = Number(req.params.submissionId);

    try {
      await connection.open();

      const submissionService = new SubmissionService(connection);
      const featureTypes = await submissionService.getSubmissionFeatureTypes(submissionId);

      await connection.commit();

      return res.status(200).json({ feature_types: featureTypes });
    } catch (error) {
      defaultLog.error({ label: 'getSubmissionFeatureTypes', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
