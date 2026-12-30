import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiConflictError, ApiValidationError } from '../errors/api-error';
import { ExpressionTree } from '../models/expression-tree';
import { SecurityRule, SecurityRuleAndCategory } from '../models/security-rule';
import { SecurityCategoryRepository } from '../repositories/security-category-repository';
import { SecurityRuleRepository } from '../repositories/security-rule-repository';
import { ExpressionTreeService } from './expression-tree-service';
import { SecurityRuleService } from './security-rule-service';

chai.use(sinonChai);

const EXPRESSION_ID = '2b7d1f7c-5d0f-4a46-a2c9-6f1f3a5d8e10';

const expression: ExpressionTree = {
  type: 'expression',
  operator: 'AND',
  clauses: [
    {
      type: 'predicate',
      feature_property_id: 101,
      blueprint_feature_type_property_id: null,
      operator: 'Equals',
      value: 'owl'
    }
  ]
};

const mockCategory = { security_category_id: 2, name: 'Health', description: 'Health category' };

/**
 * Build a security rule row that has an expression, unless overridden.
 *
 * @param {Partial<SecurityRule>} [overrides] Fields to replace.
 * @returns {SecurityRule} The row.
 */
function securityRule(overrides: Partial<SecurityRule> = {}): SecurityRule {
  return {
    security_rule_id: 1,
    security_category_id: 2,
    name: 'rule-a',
    description: 'desc',
    is_active: true,
    expression_id: EXPRESSION_ID,
    revision_count: 0,
    ...overrides
  };
}

/**
 * Build a rule and category row as the assignment-validation lookup returns it, current unless overridden.
 *
 * @param {number} securityRuleId Rule identifier.
 * @param {Partial<SecurityRuleAndCategory>} [overrides] Fields to replace, such as an end date.
 * @returns {SecurityRuleAndCategory} The row.
 */
function ruleAndCategory(
  securityRuleId: number,
  overrides: Partial<SecurityRuleAndCategory> = {}
): SecurityRuleAndCategory {
  return {
    security_rule_id: securityRuleId,
    policy_id: null,
    name: `Rule ${securityRuleId}`,
    description: null,
    is_active: true,
    record_effective_date: '2026-01-01',
    record_end_date: null,
    security_category_id: 1,
    category_name: 'Category',
    category_description: null,
    category_record_effective_date: '2026-01-01',
    category_record_end_date: null,
    ...overrides
  };
}

/**
 * Assert that validating the requested rules rejects them as unavailable.
 *
 * @param {SecurityRuleService} service Service under test.
 * @param {number[]} securityRuleIds Rules requested for assignment.
 * @returns {Promise<void>} Resolves once the rejection has been checked.
 */
async function expectRulesUnavailable(service: SecurityRuleService, securityRuleIds: number[]): Promise<void> {
  try {
    await service.assertSecurityRulesValid(securityRuleIds);
    expect.fail('Expected the rules to be rejected');
  } catch (error) {
    expect(error).to.be.instanceOf(ApiValidationError);
    expect((error as ApiValidationError).message).to.equal('One or more security rules are unavailable.');
  }
}

describe('SecurityRuleService', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('getScreenableSecurityRules', () => {
    it('delegates to SecurityRuleRepository.getScreenableSecurityRules', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new SecurityRuleService(mockDBConnection);

      const mockRules = [
        {
          security_rule_id: 1,
          name: 'Victoria Rule',
          expression_id: '2b7d1f7c-5d0f-4a46-a2c9-6f1f3a5d8e10'
        }
      ];

      const stub = sinon.stub(SecurityRuleRepository.prototype, 'getScreenableSecurityRules').resolves(mockRules);

      const result = await service.getScreenableSecurityRules();

      expect(stub).to.have.been.calledOnce;
      expect(result).to.eql(mockRules);
    });
  });

  describe('getSecurityRule', () => {
    it('returns the rule with its expression tree', async () => {
      // Verifies: the stored expression id is resolved into the tree the caller edits

      // Step 1: Stub a rule that has an expression
      const service = new SecurityRuleService(getMockDBConnection());
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(securityRule());
      const readStub = sinon.stub(ExpressionTreeService.prototype, 'readExpressionTree').resolves(expression);

      // Step 2: Get the rule
      const result = await service.getSecurityRule(1);

      // Step 3: Assert its own expression was read and returned
      expect(readStub).to.have.been.calledOnceWith(EXPRESSION_ID);
      expect(result).to.eql({ ...securityRule(), expression });
    });

    it('returns a null expression without reading a tree when the rule has none', async () => {
      // Verifies: a rule applied only by hand is returned without a read that would fail

      // Step 1: Stub a rule that has no expression
      const service = new SecurityRuleService(getMockDBConnection());
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(securityRule({ expression_id: null }));
      const readStub = sinon.stub(ExpressionTreeService.prototype, 'readExpressionTree');

      // Step 2: Get the rule
      const result = await service.getSecurityRule(1);

      // Step 3: Assert nothing was read and the expression is null
      expect(readStub).not.to.have.been.called;
      expect(result).to.eql({ ...securityRule({ expression_id: null }), expression: null });
    });
  });

  describe('createSecurityRule', () => {
    const request = { name: 'rule-a', description: 'desc', security_category_id: 2, is_active: true };

    it('validates the category, stores the expression and inserts the rule with its id', async () => {
      // Verifies: a new rule is saved with the expression it was given

      // Step 1: Stub the category, the expression write and the insert
      const service = new SecurityRuleService(getMockDBConnection());
      const getCategoryStub = sinon
        .stub(SecurityCategoryRepository.prototype, 'getSecurityCategory')
        .resolves(mockCategory);
      const writeStub = sinon
        .stub(ExpressionTreeService.prototype, 'writeExpressionTree')
        .resolves({ expression_id: EXPRESSION_ID });
      const insertStub = sinon.stub(SecurityRuleRepository.prototype, 'insertSecurityRule').resolves(securityRule());
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(securityRule());
      sinon.stub(ExpressionTreeService.prototype, 'readExpressionTree').resolves(expression);

      // Step 2: Create the rule
      const result = await service.createSecurityRule({ ...request, expression });

      // Step 3: Assert the category was checked and the rule holds the written expression
      expect(getCategoryStub).to.have.been.calledOnceWith(2);
      expect(writeStub).to.have.been.calledOnceWith(expression);
      expect(insertStub).to.have.been.calledOnceWith({ ...request, expression_id: EXPRESSION_ID });
      expect(result).to.eql({ ...securityRule(), expression });
    });

    for (const { description, body } of [
      { description: 'omitted', body: request },
      { description: 'null', body: { ...request, expression: null } }
    ]) {
      it(`inserts a rule with no expression when it is ${description}`, async () => {
        // Verifies: an expression is optional when creating a rule

        // Step 1: Stub the category and the insert
        const service = new SecurityRuleService(getMockDBConnection());
        const withoutExpression = securityRule({ expression_id: null });
        sinon.stub(SecurityCategoryRepository.prototype, 'getSecurityCategory').resolves(mockCategory);
        const writeStub = sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree');
        const insertStub = sinon
          .stub(SecurityRuleRepository.prototype, 'insertSecurityRule')
          .resolves(withoutExpression);
        sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(withoutExpression);

        // Step 2: Create the rule without an expression
        const result = await service.createSecurityRule(body);

        // Step 3: Assert no expression was written
        expect(writeStub).not.to.have.been.called;
        expect(insertStub).to.have.been.calledOnceWith({ ...request, expression_id: null });
        expect(result.expression).to.equal(null);
      });
    }

    it('throws when the referenced category does not exist', async () => {
      // Verifies: a refused rule leaves no expression or rule behind

      // Step 1: Stub a category lookup that fails
      const service = new SecurityRuleService(getMockDBConnection());
      sinon
        .stub(SecurityCategoryRepository.prototype, 'getSecurityCategory')
        .rejects(new Error('Security category not found'));
      const writeStub = sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree');
      const insertStub = sinon.stub(SecurityRuleRepository.prototype, 'insertSecurityRule').resolves();

      // Step 2: Assert the error is passed on and nothing was written
      try {
        await service.createSecurityRule({ ...request, security_category_id: 999, expression });
        expect.fail();
      } catch (error) {
        expect((error as Error).message).to.equal('Security category not found');
        expect(writeStub).not.to.have.been.called;
        expect(insertStub).not.to.have.been.called;
      }
    });
  });

  describe('updateSecurityRule', () => {
    const request = {
      name: 'updated',
      description: 'desc',
      security_category_id: 2,
      is_active: true,
      revision_count: 3
    };

    it('stores the expression, updates the rule at the given revision and returns the refreshed rule', async () => {
      // Verifies: the revision the caller loaded goes with the update, so a stale save can be refused

      // Step 1: Stub the category, the expression write and the update
      const service = new SecurityRuleService(getMockDBConnection());
      const refreshed = securityRule({ name: 'updated', revision_count: 4 });
      const getCategoryStub = sinon
        .stub(SecurityCategoryRepository.prototype, 'getSecurityCategory')
        .resolves(mockCategory);
      const writeStub = sinon
        .stub(ExpressionTreeService.prototype, 'writeExpressionTree')
        .resolves({ expression_id: EXPRESSION_ID });
      const updateStub = sinon.stub(SecurityRuleRepository.prototype, 'updateSecurityRule').resolves();
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(refreshed);
      sinon
        .stub(ExpressionTreeService.prototype, 'readExpressionTree')
        .onFirstCall()
        .resolves({ ...expression, operator: 'OR' })
        .onSecondCall()
        .resolves(expression);

      // Step 2: Update the rule
      const result = await service.updateSecurityRule(1, { ...request, expression });

      // Step 3: Assert the update carries the expression and revision, and the refreshed rule is returned
      expect(getCategoryStub).to.have.been.calledOnceWith(2);
      expect(writeStub).to.have.been.calledOnceWith(expression);
      expect(updateStub).to.have.been.calledOnceWith(1, { ...request, expression_id: EXPRESSION_ID });
      expect(result).to.eql({ ...refreshed, expression });
    });

    it('clears the expression when it is null', async () => {
      // Verifies: an explicit null removes the expression

      // Step 1: Stub the category and the update
      const service = new SecurityRuleService(getMockDBConnection());
      sinon.stub(SecurityCategoryRepository.prototype, 'getSecurityCategory').resolves(mockCategory);
      const writeStub = sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree');
      const updateStub = sinon.stub(SecurityRuleRepository.prototype, 'updateSecurityRule').resolves();
      sinon
        .stub(SecurityRuleRepository.prototype, 'getSecurityRule')
        .onFirstCall()
        .resolves(securityRule())
        .onSecondCall()
        .resolves(securityRule({ expression_id: null }));
      sinon.stub(ExpressionTreeService.prototype, 'readExpressionTree').resolves(expression);

      // Step 2: Update the rule with a null expression
      const result = await service.updateSecurityRule(1, { ...request, expression: null });

      // Step 3: Assert the rule was updated to hold no expression
      expect(writeStub).not.to.have.been.called;
      expect(updateStub).to.have.been.calledOnceWith(1, { ...request, expression_id: null });
      expect(result.expression).to.equal(null);
    });

    it('keeps an unchanged expression without checking it again', async () => {
      // Verifies: a rule whose stored expression would now be refused can still be renamed or switched off

      // Step 1: Stub a rule whose expression can no longer be written
      const service = new SecurityRuleService(getMockDBConnection());
      sinon.stub(SecurityCategoryRepository.prototype, 'getSecurityCategory').resolves(mockCategory);
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(securityRule());
      sinon.stub(ExpressionTreeService.prototype, 'readExpressionTree').resolves(expression);
      const writeStub = sinon
        .stub(ExpressionTreeService.prototype, 'writeExpressionTree')
        .rejects(new ApiValidationError('Taxon not found'));
      const updateStub = sinon.stub(SecurityRuleRepository.prototype, 'updateSecurityRule').resolves();

      // Step 2: Switch the rule off, sending its expression back as it was read
      const { is_active, ...fields } = request;
      await service.updateSecurityRule(1, {
        ...fields,
        is_active: !is_active,
        expression: JSON.parse(JSON.stringify(expression))
      });

      // Step 3: Assert the rule kept its stored expression
      expect(writeStub).not.to.have.been.called;
      expect(updateStub).to.have.been.calledOnceWith(1, { ...fields, is_active: false, expression_id: EXPRESSION_ID });
    });

    it('renames an inactive rule without checking its unchanged expression', async () => {
      // Verifies: a rule that stays off can be renamed although its stored expression would now be refused

      // Step 1: Stub an inactive rule whose expression can no longer be written
      const service = new SecurityRuleService(getMockDBConnection());
      sinon.stub(SecurityCategoryRepository.prototype, 'getSecurityCategory').resolves(mockCategory);
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(securityRule({ is_active: false }));
      sinon.stub(ExpressionTreeService.prototype, 'readExpressionTree').resolves(expression);
      const writeStub = sinon
        .stub(ExpressionTreeService.prototype, 'writeExpressionTree')
        .rejects(new ApiValidationError('Taxon not found'));
      const updateStub = sinon.stub(SecurityRuleRepository.prototype, 'updateSecurityRule').resolves();

      // Step 2: Rename the rule and leave it off
      const inactiveRequest = { ...request, name: 'Renamed', is_active: false };
      await service.updateSecurityRule(1, { ...inactiveRequest, expression });

      // Step 3: Assert the rule kept its stored expression
      expect(writeStub).not.to.have.been.called;
      expect(updateStub).to.have.been.calledOnceWith(1, { ...inactiveRequest, expression_id: EXPRESSION_ID });
    });

    it('checks an unchanged expression when the rule is switched on', async () => {
      // Verifies: a rule that would stop screening for every upload cannot be switched on

      // Step 1: Stub an inactive rule whose expression can no longer be written
      const service = new SecurityRuleService(getMockDBConnection());
      sinon.stub(SecurityCategoryRepository.prototype, 'getSecurityCategory').resolves(mockCategory);
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRule').resolves(securityRule({ is_active: false }));
      sinon.stub(ExpressionTreeService.prototype, 'readExpressionTree').resolves(expression);
      const refusal = new ApiValidationError('Taxon not found');
      sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree').rejects(refusal);
      const updateStub = sinon.stub(SecurityRuleRepository.prototype, 'updateSecurityRule').resolves();

      // Step 2: Switch the rule on and keep what is thrown
      let thrown: unknown;
      try {
        await service.updateSecurityRule(1, { ...request, expression });
      } catch (error) {
        thrown = error;
      }

      // Step 3: Assert it was refused and nothing was updated
      expect(thrown).to.equal(refusal);
      expect(updateStub).not.to.have.been.called;
    });
  });

  describe('assertSecurityRulesValid', () => {
    it('resolves without a query when no rule is requested', async () => {
      const service = new SecurityRuleService(getMockDBConnection());
      const lookup = sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRulesWithCategory');

      await service.assertSecurityRulesValid([]);

      expect(lookup).not.to.have.been.called;
    });

    it('reads every requested rule in one query and resolves when each rule and category is current', async () => {
      const service = new SecurityRuleService(getMockDBConnection());
      const lookup = sinon
        .stub(SecurityRuleRepository.prototype, 'getSecurityRulesWithCategory')
        .resolves([ruleAndCategory(1), ruleAndCategory(2)]);

      await service.assertSecurityRulesValid([1, 2, 1]);

      expect(lookup).to.have.been.calledOnceWithExactly([1, 2]);
    });

    it('rejects a request that includes a rule that does not exist', async () => {
      const service = new SecurityRuleService(getMockDBConnection());
      sinon.stub(SecurityRuleRepository.prototype, 'getSecurityRulesWithCategory').resolves([ruleAndCategory(1)]);

      await expectRulesUnavailable(service, [1, 2]);
    });

    it('rejects a rule that has ended', async () => {
      const service = new SecurityRuleService(getMockDBConnection());
      sinon
        .stub(SecurityRuleRepository.prototype, 'getSecurityRulesWithCategory')
        .resolves([ruleAndCategory(1), ruleAndCategory(2, { record_end_date: '2026-02-01' })]);

      await expectRulesUnavailable(service, [1, 2]);
    });

    it('rejects a rule whose category has ended', async () => {
      const service = new SecurityRuleService(getMockDBConnection());
      sinon
        .stub(SecurityRuleRepository.prototype, 'getSecurityRulesWithCategory')
        .resolves([ruleAndCategory(1, { category_record_end_date: '2026-02-01' })]);

      await expectRulesUnavailable(service, [1]);
    });
  });

  describe('assertSecurityRuleIsUnused', () => {
    it('resolves without error when count is 0', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new SecurityRuleService(mockDBConnection);

      const countStub = sinon.stub(SecurityRuleRepository.prototype, 'getActiveAppliedFeatureCount').resolves(0);

      const result = await service.assertSecurityRuleIsUnused(1);

      expect(countStub).to.have.been.calledOnceWith(1);
      expect(result).to.be.undefined;
    });

    it('throws ApiConflictError when count > 0', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new SecurityRuleService(mockDBConnection);

      sinon.stub(SecurityRuleRepository.prototype, 'getActiveAppliedFeatureCount').resolves(3);

      try {
        await service.assertSecurityRuleIsUnused(1);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal(
          'Cannot delete a security rule that is still applied to one or more features'
        );
      }
    });
  });

  describe('deleteSecurityRule', () => {
    it('deletes the rule when it has no active applications', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new SecurityRuleService(mockDBConnection);

      const countStub = sinon.stub(SecurityRuleRepository.prototype, 'getActiveAppliedFeatureCount').resolves(0);
      const deleteStub = sinon.stub(SecurityRuleRepository.prototype, 'deleteSecurityRule').resolves();

      await service.deleteSecurityRule(1);

      expect(countStub).to.have.been.calledOnceWith(1);
      expect(deleteStub).to.have.been.calledOnceWith(1);
    });

    it('throws ApiConflictError and does not delete when active applications exist', async () => {
      const mockDBConnection = getMockDBConnection();
      const service = new SecurityRuleService(mockDBConnection);

      sinon.stub(SecurityRuleRepository.prototype, 'getActiveAppliedFeatureCount').resolves(2);
      const deleteStub = sinon.stub(SecurityRuleRepository.prototype, 'deleteSecurityRule').resolves();

      try {
        await service.deleteSecurityRule(1);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect(deleteStub).to.not.have.been.called;
      }
    });
  });
});
