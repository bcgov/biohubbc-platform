import { OpenAPIV3 } from 'openapi-types';
import { SECURITY_APPLIED_STATUS } from '../../repositories/security-repository';
import { cursorPaginationResponseSchema, paginationResponseSchema } from './pagination';
import { featureSearchPropertySchema } from './search/search-feature';

export const SubmissionResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: [
    'submission_id',
    'uuid',
    'publish_timestamp',
    'submitted_timestamp',
    'system_user_id',
    'contributor_id',
    'name',
    'description',
    'comment',
    'create_user',
    'update_user',
    'security',
    'regions'
  ],
  additionalProperties: false,
  properties: {
    submission_id: {
      type: 'integer',
      minimum: 1,
      description: 'Unique identifier for the submission'
    },
    uuid: {
      type: 'string',
      format: 'uuid',
      description: 'UUID of the submission'
    },
    publish_timestamp: {
      type: 'string',
      nullable: true,
      description: 'Timestamp when the submission was published'
    },
    submitted_timestamp: {
      type: 'string',
      description: 'Timestamp when the submission was submitted'
    },
    system_user_id: {
      type: 'integer',
      minimum: 1,
      description: 'System user ID of the submission owner'
    },
    contributor_id: {
      type: 'integer',
      minimum: 1,
      description: 'System user ID of the contributor'
    },
    name: {
      type: 'string',
      maxLength: 200,
      description: 'Name of the submission'
    },
    description: {
      type: 'string',
      maxLength: 3000,
      description: 'Description of the submission'
    },
    comment: {
      type: 'string',
      maxLength: 3000,
      description: 'Comment on the submission'
    },
    create_user: {
      type: 'integer',
      minimum: 1,
      description: 'System user ID of the creator'
    },
    update_user: {
      type: 'integer',
      minimum: 1,
      nullable: true,
      description: 'System user ID of the last updater'
    },
    security: {
      type: 'string',
      enum: [
        SECURITY_APPLIED_STATUS.PENDING,
        SECURITY_APPLIED_STATUS.SECURED,
        SECURITY_APPLIED_STATUS.PARTIALLY_SECURED,
        SECURITY_APPLIED_STATUS.UNSECURED
      ],
      description: 'Security status of the submission'
    },
    regions: {
      type: 'array',
      items: {
        type: 'string'
      },
      description: 'List of regions associated with the submission'
    }
  }
};

export const SubmissionListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['submissions', 'pagination'],
  additionalProperties: false,
  properties: {
    submissions: {
      type: 'array',
      items: SubmissionResponseSchema
    },
    pagination: paginationResponseSchema
  }
};

/** Request body for updating a submission's administrative settings. */
export const updateSubmissionRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['default_blueprint_id'],
  additionalProperties: false,
  properties: {
    default_blueprint_id: {
      type: 'integer',
      minimum: 1,
      description: "Available blueprint to use for the submission's future uploads."
    }
  }
};

/** One active submission as the administrative submissions list shows it. */
export const AdminSubmissionListItemSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submission_id', 'uuid', 'name', 'contributor_name', 'submitted_timestamp', 'publish_timestamp'],
  properties: {
    submission_id: { type: 'integer', minimum: 1 },
    uuid: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    contributor_name: { type: 'string' },
    submitted_timestamp: { type: 'string' },
    publish_timestamp: { type: 'string', nullable: true }
  }
};

/** One page of the administrative submissions list. */
export const AdminSubmissionPaginatedListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['submissions', 'pagination'],
  additionalProperties: false,
  properties: {
    submissions: {
      type: 'array',
      items: AdminSubmissionListItemSchema
    },
    pagination: paginationResponseSchema
  }
};

/** Optional query filter that limits a feature list to one feature type. */
export const featureTypeQueryParamSchema: OpenAPIV3.ParameterObject = {
  description: 'Name of the feature type returned.',
  in: 'query',
  name: 'feature_type',
  required: true,
  schema: { type: 'string', minLength: 1 }
};

/** The feature types present in a submission's or an upload's feature list. */
export const SubmissionFeatureTypeListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['feature_types'],
  additionalProperties: false,
  properties: {
    feature_types: {
      type: 'array',
      items: {
        type: 'object',
        required: ['feature_type_name', 'count'],
        additionalProperties: false,
        properties: {
          feature_type_name: { type: 'string' },
          count: { type: 'integer', minimum: 0 }
        }
      }
    }
  }
};

/** One cursor page of a submission's or an upload's features of one type, with the type's property columns. */
export const SubmissionFeatureListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['features', 'properties', 'pagination'],
  additionalProperties: false,
  properties: {
    features: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'submission_id',
          'submission_feature_id',
          'uuid',
          'feature_type_id',
          'feature_type_name',
          'properties',
          'is_secured',
          'create_date'
        ],
        additionalProperties: false,
        properties: {
          submission_id: { type: 'integer', minimum: 1 },
          submission_feature_id: { type: 'integer', minimum: 1 },
          uuid: { type: 'string', format: 'uuid' },
          feature_type_id: { type: 'integer', minimum: 1 },
          feature_type_name: { type: 'string' },
          properties: { type: 'object', additionalProperties: true },
          is_secured: { type: 'boolean' },
          create_date: { type: 'string', format: 'date-time' }
        }
      }
    },
    properties: {
      type: 'array',
      description: 'One entry per property ever assigned to the feature type, under any Blueprint.',
      items: featureSearchPropertySchema
    },
    pagination: cursorPaginationResponseSchema
  }
};
