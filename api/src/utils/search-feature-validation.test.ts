import { expect } from 'chai';
import { HTTP400 } from '../errors/http-error';
import type { ExpressionTree } from '../models/expression-tree';
import {
  validateNullableExpressionTree,
  validateSearchExpressionTree,
  validateSearchFeatureType
} from './search-feature-validation';

describe('search feature validation', () => {
  describe('validateSearchFeatureType', () => {
    it('should trim and lowercase a feature type', () => {
      expect(validateSearchFeatureType(' Species_Observation ')).to.equal('species_observation');
    });

    it('should reject an empty feature type', () => {
      expect(() => validateSearchFeatureType('   ')).to.throw(HTTP400, 'Feature type is required');
    });
  });

  describe('validateNullableExpressionTree', () => {
    it('should return null only when null is supplied', () => {
      // Verifies: null is a stated absence, while an omitted expression is refused

      // Step 1: Assert null is returned as it is
      expect(validateNullableExpressionTree(null)).to.equal(null);

      // Step 2: Assert an omitted expression is refused
      expect(() => validateNullableExpressionTree(undefined)).to.throw(HTTP400, 'Expression is required');
    });

    it('should reject a supplied invalid expression', () => {
      // Verifies: a supplied value still has to match the expression-tree schema

      // Step 1: Assert an empty object is refused
      expect(() => validateNullableExpressionTree({})).to.throw(HTTP400, 'Invalid expression tree');
    });
  });

  describe('validateSearchExpressionTree', () => {
    it('should return undefined when the expression is omitted', () => {
      expect(validateSearchExpressionTree(undefined)).to.be.undefined;
    });

    it('should return a valid expression tree', () => {
      const expression: ExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 1,
            blueprint_feature_type_property_id: null,
            operator: 'Exists'
          }
        ]
      };

      expect(validateSearchExpressionTree(expression)).to.eql(expression);
    });

    it('should reject a supplied invalid expression', () => {
      expect(() => validateSearchExpressionTree(null)).to.throw(HTTP400, 'Invalid expression tree');
    });
  });
});
