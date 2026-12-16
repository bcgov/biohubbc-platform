import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../constants/roles';
import { defaultErrorResponses } from '../../openapi/schemas/http-responses';
import { authorizeRequestHandler } from '../../request-handlers/security/authorization';
import { BcNotifyService } from '../../services/bc-notify-service';
import { BC_NOTIFY_MAX_RECIPIENTS } from '../../utils/bc-notify-config';

export const POST: Operation = [
  authorizeRequestHandler(() => {
    return {
      and: [
        {
          validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN],
          discriminator: 'SystemRole'
        }
      ]
    };
  }),
  sendNotification()
];

POST.apiDoc = {
  description: 'Send a plain-text email through BC Notify.',
  tags: ['notification'],
  security: [
    {
      Bearer: []
    }
  ],
  requestBody: {
    description: 'The recipients, subject and body of the email.',
    content: {
      'application/json': {
        schema: {
          title: 'Email',
          type: 'object',
          additionalProperties: false,
          required: ['recipients', 'subject', 'body'],
          properties: {
            recipients: {
              type: 'array',
              description: 'Email addresses to send to.',
              minItems: 1,
              maxItems: BC_NOTIFY_MAX_RECIPIENTS,
              items: {
                type: 'string',
                minLength: 1
              }
            },
            subject: {
              type: 'string',
              minLength: 1,
              maxLength: 500
            },
            body: {
              type: 'string',
              description: 'Plain-text body, sent as written.',
              minLength: 1,
              maxLength: 50000
            }
          }
        }
      }
    }
  },
  responses: {
    200: {
      description: 'BC Notify accepted the email for delivery.',
      content: {
        'application/json': {
          schema: {
            title: 'Accepted email',
            type: 'object',
            additionalProperties: false,
            required: ['notifyId'],
            properties: {
              notifyId: {
                type: 'string',
                description: 'Id BC Notify assigned to the email, for looking up its delivery status.'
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
 * Send a plain-text email through BC Notify and return the id it was accepted under.
 *
 * @returns {RequestHandler}
 */
export function sendNotification(): RequestHandler {
  return async (req, res) => {
    const { recipients, subject, body } = req.body;

    const notifyId = await new BcNotifyService().sendEmail({ recipients, subject, body });

    return res.status(200).json({ notifyId });
  };
}
