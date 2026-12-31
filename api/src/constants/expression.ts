import type { PredicateOperator, PredicatePropertyTypeName } from '../models/expression-predicate';
import { FEATURE_PROPERTY_TYPE } from '../models/feature-property';

/**
 * Shared operator registry keyed by resolved feature property type.
 *
 * Used after structural parsing to validate predicate semantics and expose expression-builder metadata.
 */
export const OperatorsByPropertyType = {
  [FEATURE_PROPERTY_TYPE.STRING]: [
    'Equals',
    'NotEquals',
    'Like',
    'ILike',
    'StartsWith',
    'EndsWith',
    'Contains',
    'Exists'
  ],
  [FEATURE_PROPERTY_TYPE.PARAGRAPH]: [
    'Equals',
    'NotEquals',
    'Like',
    'ILike',
    'StartsWith',
    'EndsWith',
    'Contains',
    'Exists'
  ],
  [FEATURE_PROPERTY_TYPE.NUMBER]: [
    'Equals',
    'NotEquals',
    'GreaterThan',
    'GreaterThanOrEqual',
    'LessThan',
    'LessThanOrEqual',
    'Exists'
  ],
  [FEATURE_PROPERTY_TYPE.BOOLEAN]: ['Equals', 'Exists'],
  [FEATURE_PROPERTY_TYPE.DATETIME]: ['Before', 'After', 'OnDate', 'OnTime', 'Exists'],
  [FEATURE_PROPERTY_TYPE.TAXON]: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
  [FEATURE_PROPERTY_TYPE.SPATIAL]: ['Within', 'Intersects', 'Contains', 'Exists'],
  [FEATURE_PROPERTY_TYPE.CODE]: ['Equals', 'NotEquals', 'Exists']
} as const satisfies Record<PredicatePropertyTypeName, readonly PredicateOperator[]>;

/**
 * Property types that can be used by expression predicates in this branch.
 */
export const SupportedExpressionPropertyTypes = new Set<string>(Object.keys(OperatorsByPropertyType));

/**
 * Property types a calculated property's rules can set a value for.
 */
export const SupportedRulePropertyTypes = new Set<string>([
  FEATURE_PROPERTY_TYPE.STRING,
  FEATURE_PROPERTY_TYPE.PARAGRAPH,
  FEATURE_PROPERTY_TYPE.NUMBER,
  FEATURE_PROPERTY_TYPE.BOOLEAN,
  FEATURE_PROPERTY_TYPE.TAXON
]);

/**
 * Most rules one save of a calculated property can hold.
 */
export const FEATURE_PROPERTY_RULES_MAX_COUNT = 1000;

/**
 * Most conditions and nested groups one save of a calculated property's rules can hold, over all its rules. A save runs
 * inside the request and makes other rule saves and Blueprint edits wait, so this limits how long a save of ordinary
 * rules takes. Nesting depth, which adds queries for each level, is not limited. It must also stay under 16,384: each is
 * a row of four values in one insert, and PostgreSQL takes at most 65,535 values in a statement.
 */
export const FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT = 2000;
