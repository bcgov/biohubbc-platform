import chai, { expect } from 'chai';
import { describe } from 'mocha';
import OpenAPIRequestValidator from 'openapi-request-validator';
import { OpenAPIV3 } from 'openapi-types';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { createSecurityReason, getSecurityReasons, POST } from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../__mocks__/db';
import * as db from '../../../../database/db';
import { ApiError } from '../../../../errors/api-error';
import { ExpressionTree } from '../../../../models/expression-tree';
import { SecurityRuleDetail } from '../../../../models/security-rule';
import { SecurityRuleService } from '../../../../services/security-rule-service';

import { makePaginationOptionsFromRequest } from '../../../../utils/pagination';

chai.use(sinonChai);

describe('administrative/security/reasons', () => {
  afterEach(() => {
    sinon.restore();
  });

  const mockReasons = [
    {
      security_reason_id: 'c3d4e5f6-a7b8-9012-cdef-123456789012',
      reason: 'Research purposes',
      feature_count: 3
    }
  ];

  describe('GET/getSecurityReasons', () => {
    it('throws error if DB connection fails to open', async () => {
      const mockDBConnection = getMockDBConnection({
        commit: sinon.stub(),
        rollback: sinon.stub(),
        release: sinon.stub()
      });

      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);
      sinon.stub(mockDBConnection, 'open').rejects(new Error('DB open failed'));

      const requestHandler = getSecurityReasons();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      try {
        await requestHandler(mockReq, mockRes, mockNext);
        expect.fail('Expected handler to throw');
      } catch (error) {
        expect((error as ApiError).message).to.equal('DB open failed');
        expect(mockDBConnection.rollback).to.have.been.calledOnce;
        expect(mockDBConnection.release).to.have.been.calledOnce;
      }
    });

    it('calls SecurityService methods with default pagination and returns 200', async () => {
      const mockDBConnection = getMockDBConnection({
        commit: sinon.stub(),
        rollback: sinon.stub(),
        release: sinon.stub()
      });

      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);

      const withFeatureCountStub = sinon
        .stub(SecurityRuleService.prototype, 'getSecurityRulesWithFeatureCount')
        .resolves(mockReasons as any);

      const countStub = sinon.stub(SecurityRuleService.prototype, 'getSecurityRulesCount').resolves(1 as any);

      const requestHandler = getSecurityReasons();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      mockReq.query = {};

      const expectedPagination = makePaginationOptionsFromRequest(mockReq);

      await requestHandler(mockReq, mockRes, mockNext);

      expect(withFeatureCountStub).to.have.been.calledOnceWith(
        { search: undefined, security_category_id: undefined },
        expectedPagination
      );
      expect(countStub).to.have.been.calledOnceWith({ search: undefined, security_category_id: undefined });
      expect(mockDBConnection.commit).to.have.been.calledOnce;
      expect(mockDBConnection.release).to.have.been.calledOnce;

      expect(mockRes.statusValue).to.equal(200);
      expect(mockRes.jsonValue.reasons).to.eql(mockReasons);
      expect(mockRes.jsonValue.pagination.total).to.equal(1);
    });

    it('parses search query param and passes it to service', async () => {
      const mockDBConnection = getMockDBConnection({
        commit: sinon.stub(),
        rollback: sinon.stub(),
        release: sinon.stub()
      });

      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);

      const withFeatureCountStub = sinon
        .stub(SecurityRuleService.prototype, 'getSecurityRulesWithFeatureCount')
        .resolves(mockReasons as any);
      sinon.stub(SecurityRuleService.prototype, 'getSecurityRulesCount').resolves(2 as any);

      const requestHandler = getSecurityReasons();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      mockReq.query = { search: 'diabetes' };

      const expectedPagination = makePaginationOptionsFromRequest(mockReq);

      await requestHandler(mockReq, mockRes, mockNext);

      expect(withFeatureCountStub).to.have.been.calledOnceWith(
        { search: 'diabetes', security_category_id: undefined },
        expectedPagination
      );
      expect(mockRes.statusValue).to.equal(200);
    });

    it('parses security_category_id query param and limits both the list and the count to it', async () => {
      const mockDBConnection = getMockDBConnection({
        commit: sinon.stub(),
        rollback: sinon.stub(),
        release: sinon.stub()
      });

      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);

      const withFeatureCountStub = sinon
        .stub(SecurityRuleService.prototype, 'getSecurityRulesWithFeatureCount')
        .resolves(mockReasons as any);
      const countStub = sinon.stub(SecurityRuleService.prototype, 'getSecurityRulesCount').resolves(1 as any);

      const requestHandler = getSecurityReasons();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      mockReq.query = { security_category_id: '2' };

      const expectedPagination = makePaginationOptionsFromRequest(mockReq);

      await requestHandler(mockReq, mockRes, mockNext);

      expect(withFeatureCountStub).to.have.been.calledOnceWith(
        { search: undefined, security_category_id: 2 },
        expectedPagination
      );
      expect(countStub).to.have.been.calledOnceWith({ search: undefined, security_category_id: 2 });
      expect(mockRes.statusValue).to.equal(200);
    });

    it('rolls back and rethrows if service throws', async () => {
      const mockDBConnection = getMockDBConnection({
        commit: sinon.stub(),
        rollback: sinon.stub(),
        release: sinon.stub()
      });

      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);
      sinon.stub(SecurityRuleService.prototype, 'getSecurityRulesWithFeatureCount').rejects(new Error('Service error'));

      const requestHandler = getSecurityReasons();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      try {
        await requestHandler(mockReq, mockRes, mockNext);
        expect.fail('Expected handler to throw');
      } catch (error) {
        expect((error as ApiError).message).to.equal('Service error');
        expect(mockDBConnection.rollback).to.have.been.calledOnce;
        expect(mockDBConnection.release).to.have.been.calledOnce;
      }
    });
  });

  describe('POST/createSecurityReason', () => {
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

    it('creates a security reason and returns 201', async () => {
      // Verifies: the handler passes the expression on with the other fields

      // Step 1: Stub the connection and the service
      const mockReason: SecurityRuleDetail = {
        security_rule_id: 1,
        security_category_id: 2,
        name: 'New Reason',
        description: 'A new reason',
        is_active: true,
        expression_id: '2b7d1f7c-5d0f-4a46-a2c9-6f1f3a5d8e10',
        expression,
        revision_count: 0
      };

      const mockDBConnection = getMockDBConnection({
        commit: sinon.stub(),
        rollback: sinon.stub(),
        release: sinon.stub()
      });

      sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);
      sinon.stub(SecurityRuleService.prototype, 'createSecurityRule').resolves(mockReason);

      const requestHandler = createSecurityReason();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      // Step 2: Send a rule with an expression
      mockReq.body = { name: 'New Reason', description: 'A new reason', security_category_id: 2, expression };

      await requestHandler(mockReq, mockRes, mockNext);

      // Step 3: Assert the service got every field and the created rule is returned
      expect(SecurityRuleService.prototype.createSecurityRule).to.have.been.calledOnceWith({
        name: 'New Reason',
        description: 'A new reason',
        security_category_id: 2,
        is_active: undefined,
        expression
      });
      expect(mockRes.statusValue).to.equal(201);
      expect(mockRes.jsonValue).to.eql(mockReason);
    });

    it('refuses a body with a field the request does not have', () => {
      // Verifies: a misspelled field is reported instead of ignored, which for the expression would save an unsecured rule

      // Step 1: Build the request validator the API runs from the endpoint's own schema
      const { requestBody } = POST.apiDoc as OpenAPIV3.OperationObject;
      const validator = new OpenAPIRequestValidator({ requestBody: requestBody as OpenAPIV3.RequestBodyObject });
      const validate = (body: object) =>
        validator.validateRequest({ headers: { 'content-type': 'application/json' }, body });
      const body = { name: 'New Reason', description: 'A new reason', security_category_id: 2, expression };

      // Step 2: Assert the known fields pass and a misspelled one is a 400
      expect(validate(body)).to.be.undefined;
      expect(validate({ ...body, expresion: expression }).status).to.equal(400);
    });

    it('refuses a body that leaves out the expression, and accepts null for none', () => {
      // Verifies: a rule without an expression is a stated choice, because automatic screening skips it

      // Step 1: Build the request validator the API runs from the endpoint's own schema
      const { requestBody } = POST.apiDoc as OpenAPIV3.OperationObject;
      const validator = new OpenAPIRequestValidator({ requestBody: requestBody as OpenAPIV3.RequestBodyObject });
      const validate = (body: object) =>
        validator.validateRequest({ headers: { 'content-type': 'application/json' }, body });
      const body = { name: 'New Reason', description: 'A new reason', security_category_id: 2 };

      // Step 2: Assert leaving it out is a 400 and null passes
      expect(validate(body).status).to.equal(400);
      expect(validate({ ...body, expression: null })).to.be.undefined;
    });
  });
});
