import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiGeneralError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import { ExpressionTree, ExpressionTreePredicate } from '../models/expression-tree';
import { FeatureProperty } from '../models/feature-property';
import { FeaturePropertyRule } from '../models/feature-property-rule';
import { FeaturePropertyRuleRepository } from '../repositories/feature-property-rule-repository';
import { ExpressionTreeService } from './expression-tree-service';
import { FeaturePropertyRuleService } from './feature-property-rule-service';
import { FeaturePropertyService } from './feature-property-service';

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

  describe('replaceFeaturePropertyRules', () => {
    it('takes the lock before anything else, and ends the old rules only after every check', async () => {
      await service.replaceFeaturePropertyRules(propertyId, [{ value: 'elk', expression: allOf(condition('a')) }]);

      sinon.assert.callOrder(
        lockStub,
        getPropertyStub,
        writePredicatesStub,
        writeExpressionsStub,
        usedPropertiesStub,
        withRulesStub,
        withRulesUsingStub,
        deleteStub,
        insertStub,
        getRulesStub
      );
    });

    it('stores each value as an Equals predicate on the property, with positions from 1 and a result of true unless given', async () => {
      await service.replaceFeaturePropertyRules(propertyId, [
        { value: 'elk', expression: allOf(condition('a')) },
        { value: 'deer', expression: allOf(condition('b')), expression_result: false }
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

    it('ends the rules and stores nothing for an empty list', async () => {
      const result = await service.replaceFeaturePropertyRules(propertyId, []);

      expect(result).to.eql([]);
      expect(deleteStub).to.have.been.calledOnceWithExactly(propertyId);
      expect(writePredicatesStub).to.not.have.been.called;
      expect(insertStub).to.not.have.been.called;
    });

    const refusals: {
      name: string;
      arrange: () => void;
      expression?: ExpressionTree;
      error: typeof ApiNotFoundError | typeof ApiValidationError;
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
