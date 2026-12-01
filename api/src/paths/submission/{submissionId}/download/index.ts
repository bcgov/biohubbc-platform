import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../constants/roles';
import { getDBConnection } from '../../../../database/db';
import { defaultErrorResponses } from '../../../../openapi/schemas/http-responses';
import { authorizeRequestHandler } from '../../../../request-handlers/security/authorization';
import { DownloadService } from '../../../../services/download/download-service';
import { getApiBaseUrl } from '../../../../utils/api-url';
import { getLogger } from '../../../../utils/logger';
import { getActiveSystemUserId } from '../../../../utils/system-user-context';

const defaultLog = getLogger('paths/submission/{submissionId}/download');

export const POST: Operation = [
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
  createSubmissionDownload()
];

POST.apiDoc = {
  description:
    "Create a download of the submission's features that the requesting user can access, named after the submission. Available only to active members of the submission's team and to data and system administrators. Returns a download id and a URL the caller can poll for status.",
  tags: ['download'],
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
    }
  ],
  responses: {
    201: {
      description: 'Download created',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['download_id', 'download_url'],
            properties: {
              download_id: {
                type: 'string',
                format: 'uuid'
              },
              download_url: {
                type: 'string',
                description: 'Fully-qualified API URL the caller can poll for status'
              }
            }
          }
        }
      }
    },
    ...defaultErrorResponses
  }
};

/**
 * Create a download of one submission's features for a member of the submission's team or an administrator.
 *
 * Mirrors `POST /api/download` with no expression, limited to the submission. Team membership or an administrator role
 * allows the request but grants no feature access: the export holds only the features the user can access, re-evaluated
 * when it is built.
 *
 * Delegates the orchestration to `DownloadService.createSubmissionDownloadRequest`. The route owns the
 * transaction boundary and response shaping.
 *
 * @return {RequestHandler}
 */
export function createSubmissionDownload(): RequestHandler {
  return async (req, res) => {
    const submissionId = Number(req.params.submissionId);
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const requestedBy = await getActiveSystemUserId(connection);

      const downloadService = new DownloadService(connection);

      const { download_id } = await downloadService.createSubmissionDownloadRequest({ submissionId, requestedBy });

      await connection.commit();

      return res.status(201).json({
        download_id,
        download_url: `${getApiBaseUrl()}/api/download/${download_id}`
      });
    } catch (error) {
      defaultLog.error({ label: 'createSubmissionDownload', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
