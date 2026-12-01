import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../../constants/roles';
import { getDBConnection } from '../../../../../../database/db';
import { defaultErrorResponses } from '../../../../../../openapi/schemas/http-responses';
import { paginationRequestQueryParamSchema } from '../../../../../../openapi/schemas/pagination';
import {
  featureTypeQueryParamSchema,
  SubmissionFeatureListResponseSchema
} from '../../../../../../openapi/schemas/submission';
import { authorizeRequestHandler } from '../../../../../../request-handlers/security/authorization';
import { SubmissionUploadService } from '../../../../../../services/upload/submission-upload-service';
import { getLogger } from '../../../../../../utils/logger';
import { makePaginationOptionsFromRequest } from '../../../../../../utils/pagination';

const defaultLog = getLogger('paths/submission/{submissionId}/upload/{submissionUploadId}/feature');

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
  getSubmissionUploadFeatures()
];

GET.apiDoc = {
  description:
    "Retrieves one page of an upload's features at any lifecycle stage (unreviewed, current or superseded). Available to active members of the submission's team and to data and system administrators, regardless of the features' security.",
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
    },
    featureTypeQueryParamSchema,
    ...paginationRequestQueryParamSchema.filter((parameter) => parameter.name !== 'sort'),
    {
      in: 'query',
      name: 'sort',
      schema: { type: 'string', enum: ['submission_feature_id', 'feature_type_name'] }
    }
  ],
  responses: {
    200: {
      description: "A paginated list of the upload's features.",
      content: {
        'application/json': {
          schema: SubmissionFeatureListResponseSchema
        }
      }
    },
    ...defaultErrorResponses
  }
};

/**
 * Retrieves one page of an upload's features at any lifecycle stage, optionally of one feature type.
 *
 * @returns {RequestHandler}
 */
export function getSubmissionUploadFeatures(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token!);
    const submissionId = Number(req.params.submissionId);
    const submissionUploadId = req.params.submissionUploadId;
    const featureTypeName = req.query.feature_type as string | undefined;
    const paginationOptions = makePaginationOptionsFromRequest(req);

    try {
      await connection.open();

      const submissionUploadService = new SubmissionUploadService(connection);
      const page = await submissionUploadService.getSubmissionUploadFeaturePage(
        submissionId,
        submissionUploadId,
        { featureTypeName },
        paginationOptions
      );

      await connection.commit();

      return res.status(200).json(page);
    } catch (error) {
      defaultLog.error({ label: 'getSubmissionUploadFeatures', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
