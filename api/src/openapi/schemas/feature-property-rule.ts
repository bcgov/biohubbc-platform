import { OpenAPIV3 } from 'openapi-types';
import { FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT, FEATURE_PROPERTY_RULES_MAX_COUNT } from '../../constants/expression';
import { featureSearchExpressionTreeSchema } from './search/search-feature';

const FeaturePropertyRuleValueSchema: OpenAPIV3.SchemaObject = {
  description: "Value the rule sets, of the property's type. A taxon is read back as its ITIS TSN.",
  oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }]
};

export const FeaturePropertyRuleListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['rules', 'security_rules'],
  properties: {
    rules: {
      type: 'array',
      description: "The property's rules, in order.",
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['feature_property_rule_id', 'value', 'expression', 'expression_result'],
        properties: {
          feature_property_rule_id: { type: 'string', format: 'uuid' },
          value: FeaturePropertyRuleValueSchema,
          expression: featureSearchExpressionTreeSchema,
          expression_result: {
            type: 'boolean',
            description: 'The result the expression must have for the rule to apply.'
          }
        }
      }
    },
    security_rules: {
      type: 'array',
      description: 'Security rules used in screening whose expressions use the property.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['security_rule_id', 'name'],
        properties: {
          security_rule_id: { type: 'integer', minimum: 1 },
          name: { type: 'string' }
        }
      }
    }
  }
};

export const FeaturePropertyRuleListRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['rules'],
  properties: {
    rules: {
      type: 'array',
      maxItems: FEATURE_PROPERTY_RULES_MAX_COUNT,
      description: `The whole new list, in order. An empty list removes every rule. All the rules together can hold at most ${FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT} conditions and nested groups.`,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['value', 'expression'],
        properties: {
          value: FeaturePropertyRuleValueSchema,
          expression: featureSearchExpressionTreeSchema,
          expressionResult: {
            type: 'boolean',
            description: 'The result the expression must have for the rule to apply. Defaults to true.'
          }
        }
      }
    }
  }
};
