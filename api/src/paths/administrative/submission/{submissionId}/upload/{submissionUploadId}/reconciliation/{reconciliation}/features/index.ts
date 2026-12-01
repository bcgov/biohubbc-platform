import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../../../../../constants/roles';
import { getDBConnection } from '../../../../../../../../../database/db';
import { ReconciliationType } from '../../../../../../../../../models/reconciliation';
import { SubmissionUploadFeatureListFilters } from '../../../../../../../../../models/submission';
import { defaultErrorResponses } from '../../../../../../../../../openapi/schemas/http-responses';
import { cursorPaginationRequestQueryParamSchema } from '../../../../../../../../../openapi/schemas/pagination';
import { reconciliationFeatureParameters } from '../../../../../../../../../openapi/schemas/reconciliation';
import {
  featureTypeQueryParamSchema,
  SubmissionFeatureListResponseSchema
} from '../../../../../../../../../openapi/schemas/submission';
import { authorizeRequestHandler } from '../../../../../../../../../request-handlers/security/authorization';
import { SubmissionUploadService } from '../../../../../../../../../services/upload/submission-upload-service';
import { getLogger } from '../../../../../../../../../utils/logger';
import { makeCursorPaginationOptionsFromRequest } from '../../../../../../../../../utils/pagination';

const defaultLog = getLogger(
  'paths/administrative/submission/{submissionId}/upload/{submissionUploadId}/reconciliation/{reconciliation}/features'
);

export const GET: Operation = [
  authorizeRequestHandler(() => ({
    and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN], discriminator: 'SystemRole' }]
  })),
  getReconciliationFeatures()
];

GET.apiDoc = {
  description:
    'List the features of one feature type with one stored reconciliation outcome in a submission upload, with their indexed property values, across the complete upload lifecycle.',
  tags: ['admin'],
  security: [{ Bearer: [] }],
  parameters: [
    ...reconciliationFeatureParameters,
    featureTypeQueryParamSchema,
    ...cursorPaginationRequestQueryParamSchema
  ],
  responses: {
    200: {
      description: 'A cursor page of reconciliation features.',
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
 * List reconciliation features for system administrators.
 *
 * @returns {RequestHandler} Handler with the standard transaction and connection lifecycle.
 */
export function getReconciliationFeatures(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();
      const filters: SubmissionUploadFeatureListFilters = {
        featureTypeName: req.query.feature_type as string,
        reconciliation: req.params.reconciliation as ReconciliationType
      };
      const pagination = makeCursorPaginationOptionsFromRequest(req);
      const submissionUploadService = new SubmissionUploadService(connection);
      const result = await submissionUploadService.getSubmissionUploadFeaturePage(
        Number(req.params.submissionId),
        req.params.submissionUploadId,
        filters,
        pagination
      );
      await connection.commit();
      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getReconciliationFeatures', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
