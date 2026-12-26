import { OpenAPIV3 } from 'openapi-types';
import { MAX_INTEGER_ID } from '../../../constants/database';
import { PredicateOperator } from '../../../models/expression-predicate';
import { GeoJSON } from '../geoJson';
import { cursorPaginationRequestBodySchema, cursorPaginationResponseSchema } from '../pagination';

/**
 * Recursive expression tree for feature search.
 */
export const featureSearchExpressionTreeSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['type', 'operator', 'clauses'],
  properties: {
    type: { type: 'string', enum: ['expression'] },
    operator: { type: 'string', enum: ['AND', 'OR'] },
    clauses: {
      type: 'array',
      minItems: 1,
      items: {
        oneOf: [
          {
            type: 'object',
            required: ['type', 'feature_property_id', 'blueprint_feature_type_property_id', 'operator'],
            properties: {
              type: { type: 'string', enum: ['predicate'] },
              feature_property_id: { type: 'integer', minimum: 1 },
              blueprint_feature_type_property_id: { type: 'integer', nullable: true },
              operator: { type: 'string', enum: PredicateOperator.options },
              value: {
                description:
                  'Predicate value. Allowed shape is validated server-side from property metadata. Datetime values are scalar strings such as "2020-01-01", "14:30:00-07:00", or "2020-01-01T14:30:00-07:00".',
                oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, GeoJSON]
              }
            },
            additionalProperties: false
          },
          {
            type: 'object',
            required: ['type', 'operator', 'clauses'],
            properties: {
              type: { type: 'string', enum: ['expression'] },
              operator: { type: 'string', enum: ['AND', 'OR'] },
              clauses: { type: 'array', minItems: 1, items: { type: 'object' } }
            }
          }
        ]
      }
    }
  }
};

/**
 * Feature search result schema
 */
export const featureSearchResultSchema: OpenAPIV3.SchemaObject = {
  title: 'featureSearchResult',
  type: 'object',
  required: [
    'submission_feature_id',
    'parent_submission_feature_id',
    'provenance',
    'submission_id',
    'uuid',
    'feature_type_id',
    'feature_type_name',
    'properties',
    'is_secured',
    'relevancy_score',
    'create_date'
  ],
  properties: {
    submission_feature_id: { type: 'integer' },
    parent_submission_feature_id: { type: 'integer', nullable: true },
    provenance: { type: 'string', enum: ['direct', 'inherited', null], nullable: true },
    submission_id: { type: 'integer' },
    uuid: { type: 'string', format: 'uuid' },
    feature_type_id: { type: 'integer' },
    feature_type_name: { type: 'string' },
    properties: { type: 'object', additionalProperties: true },
    is_secured: { type: 'boolean' },
    relevancy_score: { type: 'number' },
    create_date: { type: 'string', format: 'date-time' }
  }
};

export const featureSearchPropertySchema: OpenAPIV3.SchemaObject = {
  title: 'featureSearchProperty',
  type: 'object',
  required: [
    'feature_property_id',
    'name',
    'display_name',
    'description',
    'type_name',
    'calculated_value',
    'allow_multiple'
  ],
  properties: {
    feature_property_id: { type: 'integer' },
    feature_property_type_id: { type: 'integer' },
    name: { type: 'string' },
    display_name: { type: 'string' },
    description: { type: 'string', nullable: true },
    type_name: { type: 'string' },
    calculated_value: { type: 'boolean' },
    allow_multiple: {
      type: 'boolean',
      description: 'Whether this property can be returned as an array of values.'
    }
  }
};

/** Optional submission scope shared by feature searches and their counts. */
const submissionIdsSchema: OpenAPIV3.SchemaObject = {
  type: 'array',
  minItems: 1,
  uniqueItems: true,
  items: { type: 'integer', minimum: 1 }
};

/** Optional series scope shared by feature searches and their counts: the series and every series under it. */
const seriesIdSchema: OpenAPIV3.SchemaObject = { type: 'integer', minimum: 1, maximum: MAX_INTEGER_ID };

/**
 * Feature search request body
 */
export const featureSearchRequestBodySchema: OpenAPIV3.RequestBodyObject = {
  required: true,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          expression: featureSearchExpressionTreeSchema,
          submissionIds: submissionIdsSchema,
          seriesId: seriesIdSchema,
          pagination: cursorPaginationRequestBodySchema
        },
        description: 'Optional expression tree and pagination. Omit expression to list target features.'
      }
    }
  }
};

/**
 * Feature count request body.
 */
export const featureSearchCountRequestBodySchema: OpenAPIV3.RequestBodyObject = {
  required: true,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          expression: featureSearchExpressionTreeSchema,
          submissionIds: submissionIdsSchema,
          seriesId: seriesIdSchema
        }
      }
    }
  }
};

/**
 * Feature search response
 */
export const featureSearchResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['features', 'properties', 'has_inaccessible_secured_features', 'pagination'],
  properties: {
    features: {
      type: 'array',
      items: featureSearchResultSchema
    },
    properties: {
      type: 'array',
      description:
        'One entry per property ever assigned to the selected feature type, under any Blueprint. Independent of pagination and filters.',
      items: featureSearchPropertySchema
    },
    has_inaccessible_secured_features: {
      type: 'boolean',
      description:
        'True when any secured target feature matches the complete search expression but is inaccessible to the caller. Always false when the search is limited to a series that is not public. Independent of cursor pagination.'
    },
    pagination: cursorPaginationResponseSchema
  }
};

/** Count response for feature searches. */
export const featureSearchCountResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['total'],
  properties: {
    total: {
      type: 'integer',
      minimum: 0,
      description: 'Number of matching features.'
    }
  }
};

/** Administrator upload search returns a mixed-type page without property metadata. */
export const submissionUploadFeatureSearchResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['features', 'pagination'],
  properties: {
    features: { type: 'array', items: featureSearchResultSchema },
    pagination: cursorPaginationResponseSchema
  }
};
