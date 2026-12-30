import { OpenAPIV3 } from 'openapi-types';
import { paginationResponseSchema } from './pagination';
import { featureSearchExpressionTreeSchema } from './search/search-feature';

/**
 * Schema for a security category with rule count.
 */
export const SecurityCategoryWithRuleCountSchema: OpenAPIV3.SchemaObject = {
  title: 'SecurityCategoryWithRuleCount',
  type: 'object',
  required: ['security_category_id', 'name', 'description', 'rule_count'],
  properties: {
    security_category_id: {
      type: 'integer',
      description: 'Unique identifier for the security category'
    },
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security category'
    },
    description: {
      type: 'string',
      maxLength: 500,
      nullable: true,
      description: 'Description of the security category'
    },
    rule_count: {
      type: 'integer',
      description: 'Number of active security rules in this category'
    }
  }
};

/**
 * Schema for paginated security categories list response.
 */
export const SecurityCategoriesListResponseSchema: OpenAPIV3.SchemaObject = {
  title: 'SecurityCategoriesListResponse',
  type: 'object',
  required: ['categories', 'pagination'],
  properties: {
    categories: {
      type: 'array',
      items: SecurityCategoryWithRuleCountSchema,
      description: 'List of security categories with rule counts'
    },
    pagination: paginationResponseSchema
  }
};

/**
 * Schema for a security category (admin CRUD response).
 */
export const SecurityCategoryDetailsSchema: OpenAPIV3.SchemaObject = {
  title: 'SecurityCategoryDetails',
  type: 'object',
  required: ['security_category_id', 'name', 'description', 'create_date', 'created_by_name'],
  properties: {
    security_category_id: {
      type: 'integer',
      description: 'Unique identifier for the security category'
    },
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security category'
    },
    description: {
      type: 'string',
      maxLength: 500,
      nullable: true,
      description: 'Description of the security category'
    },
    create_date: {
      type: 'string',
      description: 'When the security category was created'
    },
    created_by_name: {
      type: 'string',
      nullable: true,
      description: 'Name of the user who created the security category'
    }
  }
};

export const SecurityCategorySchema: OpenAPIV3.SchemaObject = {
  title: 'SecurityCategory',
  type: 'object',
  required: ['security_category_id', 'name', 'description'],
  properties: {
    security_category_id: {
      type: 'integer',
      description: 'Unique identifier for the security category'
    },
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security category'
    },
    description: {
      type: 'string',
      maxLength: 500,
      nullable: true,
      description: 'Description of the security category'
    }
  }
};

/**
 * Schema for create security category request body.
 */
export const CreateSecurityCategoryRequestSchema: OpenAPIV3.SchemaObject = {
  title: 'CreateSecurityCategoryRequest',
  type: 'object',
  required: ['name', 'description'],
  properties: {
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security category'
    },
    description: {
      type: 'string',
      maxLength: 500,
      description: 'Description of the security category'
    }
  }
};

/**
 * Schema for update security category request body.
 */
export const UpdateSecurityCategoryRequestSchema: OpenAPIV3.SchemaObject = {
  title: 'UpdateSecurityCategoryRequest',
  type: 'object',
  required: ['name', 'description'],
  properties: {
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security category'
    },
    description: {
      type: 'string',
      maxLength: 500,
      description: 'Description of the security category'
    }
  }
};

/**
 * Schema for a security rule with feature count.
 */
export const SecurityRuleWithFeatureCountSchema: OpenAPIV3.SchemaObject = {
  title: 'SecurityRuleWithFeatureCount',
  type: 'object',
  required: [
    'security_rule_id',
    'security_category_id',
    'category_name',
    'name',
    'description',
    'is_active',
    'feature_count'
  ],
  properties: {
    security_rule_id: {
      type: 'integer',
      description: 'Unique identifier for the security rule'
    },
    security_category_id: {
      type: 'integer',
      description: 'ID of the security category this rule belongs to'
    },
    category_name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security category this rule belongs to'
    },
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security rule'
    },
    description: {
      type: 'string',
      maxLength: 500,
      nullable: true,
      description: 'Description of the security rule'
    },
    is_active: {
      type: 'boolean',
      description: 'Whether the rule is enabled for automatic security screening'
    },
    feature_count: {
      type: 'integer',
      description: 'Number of submission features secured by this rule'
    }
  }
};

/**
 * Schema for a security reason (admin CRUD response).
 */
export const SecurityReasonSchema: OpenAPIV3.SchemaObject = {
  title: 'SecurityReason',
  type: 'object',
  required: [
    'security_rule_id',
    'security_category_id',
    'name',
    'description',
    'is_active',
    'expression_id',
    'expression',
    'revision_count'
  ],
  properties: {
    security_rule_id: {
      type: 'integer',
      description: 'Unique identifier for the security rule'
    },
    security_category_id: {
      type: 'integer',
      description: 'ID of the security category this rule belongs to'
    },
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security rule'
    },
    description: {
      type: 'string',
      maxLength: 500,
      nullable: true,
      description: 'Description of the security rule'
    },
    is_active: {
      type: 'boolean',
      description: 'Whether the rule is enabled for automatic security screening'
    },
    expression_id: {
      type: 'string',
      format: 'uuid',
      nullable: true,
      description: 'ID of the active expression that selects the features this rule secures, or null when it has none'
    },
    expression: {
      ...featureSearchExpressionTreeSchema,
      nullable: true,
      description:
        'Expression that selects the features this rule secures, or null when it has none and is skipped by automatic security screening'
    },
    revision_count: {
      type: 'integer',
      minimum: 0,
      description: 'Revision of the rule, sent back on update to detect a change made since it was loaded'
    }
  }
};

/**
 * Schema for create security reason request body.
 */
export const CreateSecurityReasonRequestSchema: OpenAPIV3.SchemaObject = {
  title: 'CreateSecurityReasonRequest',
  type: 'object',
  required: ['name', 'description', 'security_category_id', 'expression'],
  additionalProperties: false,
  properties: {
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security reason'
    },
    description: {
      type: 'string',
      maxLength: 500,
      description: 'Description of the security reason'
    },
    security_category_id: {
      type: 'integer',
      minimum: 1,
      description: 'ID of the security category this reason belongs to'
    },
    is_active: {
      type: 'boolean',
      description: 'Whether the rule is enabled for automatic security screening (defaults to true)'
    },
    expression: {
      ...featureSearchExpressionTreeSchema,
      nullable: true,
      description:
        'Expression that selects the features this rule secures. Null creates a rule that automatic security screening skips'
    }
  }
};

/**
 * Schema for update security reason request body.
 */
export const UpdateSecurityReasonRequestSchema: OpenAPIV3.SchemaObject = {
  title: 'UpdateSecurityReasonRequest',
  type: 'object',
  required: ['name', 'description', 'security_category_id', 'is_active', 'expression', 'revision_count'],
  additionalProperties: false,
  properties: {
    name: {
      type: 'string',
      maxLength: 100,
      description: 'Name of the security reason'
    },
    description: {
      type: 'string',
      maxLength: 500,
      description: 'Description of the security reason'
    },
    security_category_id: {
      type: 'integer',
      minimum: 1,
      description: 'ID of the security category this reason belongs to'
    },
    is_active: {
      type: 'boolean',
      description: 'Whether the rule is enabled for automatic security screening'
    },
    expression: {
      ...featureSearchExpressionTreeSchema,
      nullable: true,
      description:
        'Expression that selects the features this rule secures. Null removes the expression, and automatic security screening then skips the rule'
    },
    revision_count: {
      type: 'integer',
      minimum: 0,
      description: 'Revision the rule was loaded with. The update is refused with a 409 when the rule has changed since'
    }
  }
};

/**
 * Schema for paginated security reasons list response.
 */
export const SecurityReasonsListResponseSchema: OpenAPIV3.SchemaObject = {
  title: 'SecurityReasonsListResponse',
  type: 'object',
  required: ['reasons', 'pagination'],
  properties: {
    reasons: {
      type: 'array',
      items: SecurityRuleWithFeatureCountSchema,
      description: 'List of security reasons with feature counts'
    },
    pagination: paginationResponseSchema
  }
};
