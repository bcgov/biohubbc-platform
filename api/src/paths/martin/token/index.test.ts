import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../__mocks__/db';
import * as db from '../../../database/db';
import { ExpressionTree } from '../../../models/expression-tree';
import { MartinContextResult, MartinContextService } from '../../../services/martin-context-service';
import { MartinTokenService } from '../../../services/martin-token-service';
import { UserService } from '../../../services/user-service';
import { createMartinSession } from './index';

chai.use(sinonChai);

const CONTEXT_ID = '22222222-2222-2222-2222-222222222222';

const contextResult: MartinContextResult = {
  martinContextId: CONTEXT_ID,
  expiresInSeconds: 1800,
  featureIdsExpiresInSeconds: 240,
  hasInaccessibleSecuredFeatures: false
};

const expressionTree: ExpressionTree = {
  type: 'expression',
  operator: 'AND',
  clauses: [
    {
      type: 'predicate',
      feature_property_id: 47,
      blueprint_feature_type_property_id: null,
      operator: 'GreaterThan',
      value: 5
    }
  ]
};

/**
 * Stub the token service, minting a token that lives as long as the TTL it is given.
 *
 * @return {*} The mintToken stub.
 */
const stubTokenService = () => {
  sinon.stub(MartinTokenService.prototype, 'getMartinUrlTemplate').returns('/martin/search/{z}/{x}/{y}');

  return sinon
    .stub(MartinTokenService.prototype, 'mintToken')
    .callsFake((_claims, ttlSeconds) => ({ token: 'a.tile.token', expiresIn: ttlSeconds ?? 900, jti: 'jti-1' }));
};

describe('createMartinSession', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('mints an anonymous session on the API user connection, its token capped at the feature set life', async () => {
    const connection = getMockDBConnection({ commit: sinon.stub().resolves(), release: sinon.stub().resolves() });
    const getAPIUserDBConnectionStub = sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(connection);
    const getDBConnectionStub = sinon.stub(db.dbDependencies, 'getDBConnection');
    const createContextStub = sinon
      .stub(MartinContextService.prototype, 'createOrReuseMartinContext')
      .resolves(contextResult);
    const mintTokenStub = stubTokenService();

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = { feature_type: 'species_observation' };

    await createMartinSession()(mockReq, mockRes, mockNext);

    expect(getAPIUserDBConnectionStub).to.have.been.calledOnce;
    expect(getDBConnectionStub).not.to.have.been.called;
    expect(createContextStub).to.have.been.calledOnce;
    const [featureType, expression, systemUserId, submissionIds] = createContextStub.firstCall.args;
    expect(featureType).to.equal('species_observation');
    expect(expression).to.be.undefined;
    expect(systemUserId).to.be.null;
    expect(submissionIds).to.be.undefined;
    expect(connection.commit).to.have.been.calledBefore(mintTokenStub);
    expect(mintTokenStub).to.have.been.calledOnceWithExactly({ source: 'search', ctx: CONTEXT_ID }, 240);
    expect(mockRes.setHeader).to.have.been.calledWith('Cache-Control', 'no-store');
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal({
      token: 'a.tile.token',
      token_type: 'Bearer',
      token_expires_in: 240,
      context_expires_in: 1800,
      source: 'search',
      martin_context_id: CONTEXT_ID,
      martin_url_template: '/martin/search/{z}/{x}/{y}',
      has_inaccessible_secured_features: false
    });
    expect(connection.release).to.have.been.calledOnce;
  });

  it("resolves a signed-in caller's active user and passes the search through", async () => {
    const connection = getMockDBConnection({ systemUserId: () => 7, release: sinon.stub().resolves() });
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    sinon.stub(UserService.prototype, 'getUserById').resolves({} as Awaited<ReturnType<UserService['getUserById']>>);
    const createContextStub = sinon
      .stub(MartinContextService.prototype, 'createOrReuseMartinContext')
      .resolves({ ...contextResult, hasInaccessibleSecuredFeatures: true });
    stubTokenService();

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.keycloak_token = {};
    mockReq.body = { feature_type: 'species_observation', expression: expressionTree, submissionIds: [3] };

    await createMartinSession()(mockReq, mockRes, mockNext);

    expect(createContextStub).to.have.been.calledOnceWithExactly('species_observation', expressionTree, 7, [3]);
    expect(mockRes.jsonValue.has_inaccessible_secured_features).to.be.true;
  });

  it('rolls back, releases the connection and mints nothing when the context cannot be created', async () => {
    const connection = getMockDBConnection({ rollback: sinon.stub().resolves(), release: sinon.stub().resolves() });
    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(connection);
    const failure = new Error('feature type not found');
    sinon.stub(MartinContextService.prototype, 'createOrReuseMartinContext').rejects(failure);
    const mintTokenStub = stubTokenService();

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = { feature_type: 'species_observation' };

    let thrown: unknown;
    try {
      await createMartinSession()(mockReq, mockRes, mockNext);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.equal(failure);
    expect(connection.rollback).to.have.been.calledOnce;
    expect(connection.release).to.have.been.calledOnce;
    expect(mintTokenStub).not.to.have.been.called;
  });
});
