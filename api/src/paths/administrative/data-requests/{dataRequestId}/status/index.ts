import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { getDBConnection } from '../../../../../database/db';
import {
  DataRequestResponseSchema,
  UpdateDataRequestStatusRequestSchema
} from '../../../../../openapi/schemas/data-request';
import { defaultErrorResponses } from '../../../../../openapi/schemas/http-responses';
import { authorizeRequestHandler } from '../../../../../request-handlers/security/authorization';
import { DataRequestService } from '../../../../../services/data-request-service';
import { getLogger } from '../../../../../utils/logger';

const defaultLog = getLogger('paths/administrative/data-requests/{dataRequestId}/status');

export const PATCH: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN],
        discriminator: 'SystemRole'
      }
    ]
  })),
  updateDataRequestStatus()
];

PATCH.apiDoc = {
  description:
    'Set the status of a data request: reviewed, approved or denied. Moving a request from reviewed to approved stages a data release on its ticket, with a pending decision; no other move stages one. Moving a request to denied withdraws its data releases: each approved release becomes revoked and each pending one denied. Approving grants no search access. Only system administrators may perform this action.',
  tags: ['admin'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      description: 'Data request ID (UUID).',
      in: 'path',
      name: 'dataRequestId',
      schema: {
        type: 'string',
        format: 'uuid'
      },
      required: true
    }
  ],
  requestBody: {
    required: true,
    content: {
      'application/json': {
        schema: UpdateDataRequestStatusRequestSchema
      }
    }
  },
  responses: {
    200: {
      description: 'Status set, or already the stored status.',
      content: {
        'application/json': {
          schema: DataRequestResponseSchema
        }
      }
    },
    ...defaultErrorResponses,
    404: {
      description: 'Data request not found.'
    }
  }
};

/**
 * Sets the status of a data request.
 * Only system administrators are authorized to call this endpoint.
 *
 * @returns {RequestHandler}
 */
export function updateDataRequestStatus(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const { dataRequestId } = req.params;
      const { status } = req.body;

      const dataRequestService = new DataRequestService(connection);
      const dataRequest = await dataRequestService.updateDataRequestStatus(dataRequestId, status);

      await connection.commit();

      return res.status(200).json(dataRequest);
    } catch (error) {
      defaultLog.error({
        label: 'updateDataRequestStatus',
        message: 'error setting data request status',
        error
      });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
