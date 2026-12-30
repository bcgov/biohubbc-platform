import { OpenAPIV3 } from 'openapi-types';
import { SUBMITTER_IDENTITY_SOURCES } from '../../constants/database';

/** The contributors the caller is a member of. */
export const GetContributorsResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['contributors'],
  properties: {
    contributors: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['contributor_id', 'client_id'],
        properties: {
          contributor_id: { type: 'integer', minimum: 1 },
          client_id: { type: 'string' }
        }
      }
    }
  }
};

/** The other members of a contributor, each with the identity claims that name them as a submitter. */
export const GetContributorSubmittersResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submitters'],
  properties: {
    submitters: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['user_guid', 'user_identifier', 'identity_source', 'display_name'],
        properties: {
          user_guid: { type: 'string' },
          user_identifier: { type: 'string' },
          identity_source: { type: 'string', enum: SUBMITTER_IDENTITY_SOURCES },
          display_name: { type: 'string', nullable: true }
        }
      }
    }
  }
};
