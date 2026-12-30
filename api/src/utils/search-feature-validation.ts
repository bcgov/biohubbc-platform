import { HTTP400 } from '../errors/http-error';
import { ExpressionTree } from '../models/expression-tree';
import { normalizeCase } from './normalize';

/**
 * Validates and normalizes a feature type.
 *
 * @param {unknown} featureType - Feature type value to validate.
 * @returns {string} Trimmed, lowercase feature type.
 * @throws {HTTP400} When the value is not a non-empty string.
 */
export const validateSearchFeatureType = (featureType: unknown): string => {
  const normalized = typeof featureType === 'string' ? normalizeCase(featureType) : '';

  if (!normalized) {
    throw new HTTP400('Feature type is required');
  }

  return normalized;
};

/**
 * Validates an expression tree that may be null but must be stated.
 *
 * Use this where null means "no expression", so that leaving the expression out is refused instead of read as null.
 *
 * @param {unknown} expression - Expression value to validate.
 * @returns {ExpressionTree | null} Validated expression tree, or null when null was supplied.
 * @throws {HTTP400} When the expression is omitted or does not match the expression-tree schema.
 */
export const validateNullableExpressionTree = (expression: unknown): ExpressionTree | null => {
  if (expression === null) {
    return null;
  }

  const tree = validateSearchExpressionTree(expression);

  if (!tree) {
    throw new HTTP400('Expression is required');
  }

  return tree;
};

/**
 * Validates an optional expression tree.
 *
 * @param {unknown} expression - Expression value to validate.
 * @returns {ExpressionTree | undefined} Validated expression tree, or undefined when omitted.
 * @throws {HTTP400} When the supplied expression does not match the expression-tree schema.
 */
export const validateSearchExpressionTree = (expression: unknown): ExpressionTree | undefined => {
  if (expression === undefined) {
    return undefined;
  }

  const result = ExpressionTree.safeParse(expression);

  if (!result.success) {
    throw new HTTP400('Invalid expression tree', result.error.issues);
  }

  return result.data;
};
