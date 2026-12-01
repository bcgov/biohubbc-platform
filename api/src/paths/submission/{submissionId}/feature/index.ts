import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../constants/roles';
import { getDBConnection } from '../../../../database/db';
import { SubmissionFeatureLifecycle } from '../../../../models/submission';
import { defaultErrorResponses } from '../../../../openapi/schemas/http-responses';
import { paginationRequestQueryParamSchema } from '../../../../openapi/schemas/pagination';
import {
  featureTypeQueryParamSchema,
  SubmissionFeatureListResponseSchema
} from '../../../../openapi/schemas/submission';
import { authorizeRequestHandler } from '../../../../request-handlers/security/authorization';
import { SubmissionService } from '../../../../services/submission-service';
import { getLogger } from '../../../../utils/logger';
import { makePaginationOptionsFromRequest } from '../../../../utils/pagination';

const defaultLog = getLogger('paths/submission/{submissionId}/feature');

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
  getSubmissionFeatures()
];

GET.apiDoc = {
  description:
    "Retrieves one page of the submission's published (approved) features. Unreviewed features are returned by the upload's feature list instead. Available to active members of the submission's team and to data and system administrators, regardless of the features' security.",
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
      description:
        'Lifecycle of the published features returned: current (not ended or superseded), superseded (ended or superseded), or all.',
      in: 'query',
      name: 'lifecycle',
      required: false,
      schema: { type: 'string', enum: ['current', 'superseded', 'all'], default: 'current' }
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
      description: "A paginated list of the submission's features.",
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
 * Retrieves one page of the submission's published features in the requested lifecycle, optionally of one feature type.
 *
 * @returns {RequestHandler}
 */
export function getSubmissionFeatures(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token!);
    const submissionId = Number(req.params.submissionId);
    const lifecycle = (req.query.lifecycle ?? 'current') as SubmissionFeatureLifecycle;
    const featureTypeName = req.query.feature_type as string | undefined;
    const paginationOptions = makePaginationOptionsFromRequest(req);

    try {
      await connection.open();

      const submissionService = new SubmissionService(connection);
      const page = await submissionService.getSubmissionFeaturePage(
        submissionId,
        { lifecycle, featureTypeName },
        paginationOptions
      );

      await connection.commit();

      return res.status(200).json(page);
    } catch (error) {
      defaultLog.error({ label: 'getSubmissionFeatures', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  };
}
