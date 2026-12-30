import chai, { expect } from 'chai';
import { describe } from 'mocha';
import OpenAPIRequestValidator from 'openapi-request-validator';
import { OpenAPIV3 } from 'openapi-types';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../../__mocks__/db';
import * as db from '../../../../../database/db';
import { HTTP400 } from '../../../../../errors/http-error';
import { ExpressionTree } from '../../../../../models/expression-tree';
import { SecurityRuleDetail } from '../../../../../models/security-rule';
import { SecurityRuleService } from '../../../../../services/security-rule-service';
import { deleteSecurityReason, getSecurityReason, PUT, updateSecurityReason } from './index';

chai.use(sinonChai);

describe('administrative/security/reasons/{securityRuleId}', () => {
  afterEach(() => {
    sinon.restore();
  });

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

  const mockReason: SecurityRuleDetail = {
    security_rule_id: 1,
    security_category_id: 2,
    name: 'Research',
    description: 'Research reason',
    is_active: true,
    expression_id: '2b7d1f7c-5d0f-4a46-a2c9-6f1f3a5d8e10',
    expression,
    revision_count: 3
  };

  describe('GET/getSecurityReason', () => {
    it('returns 200 with reason details', async () => {
      const mockDBConnection = getMockDBConnection();
      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);
      sinon.stub(SecurityRuleService.prototype, 'getSecurityRule').resolves(mockReason);

      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { securityRuleId: '1' };

      await getSecurityReason()(mockReq, mockRes, mockNext);

      expect(mockRes.statusValue).to.equal(200);
      expect(mockRes.jsonValue).to.eql(mockReason);
    });
  });

  describe('PUT/updateSecurityReason', () => {
    it('returns 200 with updated reason', async () => {
      // Verifies: the handler passes the expression and revision on with the other fields

      // Step 1: Stub the connection and the service
      const updatedReason = { ...mockReason, name: 'Updated' };
      const mockDBConnection = getMockDBConnection();
      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);
      sinon.stub(SecurityRuleService.prototype, 'updateSecurityRule').resolves(updatedReason);

      // Step 2: Send an update
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { securityRuleId: '1' };
      mockReq.body = {
        name: 'Updated',
        description: 'Research reason',
        security_category_id: 2,
        is_active: false,
        expression,
        revision_count: 3
      };

      await updateSecurityReason()(mockReq, mockRes, mockNext);

      // Step 3: Assert the service got every field and the updated rule is returned
      expect(SecurityRuleService.prototype.updateSecurityRule).to.have.been.calledOnceWith(1, {
        name: 'Updated',
        description: 'Research reason',
        security_category_id: 2,
        is_active: false,
        expression,
        revision_count: 3
      });
      expect(mockRes.statusValue).to.equal(200);
      expect(mockRes.jsonValue).to.eql(updatedReason);
    });

    it('refuses a body with no expression instead of removing the stored one', async () => {
      // Verifies: only an explicit null removes a rule's expression, even if the request schema did not catch the omission

      // Step 1: Stub the connection and the service
      sinon.stub(db.dbDependencies, 'getDBConnection').returns(getMockDBConnection());
      const updateStub = sinon.stub(SecurityRuleService.prototype, 'updateSecurityRule').resolves(mockReason);

      // Step 2: Send an update that leaves the expression out
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { securityRuleId: '1' };
      mockReq.body = {
        name: 'Updated',
        description: 'Research reason',
        security_category_id: 2,
        is_active: false,
        revision_count: 3
      };
      let thrown: unknown;
      try {
        await updateSecurityReason()(mockReq, mockRes, mockNext);
      } catch (error) {
        thrown = error;
      }

      // Step 3: Assert it was refused and nothing was updated
      expect(thrown).to.be.instanceOf(HTTP400);
      expect(updateStub).not.to.have.been.called;
    });

    it('refuses a body with a field the request does not have', () => {
      // Verifies: a misspelled field is reported instead of ignored, which for the expression would save an unsecured rule

      // Step 1: Build the request validator the API runs from the endpoint's own schema
      const { requestBody } = PUT.apiDoc as OpenAPIV3.OperationObject;
      const validator = new OpenAPIRequestValidator({ requestBody: requestBody as OpenAPIV3.RequestBodyObject });
      const validate = (body: object) =>
        validator.validateRequest({ headers: { 'content-type': 'application/json' }, body });
      const body = {
        name: 'Updated',
        description: 'Research reason',
        security_category_id: 2,
        is_active: false,
        expression,
        revision_count: 3
      };

      // Step 2: Assert the known fields pass and a misspelled one is a 400
      expect(validate(body)).to.equal(undefined);
      expect(validate({ ...body, expresion: expression }).status).to.equal(400);
    });
  });

  describe('DELETE/deleteSecurityReason', () => {
    it('returns 200 when reason is deleted', async () => {
      const mockDBConnection = getMockDBConnection();
      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);
      sinon.stub(SecurityRuleService.prototype, 'deleteSecurityRule').resolves();

      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { securityRuleId: '1' };

      await deleteSecurityReason()(mockReq, mockRes, mockNext);

      expect(SecurityRuleService.prototype.deleteSecurityRule).to.have.been.calledOnceWith(1);
      expect(mockRes.statusValue).to.equal(200);
      expect(mockRes.jsonValue.message).to.equal('Security reason deleted successfully');
    });
  });
});
