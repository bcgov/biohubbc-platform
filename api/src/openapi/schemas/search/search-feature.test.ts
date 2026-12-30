import Ajv from 'ajv';
import { expect } from 'chai';
import { describe } from 'mocha';
import { OpenAPIV3 } from 'openapi-types';
import { MAX_INTEGER_ID } from '../../../constants/database';
import {
  featureSearchCountRequestBodySchema,
  featureSearchCountResponseSchema,
  featureSearchPropertySchema,
  featureSearchRequestBodySchema,
  featureSearchResponseSchema,
  featureSearchResultSchema
} from './search-feature';

describe('featureSearchRequestBodySchema', () => {
  const schema = featureSearchRequestBodySchema.content['application/json'].schema as OpenAPIV3.SchemaObject;
  const schemaProperties = schema.properties as Record<string, OpenAPIV3.SchemaObject>;

  it('accepts a pagination-only feature search body', () => {
    expect(schema).to.include({
      type: 'object',
      additionalProperties: false
    });
    expect(schema).to.not.have.property('required');
    expect(schemaProperties).to.have.property('pagination');
    const paginationSchema = schemaProperties.pagination;
    expect(paginationSchema.properties).to.include.keys(['limit', 'cursor', 'sort', 'order']);
    expect(paginationSchema.properties).to.not.have.property('page');
  });

  it('accepts an expression tree feature search body', () => {
    const expressionSchema = schemaProperties.expression;
    const expressionProperties = expressionSchema.properties as Record<string, OpenAPIV3.SchemaObject>;
    const clausesSchema = expressionProperties.clauses as OpenAPIV3.ArraySchemaObject;
    const predicateSchema = (clausesSchema.items as OpenAPIV3.SchemaObject).oneOf?.[0] as OpenAPIV3.SchemaObject;
    const predicateProperties = predicateSchema.properties as Record<string, OpenAPIV3.SchemaObject>;

    expect(schemaProperties).to.have.property('expression');
    expect(expressionProperties).to.include.keys(['type', 'operator', 'clauses']);
    expect(schemaProperties).to.not.include.keys(['type', 'operator', 'clauses']);
    expect(predicateSchema.required).to.include.members(['feature_property_id', 'blueprint_feature_type_property_id']);
    expect(predicateProperties.blueprint_feature_type_property_id).to.include({ nullable: true });
  });

  it('rejects the old filters wrapper body', () => {
    expect(schema).to.have.property('additionalProperties', false);
    expect(schemaProperties).to.not.have.property('filters');
  });

  it('documents every returned feature result field', () => {
    expect(featureSearchResultSchema.required).to.include.members(['create_date', 'properties']);
    expect(featureSearchResultSchema.properties).to.have.property('create_date');
    expect(featureSearchResultSchema.properties).to.have.property('properties');
  });

  it('documents response-level property metadata used for table columns', () => {
    const responseProperties = featureSearchResponseSchema.properties as Record<string, OpenAPIV3.SchemaObject>;

    expect(featureSearchResponseSchema.required).to.include.members([
      'features',
      'properties',
      'has_inaccessible_secured_features',
      'pagination'
    ]);
    expect(responseProperties.pagination).to.deep.include({ type: 'object', additionalProperties: false });
    expect(responseProperties.pagination.properties).to.include.keys([
      'limit',
      'sort',
      'order',
      'next_cursor',
      'previous_cursor'
    ]);
    expect(responseProperties.pagination.properties).to.not.include.keys([
      'total',
      'current_page',
      'last_page',
      'per_page'
    ]);
    expect(responseProperties.properties).to.deep.include({
      type: 'array',
      items: featureSearchPropertySchema
    });
    // A column spans every Blueprint's assignment of the property, so no assignment field is documented.
    expect(featureSearchPropertySchema.required).to.deep.equal([
      'feature_property_id',
      'name',
      'display_name',
      'description',
      'type_name',
      'calculated_value',
      'allow_multiple'
    ]);
    expect(Object.keys(featureSearchPropertySchema.properties ?? {})).to.deep.equal([
      'feature_property_id',
      'feature_property_type_id',
      'name',
      'display_name',
      'description',
      'type_name',
      'calculated_value',
      'allow_multiple'
    ]);
    expect(featureSearchPropertySchema.properties?.allow_multiple).to.deep.include({
      type: 'boolean',
      description: 'Whether this property can be returned as an array of values.'
    });
  });

  it('documents the count response', () => {
    expect(featureSearchCountResponseSchema.required).to.deep.equal(['total']);
    expect(featureSearchCountResponseSchema.properties?.total).to.deep.include({
      type: 'integer',
      minimum: 0
    });
  });

  it('documents count requests without pagination', () => {
    const schema = featureSearchCountRequestBodySchema.content['application/json']?.schema as OpenAPIV3.SchemaObject;

    expect(schema.additionalProperties).to.equal(false);
    expect(schema.properties).to.have.property('expression');
    expect(schema.properties).to.not.have.property('pagination');
  });

  for (const { label, requestBody } of [
    { label: 'search', requestBody: featureSearchRequestBodySchema },
    { label: 'count', requestBody: featureSearchCountRequestBodySchema }
  ]) {
    it(`takes an optional series in a ${label} body, as a positive integer an id column can hold`, () => {
      const bodySchema = requestBody.content['application/json'].schema as OpenAPIV3.SchemaObject;
      const bodyProperties = bodySchema.properties as Record<string, OpenAPIV3.SchemaObject>;
      const validate = new Ajv({ strict: false }).compile(bodyProperties.seriesId);

      expect(bodySchema.required).to.be.undefined;
      expect([1, MAX_INTEGER_ID, 0, MAX_INTEGER_ID + 1, 1.5, '5', null].map((value) => validate(value))).to.deep.equal([
        true,
        true,
        false,
        false,
        false,
        false,
        false
      ]);
    });
  }
});
