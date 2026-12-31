import { expect } from 'chai';
import sinon from 'sinon';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../../__mocks__/db';
import { getOperationHandler } from '../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { dbDependencies } from '../../../../../database/db';
import { ensureHTTPError } from '../../../../../errors/http-error';
import { authorizationDependencies } from '../../../../../request-handlers/security/authorization';
import { FeaturePropertyRuleService } from '../../../../../services/feature-property-rule-service';
import { GET, PUT, updateFeaturePropertyRuleList } from './index';

const operations = { GET, PUT };

describe('paths/administrative/feature-properties/{featurePropertyId}/rules', () => {
  afterEach(() => sinon.restore());

  Object.entries(operations).forEach(([name, operation]) => {
    it(`AC11 ${name} answers 403 without the system administrator role, the only role it accepts`, async () => {
      // Verifies: the operation's authorization step refuses the request, and names no other way in

      // Step 1: Refuse authorization
      const authorize = sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      // Step 2: Run the authorization step
      let thrown: unknown;
      try {
        await getOperationHandler(operation, 0)(mockReq, mockRes, mockNext);
      } catch (error) {
        thrown = error;
      }

      // Step 3: Verify the refusal, that the handler is never reached, and the scheme
      expect(thrown, 'the request should be refused').to.not.be.undefined;
      expect(ensureHTTPError(thrown).status).to.equal(403);
      sinon.assert.notCalled(mockNext);
      expect(authorize.firstCall.args[0].authorization_scheme).to.deep.equal({
        and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN], discriminator: 'SystemRole' }]
      });
    });
  });

  describe('updateFeaturePropertyRuleList', () => {
    const condition = {
      type: 'predicate',
      feature_property_id: 8,
      blueprint_feature_type_property_id: null,
      operator: 'Exists'
    };
    const group = (...clauses: object[]) => ({ type: 'expression', operator: 'AND', clauses });

    it('saves only the declared fields of each rule, in order, for the property in the route', async () => {
      // Step 1: Send two rules, one with a field the API does not know
      sinon.stub(dbDependencies, 'getDBConnection').returns(getMockDBConnection());
      const saved = { rules: [], security_rules: [] };
      const updateStub = sinon
        .stub(FeaturePropertyRuleService.prototype, 'updateFeaturePropertyRuleList')
        .resolves(saved);
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { featurePropertyId: '7' };
      mockReq.body = {
        rules: [
          { value: 'elk', expression: group(condition), expressionResult: false, unknownField: true },
          { value: 'deer', expression: group(condition) }
        ]
      };

      // Step 2: Save them
      await updateFeaturePropertyRuleList()(mockReq, mockRes, mockNext);

      // Step 3: Verify what reaches the service
      sinon.assert.calledOnce(updateStub);
      expect(updateStub.firstCall.args).to.eql([
        7,
        [
          { value: 'elk', expression: group(condition), expressionResult: false },
          { value: 'deer', expression: group(condition), expressionResult: undefined }
        ]
      ]);
      expect(mockRes.statusValue).to.equal(200);
    });

    it('answers 400 and saves nothing when a later rule has an empty group below the levels the schema checks', async () => {
      // Step 1: Send a valid rule, then one with an empty group three levels down
      sinon.stub(dbDependencies, 'getDBConnection').returns(getMockDBConnection());
      const updateStub = sinon.stub(FeaturePropertyRuleService.prototype, 'updateFeaturePropertyRuleList');
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { featurePropertyId: '7' };
      mockReq.body = {
        rules: [
          { value: 'elk', expression: group(condition) },
          { value: 'deer', expression: group(group(group(group()))) }
        ]
      };

      // Step 2: Verify the refusal
      let thrown: unknown;
      try {
        await updateFeaturePropertyRuleList()(mockReq, mockRes, mockNext);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, 'the request should be refused').to.not.be.undefined;
      expect(ensureHTTPError(thrown).status).to.equal(400);
      sinon.assert.notCalled(updateStub);
    });
  });
});
