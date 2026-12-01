import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import * as index from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../../../__mocks__/db';
import { getOperationHandler } from '../../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../../constants/roles';
import * as db from '../../../../../../database/db';
import { authorizationDependencies } from '../../../../../../request-handlers/security/authorization';
import { SubmissionUploadService } from '../../../../../../services/upload/submission-upload-service';

chai.use(sinonChai);

describe('GET /api/submission/{submissionId}/upload/{submissionUploadId}/feature', () => {
  afterEach(() => {
    sinon.restore();
  });

  it("authorizes only the submission's team and data administrators", async () => {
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

  it("returns a page of the upload's features of the requested feature type", async () => {
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(getMockDBConnection());
    const page = {
      features: [{ submission_id: 7, submission_feature_id: 20, feature_type_name: 'observation', feature_type_id: 3 }],
      pagination: { total: 1, current_page: 1, last_page: 1, per_page: 10, sort: undefined, order: undefined }
    };
    const pageStub = sinon.stub(SubmissionUploadService.prototype, 'getSubmissionUploadFeaturePage').resolves(page);

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.keycloak_token = {};
    mockReq.params = { submissionId: '7', submissionUploadId: 'upload-id' };
    mockReq.query = { page: '1', limit: '10', feature_type: 'observation' };

    await index.getSubmissionUploadFeatures()(mockReq, mockRes, mockNext);

    expect(pageStub).to.have.been.calledOnceWith(
      7,
      'upload-id',
      { featureTypeName: 'observation' },
      sinon.match({ page: 1, limit: 10 })
    );
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql(page);
  });

  it('accepts only the listed columns as sorts', () => {
    const sorts = (index.GET.apiDoc?.parameters as { name: string; schema: unknown }[]).filter(
      (parameter) => parameter.name === 'sort'
    );

    expect(sorts.map(({ schema }) => schema)).to.eql([
      { type: 'string', enum: ['submission_feature_id', 'feature_type_name'] }
    ]);
  });
});
