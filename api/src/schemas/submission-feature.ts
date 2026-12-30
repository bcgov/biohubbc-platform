import { OpenAPIV3 } from 'openapi-types';
import { SeriesPathSchema } from '../openapi/schemas/series';

export const GetSubmissionFeatureSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['feature'],
  properties: {
    feature: {
      type: 'object',
      additionalProperties: false,
      required: [
        'submission_feature_id',
        'uuid',
        'urn',
        'create_date',
        'submission_id',
        'feature_type_id',
        'source_id',
        'successor_submission_feature_id',
        'terminal_submission_feature_id',
        'feature_type_name',
        'contributor_name',
        'secured',
        'security_reasons'
      ],
      properties: {
        submission_feature_id: {
          type: 'integer',
          description: 'Unique identifier for this submission feature.'
        },
        uuid: {
          type: 'string',
          format: 'uuid',
          description: 'Universally unique identifier for the feature.'
        },
        urn: {
          type: 'string',
          description: 'Uniform Resource Name of the feature'
        },
        create_date: {
          type: 'string',
          format: 'date-time',
          description: 'Date and time when the feature was created.'
        },
        submission_id: {
          type: 'integer',
          description: 'Identifier of the submission that this feature belongs to.'
        },
        feature_type_id: {
          type: 'integer',
          description: 'Identifier for the feature type.'
        },
        source_id: {
          type: 'string',
          format: 'uuid',
          nullable: true,
          description: 'UUID identifying the source of this feature.'
        },
        successor_submission_feature_id: {
          type: 'integer',
          nullable: true,
          description: 'Identifier of the newer feature that supersedes this feature, when one exists.'
        },
        terminal_submission_feature_id: {
          type: 'integer',
          nullable: true,
          description:
            "Identifier of the current feature at the end of this feature's successor chain (this feature's own identifier when it is current), or null when the feature has never been published."
        },
        feature_type_name: {
          type: 'string',
          description: 'Stable feature type identifier used for routing and frontend display labels.'
        },
        contributor_name: {
          type: 'string',
          description: 'Name of the contributor associated with the parent submission.'
        },
        secured: {
          type: 'boolean',
          description: 'Indicates whether this feature is secured or restricted.'
        },
        security_reasons: {
          type: 'array',
          items: { type: 'string' },
          description:
            "Distinct active security rule names applied across this feature's closure ancestry; empty when the feature is not effectively secured."
        }
      }
    }
  }
};

/**
 * Response of the public feature route: the feature as {@link GetSubmissionFeatureSchema} declares it, and beside it
 * the public series path of the feature's submission.
 */
export const GetPublicSubmissionFeatureSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['feature', 'series_path'],
  properties: {
    ...GetSubmissionFeatureSchema.properties,
    series_path: {
      ...SeriesPathSchema,
      nullable: true,
      description:
        "The series the feature's submission is filed in and its ancestors, root first. Null when the submission is in no series or the series is not public."
    }
  }
};
