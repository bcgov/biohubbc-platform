import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import {
  MARTIN_FEATURE_MAX_ZOOM,
  MARTIN_FEATURE_MIN_ZOOM,
  MARTIN_FEATURE_SOURCE_LAYER,
  MARTIN_SOURCE
} from '../../../../../../constants/martin';
import { SYSTEM_ROLE } from '../../../../../../constants/roles';
import { getDBConnection } from '../../../../../../database/db';
import { defaultErrorResponses } from '../../../../../../openapi/schemas/http-responses';
import { martinExtentSessionResponseSchema } from '../../../../../../openapi/schemas/martin';
import { martinTokenRateLimiter } from '../../../../../../request-handlers/rate-limit';
import { authorizeRequestHandler } from '../../../../../../request-handlers/security/authorization';
import { MartinTokenService } from '../../../../../../services/martin-token-service';
import { SubmissionFeaturePropertyGeometryService } from '../../../../../../services/submission-feature-property-geometry-service';
import { getLogger } from '../../../../../../utils/logger';

const defaultLog = getLogger('paths/submission/{submissionId}/feature/{submissionFeatureId}/tile');

export const POST: Operation = [
  martinTokenRateLimiter,
  // The same rules the submission feature detail endpoint uses, so a caller who can read the feature can map it,
  // and nobody else can.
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
  // Being allowed to read the submission does not reach its features, so a policy grant is required as well.
  authorizeRequestHandler((req) => ({
    and: [
      {
        discriminator: 'SubmissionFeatureGrant',
        submissionId: Number(req.params.submissionId),
        submissionFeatureId: Number(req.params.submissionFeatureId)
      }
    ]
  })),
  createSubmissionFeatureTileSession()
];

POST.apiDoc = {
  description:
    "Create a tile session for a submission feature's spatial properties. Only published features are drawn; an unreviewed feature reports no spatial properties until its upload is approved.",
  tags: ['tile'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      description: 'Submission ID.',
      in: 'path',
      name: 'submissionId',
      schema: {
        type: 'integer',
        minimum: 1
      },
      required: true
    },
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
      description: 'A tile session, or a statement that the feature has no spatial properties to map.',
      content: {
        'application/json': { schema: martinExtentSessionResponseSchema }
      }
    },
    ...defaultErrorResponses
  }
};

/**
 * Create a tile session for a single submission feature.
 *
 * The token is scoped by construction rather than by validation: its `ctx` claim is built from the
 * submission and feature ids the authorization rules above just approved. The grant rule checks that the feature
 * belongs to the submission; system administrators bypass it, but the extent and the tile source both require the
 * pair to match, so a mismatched one yields no token. There is no client supplied input that the token widens.
 *
 * The tile source and the extent only read published features, so an unreviewed feature has no map yet.
 *
 * This returns only what is needed to initialize a map. Geometry values are not included: they reach
 * the browser as vector tiles served by the Martin Gateway, so tile bytes never pass through this API.
 *
 * @returns {RequestHandler}
 */
export function createSubmissionFeatureTileSession(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token!);
    const submissionId = Number(req.params.submissionId);
    const submissionFeatureId = Number(req.params.submissionFeatureId);

    try {
      await connection.open();

      const geometryService = new SubmissionFeaturePropertyGeometryService(connection);
      const extent = await geometryService.getActiveGeometryExtent(submissionId, submissionFeatureId);

      await connection.commit();

      // The token is short lived and caller specific, so it must never be cached.
      res.setHeader('Cache-Control', 'no-store');

      if (!extent.bbox) {
        // Nothing to draw, so nothing to authorize. Issuing a token here would hand out a credential
        // whose only possible use is fetching empty tiles.
        return res.status(200).json({ has_spatial_properties: false });
      }

      const tokenService = new MartinTokenService();

      const { token, expiresIn } = tokenService.mintToken({
        source: MARTIN_SOURCE.FEATURE,
        // Parsed back out by biohub.martin_feature. Carrying the identifiers in the signed token,
        // rather than letting the client send them, is what makes them trustworthy at serve time.
        ctx: `sf:${submissionId}:${submissionFeatureId}`
      });

      return res.status(200).json({
        has_spatial_properties: true,
        token,
        token_type: 'Bearer',
        token_expires_in: expiresIn,
        source: MARTIN_SOURCE.FEATURE,
        source_layer: MARTIN_FEATURE_SOURCE_LAYER,
        martin_url_template: tokenService.getMartinUrlTemplate(MARTIN_SOURCE.FEATURE),
        bbox: extent.bbox,
        min_zoom: MARTIN_FEATURE_MIN_ZOOM,
        max_zoom: MARTIN_FEATURE_MAX_ZOOM
      });
    } catch (error) {
      defaultLog.error({ label: 'createSubmissionFeatureTileSession', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
