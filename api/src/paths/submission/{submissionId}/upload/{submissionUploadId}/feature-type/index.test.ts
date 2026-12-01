import chai, { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import * as index from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../../../__mocks__/db';
import { getOperationHandler } from '../../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../../constants/roles';
import * as db from '../../../../../../database/db';
import { ApiNotFoundError } from '../../../../../../errors/api-error';
import { authorizationDependencies } from '../../../../../../request-handlers/security/authorization';
import { SubmissionUploadService } from '../../../../../../services/upload/submission-upload-service';

chai.use(sinonChai);

describe('GET /api/submission/{submissionId}/upload/{submissionUploadId}/feature-type', () => {
  afterEach(() => {
    sinon.restore();
  });

  it("authorizes by the submission's team, not the upload's, and data administrators", async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7', submissionUploadId: 'upload-id' };

    await getOperationHandler(index.GET, 0)(mockReq, mockRes, mockNext);

    expect(mockReq.authorization_scheme).to.eql({
      or: [
        { discriminator: 'Team', entity: 'submission', submissionId: 7 },
        { discriminator: 'SystemRole', validSystemRoles: [SYSTEM_ROLE.DATA_ADMINISTRATOR] }
      ]
    });
    expect(index.GET.apiDoc?.security).to.eql([{ Bearer: [] }]);
  });

  it("returns the upload's feature types", async () => {
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(getMockDBConnection());
    const featureTypes = [{ feature_type_name: 'observation', count: 2 }];
    const typesStub = sinon
      .stub(SubmissionUploadService.prototype, 'getSubmissionUploadFeatureTypes')
      .resolves(featureTypes);

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.keycloak_token = {};
    mockReq.params = { submissionId: '7', submissionUploadId: 'upload-id' };

    await index.getSubmissionUploadFeatureTypes()(mockReq, mockRes, mockNext);

    expect(typesStub).to.have.been.calledOnceWithExactly(7, 'upload-id');
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql({ feature_types: featureTypes });
  });

  it('rolls back and rethrows when the upload is not in the submission', async () => {
    const connection = getMockDBConnection();
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    const rollback = sinon.stub(connection, 'rollback').resolves();
    sinon
      .stub(SubmissionUploadService.prototype, 'getSubmissionUploadFeatureTypes')
      .rejects(new ApiNotFoundError('Submission upload not found'));

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.keycloak_token = {};
    mockReq.params = { submissionId: '7', submissionUploadId: 'other' };

    try {
      await index.getSubmissionUploadFeatureTypes()(mockReq, mockRes, mockNext);
      expect.fail('Expected ApiNotFoundError');
    } catch (error_) {
      expect(error_).to.be.instanceOf(ApiNotFoundError);
    }

    expect(rollback).to.have.been.calledOnce;
  });
});
