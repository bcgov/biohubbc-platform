import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { getAPIUserDBConnection, getDBConnection } from '../../../database/db';
import { defaultErrorResponses } from '../../../openapi/schemas/http-responses';
import { authorizeRequestHandler } from '../../../request-handlers/security/authorization';
import { GetPublicSubmissionFeatureSchema } from '../../../schemas/submission-feature';
import { SeriesService } from '../../../services/series-service';
import { SubmissionFeatureService } from '../../../services/submission-feature-service';
import { getLogger } from '../../../utils/logger';

const defaultLog = getLogger('paths/feature/{submissionFeatureId}');

export const GET: Operation = [
  authorizeRequestHandler((req) => {
    return {
      and: [
        {
          discriminator: 'Policy',
          submissionFeatureId: Number(req.params.submissionFeatureId)
        }
      ]
    };
  }),
  getSubmissionFeatureById()
];

GET.apiDoc = {
  description: 'Retrieves a specific submission feature and the public series path of its submission.',
  tags: ['submission'],
  security: [
    {
      OptionalBearer: []
    }
  ],
  parameters: [
    {
      description: 'Submission Feature ID.',
      in: 'path',
      name: 'submissionFeatureId',
      schema: {
        type: 'integer',
        minimum: 1
      },
      required: true
    }
  ],
  responses: {
    200: {
      description: 'The requested submission feature, with the public series path of its submission.',
      content: {
        'application/json': {
          schema: GetPublicSubmissionFeatureSchema
        }
      }
    },
    ...defaultErrorResponses
  }
};

/**
 * Retrieves a published submission feature by its ID, with the public series path of its submission.
 *
 * The series path is the same for every caller who may read the feature: it is null unless the series the submission
 * is filed in is public.
 *
 * @returns {RequestHandler}
 */
export function getSubmissionFeatureById(): RequestHandler {
  return async (req, res) => {
    // Unsecured features are readable anonymously (see the closure-based authorization rule on this
    // route); fall back to the API user connection when there is no keycloak token.
    const connection = req.keycloak_token ? getDBConnection(req.keycloak_token) : getAPIUserDBConnection();

    const submissionFeatureId = Number(req.params.submissionFeatureId);

    try {
      await connection.open();

      const submissionFeatureService = new SubmissionFeatureService(connection);
      const seriesService = new SeriesService(connection);

      // The feature lookup throws for a feature this route does not serve, so the series path is read only for a
      // published feature.
      const feature = await submissionFeatureService.getSubmissionFeatureById(submissionFeatureId);
      const seriesPath = await seriesService.findPublicSeriesPathBySubmissionFeatureId(submissionFeatureId);

      await connection.commit();

      return res.status(200).json({ feature, series_path: seriesPath });
    } catch (error) {
      defaultLog.error({ label: 'getSubmissionFeatureById', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
