import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT } from '../constants/expression';
import { ApiConflictError, ApiGeneralError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import { ExpressionTree, ExpressionTreePredicate } from '../models/expression-tree';
import { FeatureProperty } from '../models/feature-property';
import { FeaturePropertyRule } from '../models/feature-property-rule';
import { FeaturePropertyRuleRepository } from '../repositories/feature-property-rule-repository';
import { BlueprintFeatureTypePropertyService } from './blueprint-feature-type-property-service';
import { BlueprintService } from './blueprint-service';
import { ExpressionTreeService } from './expression-tree-service';
import { FeaturePropertyRuleService } from './feature-property-rule-service';
import { FeaturePropertyService } from './feature-property-service';
import { SecurityRuleService } from './security-rule-service';

chai.use(sinonChai);

const propertyId = 7;
const conditionPropertyId = 8;

const featureProperty: FeatureProperty = {
  feature_property_id: propertyId,
  feature_property_type_id: 1,
  name: 'unit',
  display_name: 'Unit',
  description: null,
  type_name: 'string',
  calculated_value: true
};

const condition = (value: string, assignmentId: number | null = null): ExpressionTreePredicate => ({
  type: 'predicate',
  feature_property_id: conditionPropertyId,
  blueprint_feature_type_property_id: assignmentId,
  operator: 'Equals',
  value
});

const allOf = (...clauses: ExpressionTree['clauses']): ExpressionTree => ({
  type: 'expression',
  operator: 'AND',
  clauses
});

const storedRule: FeaturePropertyRule = {
  feature_property_rule_id: 'rule-1',
  predicate_id: 'predicate-1',
  expression_id: 'expression-1',
  expression_result: true,
  sort: 1
};

describe('FeaturePropertyRuleService', () => {
  let service: FeaturePropertyRuleService;
  let lockStub: sinon.SinonStub;
  let getRulesStub: sinon.SinonStub;
  let withRulesStub: sinon.SinonStub;
  let withRulesUsingStub: sinon.SinonStub;
  let deleteStub: sinon.SinonStub;
  let insertStub: sinon.SinonStub;
  let getPropertyStub: sinon.SinonStub;
  let writePredicatesStub: sinon.SinonStub;
  let writeExpressionsStub: sinon.SinonStub;
  let usedPropertiesStub: sinon.SinonStub;
  let readPredicatesStub: sinon.SinonStub;
  let lockBlueprintsStub: sinon.SinonStub;
  let requiredByStub: sinon.SinonStub;

  beforeEach(() => {
    service = new FeaturePropertyRuleService(getMockDBConnection());

    // By default, a save of one or two rules that passes every check.
    lockStub = sinon.stub(FeaturePropertyRuleRepository.prototype, 'lockFeaturePropertyRules').resolves();
    getRulesStub = sinon
      .stub(FeaturePropertyRuleRepository.prototype, 'getFeaturePropertyRules')
      .resolves([storedRule]);
    withRulesStub = sinon.stub(FeaturePropertyRuleRepository.prototype, 'findFeaturePropertyIdsWithRules').resolves([]);
    withRulesUsingStub = sinon
      .stub(FeaturePropertyRuleRepository.prototype, 'findFeaturePropertyIdsWithRulesUsing')
      .resolves([]);
    deleteStub = sinon.stub(FeaturePropertyRuleRepository.prototype, 'deleteFeaturePropertyRules').resolves();
    insertStub = sinon.stub(FeaturePropertyRuleRepository.prototype, 'insertFeaturePropertyRules').resolves();
    getPropertyStub = sinon.stub(FeaturePropertyService.prototype, 'getFeatureProperty').resolves(featureProperty);
    writePredicatesStub = sinon
      .stub(ExpressionTreeService.prototype, 'writePredicates')
      .resolves(['predicate-1', 'predicate-2']);
    writeExpressionsStub = sinon
      .stub(ExpressionTreeService.prototype, 'writeExpressionTrees')
      .resolves(['expression-1', 'expression-2']);
    usedPropertiesStub = sinon
      .stub(ExpressionTreeService.prototype, 'getExpressionFeatureProperties')
      .resolves([{ expression_id: 'expression-1', feature_property_id: conditionPropertyId }]);
    readPredicatesStub = sinon
      .stub(ExpressionTreeService.prototype, 'readPredicates')
      .resolves(new Map([['predicate-1', { ...condition('elk'), feature_property_id: propertyId }]]));
    sinon
      .stub(ExpressionTreeService.prototype, 'readExpressionTrees')
      .resolves(new Map([['expression-1', allOf(condition('a'))]]));
    lockBlueprintsStub = sinon.stub(BlueprintService.prototype, 'lockBlueprintAdministration').resolves('2026-12-31');
    requiredByStub = sinon
      .stub(BlueprintFeatureTypePropertyService.prototype, 'findBlueprintsRequiringFeatureProperty')
      .resolves([]);
  });

  afterEach(() => sinon.restore());

  describe('getFeaturePropertyRules', () => {
    it('returns each rule with its value and expression', async () => {
      const result = await service.getFeaturePropertyRules(propertyId);

      expect(result).to.eql([
        {
          feature_property_rule_id: 'rule-1',
          sort: 1,
          value: 'elk',
          expression: allOf(condition('a')),
          expression_result: true
        }
      ]);
    });

    it('fails on a rule whose stored predicate does not use Equals', async () => {
      readPredicatesStub.resolves(new Map([['predicate-1', { ...condition('elk'), operator: 'NotEquals' }]]));

      try {
        await service.getFeaturePropertyRules(propertyId);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiGeneralError);
      }
    });

    it('fails on a rule whose stored predicate has no value', async () => {
      readPredicatesStub.resolves(new Map([['predicate-1', { ...condition('elk'), value: undefined }]]));

      try {
        await service.getFeaturePropertyRules(propertyId);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiGeneralError);
      }
    });
  });

  describe('getFeaturePropertyRuleList', () => {
    it('lists each security rule that uses the property once, from one lookup of all their expressions', async () => {
      // Step 1: Three security rules, the first using the property in both of its expressions
      sinon.stub(SecurityRuleService.prototype, 'getScreenableSecurityRules').resolves([
        { security_rule_id: 1, name: 'Both expressions', expression_ids: ['expression-a', 'expression-b'] },
        { security_rule_id: 2, name: 'Another property', expression_ids: ['expression-c'] },
        { security_rule_id: 3, name: 'Second expression', expression_ids: ['expression-c', 'expression-d'] }
      ]);
      usedPropertiesStub.resolves([
        { expression_id: 'expression-d', feature_property_id: propertyId },
        { expression_id: 'expression-a', feature_property_id: propertyId },
        { expression_id: 'expression-b', feature_property_id: propertyId },
        { expression_id: 'expression-c', feature_property_id: conditionPropertyId }
      ]);

      // Step 2: Read the list
      const result = await service.getFeaturePropertyRuleList(propertyId);

      // Step 3: Verify the single lookup, the security rules in the order given, and rules without a position
      expect(usedPropertiesStub).to.have.been.calledOnce;
      expect(usedPropertiesStub.firstCall.args[0]).to.have.members([
        'expression-a',
        'expression-b',
        'expression-c',
        'expression-c',
        'expression-d'
      ]);
      expect(result).to.eql({
        rules: [
          {
            feature_property_rule_id: 'rule-1',
            value: 'elk',
            expression: allOf(condition('a')),
            expression_result: true
          }
        ],
        security_rules: [
          { security_rule_id: 1, name: 'Both expressions' },
          { security_rule_id: 3, name: 'Second expression' }
        ]
      });
    });

    it('fails without reading any rules when the property does not exist or is retired', async () => {
      getPropertyStub.rejects(new ApiNotFoundError('not found'));

      try {
        await service.getFeaturePropertyRuleList(propertyId);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }

      expect(getRulesStub).to.not.have.been.called;
    });
  });

  describe('updateFeaturePropertyRuleList', () => {
    it('saves the list, then returns the saved rules without a position', async () => {
      sinon.stub(SecurityRuleService.prototype, 'getScreenableSecurityRules').resolves([]);
      const rules = [{ value: 'elk', expression: allOf(condition('a')) }];
      const replaceStub = sinon.stub(service, 'replaceFeaturePropertyRules').resolves([
        {
          feature_property_rule_id: 'rule-2',
          sort: 1,
          value: 'elk',
          expression: allOf(condition('a')),
          expression_result: true
        }
      ]);

      const result = await service.updateFeaturePropertyRuleList(propertyId, rules);

      expect(replaceStub).to.have.been.calledOnceWithExactly(propertyId, rules);
      expect(result.rules).to.eql([
        {
          feature_property_rule_id: 'rule-2',
          value: 'elk',
          expression: allOf(condition('a')),
          expression_result: true
        }
      ]);
    });
  });

  describe('assertFeaturePropertiesHaveNoRules', () => {
    it('names the properties that have rules', async () => {
      withRulesStub.resolves([{ feature_property_id: conditionPropertyId }]);

      try {
        await service.assertFeaturePropertiesHaveNoRules([propertyId, conditionPropertyId]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).errors).to.eql([{ feature_property_id: conditionPropertyId }]);
      }

      expect(withRulesStub).to.have.been.calledOnceWithExactly([propertyId, conditionPropertyId]);
    });

    it('accepts properties without rules', async () => {
      await service.assertFeaturePropertiesHaveNoRules([propertyId]);

      expect(withRulesStub).to.have.been.calledOnceWithExactly([propertyId]);
    });
  });

  describe('replaceFeaturePropertyRules', () => {
    it('takes the rules lock first and the Blueprint lock just before it reads the Blueprints, and ends the old rules only after every check', async () => {
      await service.replaceFeaturePropertyRules(propertyId, [{ value: 'elk', expression: allOf(condition('a')) }]);

      sinon.assert.callOrder(
        lockStub,
        getPropertyStub,
        writePredicatesStub,
        writeExpressionsStub,
        usedPropertiesStub,
        withRulesStub,
        withRulesUsingStub,
        lockBlueprintsStub,
        requiredByStub,
        deleteStub,
        insertStub,
        getRulesStub
      );
    });

    it('stores each value as an Equals predicate on the property, with positions from 1 and a result of true unless given', async () => {
      await service.replaceFeaturePropertyRules(propertyId, [
        { value: 'elk', expression: allOf(condition('a')) },
        { value: 'deer', expression: allOf(condition('b')), expressionResult: false }
      ]);

      const valuePredicate = {
        type: 'predicate',
        feature_property_id: propertyId,
        blueprint_feature_type_property_id: null,
        operator: 'Equals'
      };
      expect(writePredicatesStub).to.have.been.calledOnceWithExactly([
        { ...valuePredicate, value: 'elk' },
        { ...valuePredicate, value: 'deer' }
      ]);
      expect(insertStub).to.have.been.calledOnceWithExactly([
        { predicate_id: 'predicate-1', expression_id: 'expression-1', expression_result: true, sort: 1 },
        { predicate_id: 'predicate-2', expression_id: 'expression-2', expression_result: false, sort: 2 }
      ]);
    });

    it('ends the rules, stores nothing and does not make Blueprint edits wait for an empty list', async () => {
      const result = await service.replaceFeaturePropertyRules(propertyId, []);

      expect(result).to.eql([]);
      expect(deleteStub).to.have.been.calledOnceWithExactly(propertyId);
      expect(writePredicatesStub).to.not.have.been.called;
      expect(insertStub).to.not.have.been.called;
      expect(lockBlueprintsStub).to.not.have.been.called;
      expect(requiredByStub).to.not.have.been.called;
    });

    it('names the Blueprints that require the property', async () => {
      requiredByStub.resolves([{ blueprint_id: 3, name: 'Wildlife' }]);

      try {
        await service.replaceFeaturePropertyRules(propertyId, [{ value: 'elk', expression: allOf(condition('a')) }]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).errors).to.eql([{ blueprint_id: 3, name: 'Wildlife' }]);
      }

      expect(requiredByStub).to.have.been.calledOnceWithExactly(propertyId);
    });

    it('counts conditions and nested groups across all the rules, and accepts a list that is exactly at the limit', async () => {
      // The second rule adds three: a condition, a nested group, and the condition in that group.
      const rules = [
        { value: 'elk', expression: allOf(...Array(FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT - 3).fill(condition('a'))) },
        { value: 'moose', expression: allOf(condition('b'), allOf(condition('c'))) }
      ];

      await service.replaceFeaturePropertyRules(propertyId, rules);
      expect(insertStub).to.have.been.calledOnce;

      rules[0].expression.clauses.push(condition('a'));

      try {
        await service.replaceFeaturePropertyRules(propertyId, rules);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.include(String(FEATURE_PROPERTY_RULES_MAX_CLAUSE_COUNT));
      }

      // Refused before it waits for the lock or stores anything.
      expect(lockStub).to.have.been.calledOnce;
      expect(writePredicatesStub).to.have.been.calledOnce;
      expect(insertStub).to.have.been.calledOnce;
    });

    const refusals: {
      name: string;
      arrange: () => void;
      expression?: ExpressionTree;
      error: typeof ApiConflictError | typeof ApiNotFoundError | typeof ApiValidationError;
    }[] = [
      {
        name: 'the property does not exist or is retired',
        arrange: () => getPropertyStub.rejects(new ApiNotFoundError('not found')),
        error: ApiNotFoundError
      },
      {
        name: 'the property is not calculated',
        arrange: () => getPropertyStub.resolves({ ...featureProperty, calculated_value: false }),
        error: ApiValidationError
      },
      {
        name: 'the property type is not supported',
        arrange: () => getPropertyStub.resolves({ ...featureProperty, type_name: 'datetime' }),
        error: ApiValidationError
      },
      {
        name: 'a nested condition is limited to one Blueprint assignment',
        arrange: () => undefined,
        expression: allOf(condition('a'), { ...allOf(condition('b', 42)), operator: 'OR' }),
        error: ApiValidationError
      },
      {
        name: 'a value is invalid',
        arrange: () => writePredicatesStub.rejects(new ApiValidationError('invalid value')),
        error: ApiValidationError
      },
      {
        name: 'an expression is invalid',
        arrange: () => writeExpressionsStub.rejects(new ApiValidationError('invalid expression')),
        error: ApiValidationError
      },
      {
        name: 'an expression uses a property that does not exist',
        arrange: () => writeExpressionsStub.rejects(new ApiNotFoundError('metadata not found')),
        error: ApiValidationError
      },
      {
        name: 'an expression uses the property itself',
        arrange: () =>
          usedPropertiesStub.resolves([{ expression_id: 'expression-1', feature_property_id: propertyId }]),
        error: ApiValidationError
      },
      {
        name: 'an expression uses a property that has rules',
        arrange: () => withRulesStub.resolves([{ feature_property_id: conditionPropertyId }]),
        error: ApiValidationError
      },
      {
        name: 'the rules of another property use this one',
        arrange: () => withRulesUsingStub.resolves([{ feature_property_id: 9 }]),
        error: ApiValidationError
      },
      {
        name: 'a Blueprint requires the property',
        arrange: () => requiredByStub.resolves([{ blueprint_id: 3, name: 'Wildlife' }]),
        error: ApiConflictError
      }
    ];

    for (const { name, arrange, expression, error: expectedError } of refusals) {
      it(`refuses the list and leaves the earlier rules when ${name}`, async () => {
        arrange();

        try {
          await service.replaceFeaturePropertyRules(propertyId, [
            { value: 'elk', expression: expression ?? allOf(condition('a')) }
          ]);
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(expectedError);
        }

        expect(deleteStub).to.not.have.been.called;
        expect(insertStub).to.not.have.been.called;
      });
    }
  });
});
