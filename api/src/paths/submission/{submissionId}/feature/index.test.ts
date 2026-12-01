import chai, { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import * as index from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../__mocks__/db';
import { getOperationHandler } from '../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../constants/roles';
import * as db from '../../../../database/db';
import { HTTP403 } from '../../../../errors/http-error';
import { authorizationDependencies } from '../../../../request-handlers/security/authorization';
import { SubmissionService } from '../../../../services/submission-service';

chai.use(sinonChai);

describe('getSubmissionFeatures', () => {
  afterEach(() => {
    sinon.restore();
  });

  const page = {
    features: [
      {
        submission_id: 7,
        submission_feature_id: 20,
        uuid: '33333333-3333-4333-8333-333333333333',
        feature_type_id: 3,
        feature_type_name: 'survey',
        properties: { name: 'North' },
        is_secured: false,
        create_date: '2026-01-01T00:00:00.000Z'
      }
    ],
    properties: [],
    pagination: { limit: 10, sort: 'relevancy_score', order: 'desc' as const, next_cursor: null, previous_cursor: null }
  };

  it('returns the current features page by default', async () => {
    const connection = getMockDBConnection();
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    const pageStub = sinon.stub(SubmissionService.prototype, 'getSubmissionFeaturePage').resolves(page);

    const requestHandler = index.getSubmissionFeatures();
    const { mockReq, mockRes } = getRequestHandlerMocks();
    mockReq.keycloak_token = {};
    mockReq.params = { submissionId: '1' };
    mockReq.query = { limit: '10', feature_type: 'survey' };

    await requestHandler(mockReq, mockRes, () => {});

    expect(pageStub).to.have.been.calledOnceWith(
      1,
      { lifecycle: 'current', featureTypeName: 'survey' },
      sinon.match({ limit: 10 })
    );
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql(page);
  });

  it('passes the requested lifecycle and feature type to the service', async () => {
    const connection = getMockDBConnection();
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    const pageStub = sinon.stub(SubmissionService.prototype, 'getSubmissionFeaturePage').resolves(page);

    const requestHandler = index.getSubmissionFeatures();
    const { mockReq, mockRes } = getRequestHandlerMocks();
    mockReq.keycloak_token = {};
    mockReq.params = { submissionId: '1' };
    mockReq.query = { lifecycle: 'superseded', feature_type: 'observation' };

    await requestHandler(mockReq, mockRes, () => {});

    expect(pageStub).to.have.been.calledOnceWith(
      1,
      { lifecycle: 'superseded', featureTypeName: 'observation' },
      sinon.match.object
    );
  });

  it('documents the lifecycle query parameter with current as the default', () => {
    const lifecycle = (index.GET.apiDoc?.parameters as { name: string; schema: unknown }[]).find(
      (parameter) => parameter.name === 'lifecycle'
    );

    expect(lifecycle?.schema).to.eql({ type: 'string', enum: ['current', 'superseded', 'all'], default: 'current' });
  });

  it('documents a required, non-empty feature type query parameter', () => {
    const featureType = (index.GET.apiDoc?.parameters as { name: string }[]).find(
      (parameter) => parameter.name === 'feature_type'
    );

    expect(featureType).to.deep.include({ in: 'query', required: true, schema: { type: 'string', minLength: 1 } });
  });

  it('accepts only the listed columns as sorts', () => {
    const sorts = (index.GET.apiDoc?.parameters as { name: string; schema: unknown }[]).filter(
      (parameter) => parameter.name === 'sort'
    );

    expect(sorts.map(({ schema }) => schema)).to.eql([
      { type: 'string', enum: ['relevancy_score', 'submission_feature_id', 'create_date'] }
    ]);
  });
});

describe('GET authorization', () => {
  afterEach(() => {
    sinon.restore();
  });

  it("authorizes only the submission's team and data administrators", async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };

    await getOperationHandler(index.GET, 0)(mockReq, mockRes, mockNext);

    expect(mockReq.authorization_scheme).to.eql({
      or: [
        { discriminator: 'Team', entity: 'submission', submissionId: 7 },
        { discriminator: 'SystemRole', validSystemRoles: [SYSTEM_ROLE.DATA_ADMINISTRATOR] }
      ]
    });
    expect(mockNext).to.have.been.calledOnce;
  });

  it('rejects users outside the submission team before loading features', async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
    const featuresStub = sinon.stub(SubmissionService.prototype, 'getSubmissionFeaturePage');
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };

    try {
      await getOperationHandler(index.GET, 0)(mockReq, mockRes, mockNext);
      expect.fail('Expected authorization failure');
    } catch (error_) {
      expect(error_).to.be.instanceOf(HTTP403);
    }

    expect(mockNext).not.to.have.been.called;
    expect(featuresStub).not.to.have.been.called;
  });

  it('documents bearer authentication only, with no anonymous access', () => {
    expect(index.GET.apiDoc?.security).to.eql([{ Bearer: [] }]);
  });
});
