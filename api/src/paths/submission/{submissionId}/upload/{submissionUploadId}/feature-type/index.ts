import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../../constants/roles';
import { getDBConnection } from '../../../../../../database/db';
import { defaultErrorResponses } from '../../../../../../openapi/schemas/http-responses';
import { SubmissionFeatureTypeListResponseSchema } from '../../../../../../openapi/schemas/submission';
import { authorizeRequestHandler } from '../../../../../../request-handlers/security/authorization';
import { SubmissionUploadService } from '../../../../../../services/upload/submission-upload-service';
import { getLogger } from '../../../../../../utils/logger';

const defaultLog = getLogger('paths/submission/{submissionId}/upload/{submissionUploadId}/feature-type');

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
  getSubmissionUploadFeatureTypes()
];

GET.apiDoc = {
  description:
    "Retrieves the feature types of an upload's features at any lifecycle stage (unreviewed, current or superseded): the types its feature list holds. Available to active members of the submission's team and to data and system administrators, regardless of the features' security.",
  tags: ['submission'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      description: 'Submission ID.',
      in: 'path',
      name: 'submissionId',
      schema: { type: 'integer', minimum: 1 },
      required: true
    },
    {
      description: 'Submission upload ID.',
      in: 'path',
      name: 'submissionUploadId',
      schema: { type: 'string', format: 'uuid' },
      required: true
    }
  ],
  responses: {
    200: {
      description: "The feature types of the upload's features.",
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
 * Retrieves the feature types of an upload's features at any lifecycle stage.
 *
 * @returns {RequestHandler}
 */
export function getSubmissionUploadFeatureTypes(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token!);
    const submissionId = Number(req.params.submissionId);
    const submissionUploadId = req.params.submissionUploadId;

    try {
      await connection.open();

      const submissionUploadService = new SubmissionUploadService(connection);
      const featureTypes = await submissionUploadService.getSubmissionUploadFeatureTypes(
        submissionId,
        submissionUploadId
      );

      await connection.commit();

      return res.status(200).json({ feature_types: featureTypes });
    } catch (error) {
      defaultLog.error({ label: 'getSubmissionUploadFeatureTypes', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
