import { RequestHandler } from 'express';
import { Operation } from 'express-openapi';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { getDBConnection } from '../../../../../database/db';
import { FeaturePropertyRuleRequest } from '../../../../../models/feature-property-rule';
import {
  FeaturePropertyRuleListRequestSchema,
  FeaturePropertyRuleListResponseSchema
} from '../../../../../openapi/schemas/feature-property-rule';
import { defaultErrorResponses } from '../../../../../openapi/schemas/http-responses';
import { authorizeRequestHandler } from '../../../../../request-handlers/security/authorization';
import { FeaturePropertyRuleService } from '../../../../../services/feature-property-rule-service';
import { getLogger } from '../../../../../utils/logger';
import { validateSearchExpressionTree } from '../../../../../utils/search-feature-validation';

const defaultLog = getLogger('paths/administrative/feature-properties/{featurePropertyId}/rules');

export const GET: Operation = [
  authorizeRequestHandler(() => ({
    and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN], discriminator: 'SystemRole' }]
  })),
  getFeaturePropertyRuleList()
];

GET.apiDoc = {
  description: "Get a feature property's rules in order, and the security rules that use the property.",
  tags: ['admin'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      in: 'path',
      name: 'featurePropertyId',
      required: true,
      schema: { type: 'integer', minimum: 1 },
      description: 'Feature property ID'
    }
  ],
  responses: {
    200: {
      description: 'Feature property rules retrieved successfully',
      content: { 'application/json': { schema: FeaturePropertyRuleListResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

export const PUT: Operation = [
  authorizeRequestHandler(() => ({
    and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN], discriminator: 'SystemRole' }]
  })),
  updateFeaturePropertyRuleList()
];

PUT.apiDoc = {
  description:
    "Replace a calculated feature property's rules with a new ordered list. Saving does not recalculate values or re-run security screening.",
  tags: ['admin'],
  security: [{ Bearer: [] }],
  parameters: [
    {
      in: 'path',
      name: 'featurePropertyId',
      required: true,
      schema: { type: 'integer', minimum: 1 },
      description: 'Feature property ID'
    }
  ],
  requestBody: {
    required: true,
    content: { 'application/json': { schema: FeaturePropertyRuleListRequestSchema } }
  },
  responses: {
    200: {
      description: 'Feature property rules updated successfully',
      content: { 'application/json': { schema: FeaturePropertyRuleListResponseSchema } }
    },
    ...defaultErrorResponses
  }
};

/**
 * Get a feature property's rules, and the security rules that use the property.
 *
 * @returns {RequestHandler}
 */
export function getFeaturePropertyRuleList(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);

    try {
      await connection.open();

      const featurePropertyRuleService = new FeaturePropertyRuleService(connection);
      const result = await featurePropertyRuleService.getFeaturePropertyRuleList(Number(req.params.featurePropertyId));

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'getFeaturePropertyRuleList', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}

/**
 * Replace a feature property's rules with a new ordered list.
 *
 * @returns {RequestHandler}
 */
export function updateFeaturePropertyRuleList(): RequestHandler {
  return async (req, res) => {
    const connection = getDBConnection(req.keycloak_token);
    const rules: FeaturePropertyRuleRequest[] = req.body.rules;

    try {
      await connection.open();

      // The request schema checks an expression only two levels deep.
      rules.forEach((rule) => validateSearchExpressionTree(rule.expression));

      const featurePropertyRuleService = new FeaturePropertyRuleService(connection);
      const result = await featurePropertyRuleService.updateFeaturePropertyRuleList(
        Number(req.params.featurePropertyId),
        rules.map((rule) => ({
          value: rule.value,
          expression: rule.expression,
          expressionResult: rule.expressionResult
        }))
      );

      await connection.commit();

      return res.status(200).json(result);
    } catch (error) {
      defaultLog.error({ label: 'updateFeaturePropertyRuleList', message: 'error', error });
      await connection.rollback();
      throw error;
    } finally {
      await connection.release();
    }
  };
}
