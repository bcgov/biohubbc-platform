import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../constants/roles';
import { getDBConnection } from '../../../database/db';
import { defaultErrorResponses } from '../../../openapi/schemas/http-responses';
import { SECURITY_APPLIED_STATUS } from '../../../repositories/security-repository';
import { authorizeRequestHandler } from '../../../request-handlers/security/authorization';
import { SubmissionService } from '../../../services/submission-service';
import { getLogger } from '../../../utils/logger';
import { getActiveSystemUserId } from '../../../utils/system-user-context';

const defaultLog = getLogger('paths/submission/{submissionId}');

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
  getSubmissionRecordWithSecurity()
];

GET.apiDoc = {
  description:
    "Submission metadata, available only to members of the submission's team and to data and system administrators, regardless of publication, upload decision, or end date. Returns identifiers, name, description, audit timestamps and user IDs, contributor identity, and feature/security summaries. Internal comments are excluded; the listed feature types are those the caller can find in search.",
  tags: ['meta'],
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
    200: {
      description: 'A submission record with all security and publish data.',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: [
              'submission_id',
              'uuid',
              'security_review_timestamp',
              'submitted_timestamp',
              'publish_timestamp',
              'system_user_id',
              'contributor_id',
              'name',
              'description',
              'create_date',
              'create_user',
              'update_date',
              'update_user',
              'revision_count',
              'security',
              'contributor_name',
              'last_approved_upload_date',
              'feature_types'
            ],
            properties: {
              submission_id: {
                type: 'integer',
                minimum: 1
              },
              uuid: {
                type: 'string',
                format: 'uuid'
              },
              security_review_timestamp: {
                type: 'string',
                nullable: true
              },
              submitted_timestamp: {
                type: 'string'
              },
              publish_timestamp: {
                type: 'string',
                nullable: true
              },
              system_user_id: {
                type: 'integer',
                minimum: 1
              },
              contributor_id: {
                type: 'integer',
                minimum: 1
              },
              name: {
                type: 'string',
                maxLength: 200
              },
              description: {
                type: 'string',
                maxLength: 3000
              },
              record_end_date: {
                type: 'string',
                nullable: true
              },
              create_date: {
                type: 'string'
              },
              create_user: {
                type: 'integer',
                minimum: 1
              },
              update_date: {
                type: 'string',
                nullable: true
              },
              update_user: {
                type: 'integer',
                minimum: 1,
                nullable: true
              },
              revision_count: {
                type: 'integer',
                minimum: 0
              },
              security: {
                type: 'string',
                enum: [
                  SECURITY_APPLIED_STATUS.PENDING,
                  SECURITY_APPLIED_STATUS.UNSECURED,
                  SECURITY_APPLIED_STATUS.SECURED,
                  SECURITY_APPLIED_STATUS.PARTIALLY_SECURED
                ]
              },
              contributor_name: {
                type: 'string'
              },
              last_approved_upload_date: {
                type: 'string',
                format: 'date-time',
                nullable: true
              },
              feature_types: {
                type: 'array',
                items: { type: 'string' }
              }
            },
            additionalProperties: false
          }
        }
      }
    },
    ...defaultErrorResponses
  }
};

/**
 * Retrieves a submission record with all security data
 *
 * @returns {RequestHandler}
 */
export function getSubmissionRecordWithSecurity(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token!);

    const submissionId = Number(req.params.submissionId);

    try {
      await connection.open();

      const systemUserId = await getActiveSystemUserId(connection);
      const submissionService = new SubmissionService(connection);

      const result = await submissionService.getSubmissionRecordBySubmissionIdWithSecurity(submissionId, systemUserId);

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getSubmissionRecordWithSecurity', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  };
}
