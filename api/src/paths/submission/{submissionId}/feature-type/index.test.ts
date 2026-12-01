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

describe('GET /api/submission/{submissionId}/feature-type', () => {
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
    expect(index.GET.apiDoc?.security).to.eql([{ Bearer: [] }]);
  });

  it('rejects users outside the submission team before loading feature types', async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
    const typesStub = sinon.stub(SubmissionService.prototype, 'getSubmissionFeatureTypes');
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };

    try {
      await getOperationHandler(index.GET, 0)(mockReq, mockRes, mockNext);
      expect.fail('Expected authorization failure');
    } catch (error_) {
      expect(error_).to.be.instanceOf(HTTP403);
    }

    expect(typesStub).not.to.have.been.called;
  });

  it("returns the submission's feature types", async () => {
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(getMockDBConnection());
    const featureTypes = [
      { feature_type_name: 'dataset', count: 1 },
      { feature_type_name: 'observation', count: 2 }
    ];
    const typesStub = sinon.stub(SubmissionService.prototype, 'getSubmissionFeatureTypes').resolves(featureTypes);

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.keycloak_token = {};
    mockReq.params = { submissionId: '7' };

    await index.getSubmissionFeatureTypes()(mockReq, mockRes, mockNext);

    expect(typesStub).to.have.been.calledOnceWithExactly(7);
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql({ feature_types: featureTypes });
  });
});
