import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../../../constants/roles';
import { getDBConnection } from '../../../../../../../database/db';
import {
  DownloadVersionDecisionResponseSchema,
  UpdateDownloadVersionDecisionRequestSchema
} from '../../../../../../../openapi/schemas/download';
import { defaultErrorResponses } from '../../../../../../../openapi/schemas/http-responses';
import { authorizeRequestHandler } from '../../../../../../../request-handlers/security/authorization';
import { DownloadService } from '../../../../../../../services/download/download-service';
import { getLogger } from '../../../../../../../utils/logger';

const defaultLog = getLogger('paths/administrative/download/{downloadId}/version/{downloadVersionId}/decision');

export const PATCH: Operation = [
  authorizeRequestHandler(() => ({
    and: [
      {
        validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN],
        discriminator: 'SystemRole'
      }
    ]
  })),
  updateDownloadVersionDecision()
];

PATCH.apiDoc = {
  description:
    'Record the review decision on a download version: approved, denied, revoked, or pending to clear a prior decision. Only approved versions are returned to users who are not system administrators. The decision does not start, stop or rerun the build of the version. Only these moves are accepted: approved or denied from pending; revoked from approved; pending from approved, denied or revoked. Any other move answers 409; a repeat of the stored decision succeeds and changes nothing. A version can be approved only once its build is ready, and only while its data request, if it has one, is approved; otherwise approved answers 409. Every decision answers 409 for a version of a deleted data request. Only system administrators may perform this action.',
  tags: ['admin'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      description: 'Download ID (UUID).',
      in: 'path',
      name: 'downloadId',
      schema: {
        type: 'string',
        format: 'uuid'
      },
      required: true
    },
    {
      description: 'Download Version ID (UUID).',
      in: 'path',
      name: 'downloadVersionId',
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
        schema: UpdateDownloadVersionDecisionRequestSchema
      }
    }
  },
  responses: {
    200: {
      description: 'Decision recorded, or already the stored decision.',
      content: {
        'application/json': {
          schema: DownloadVersionDecisionResponseSchema
        }
      }
    },
    ...defaultErrorResponses,
    404: {
      description: 'Download version not found, or it does not belong to this download.'
    }
  }
};

/**
 * Records the review decision for a download version.
 * Only system administrators are authorized to call this endpoint.
 *
 * @returns {RequestHandler}
 */
export function updateDownloadVersionDecision(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const { downloadId, downloadVersionId } = req.params;
      const { decision } = req.body;

      const downloadService = new DownloadService(connection);
      const result = await downloadService.updateDownloadVersionDecision(downloadId, downloadVersionId, decision);

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({
        label: 'updateDownloadVersionDecision',
        message: 'error recording download version decision',
        error
      });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
