import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { createSubmissionDownload, POST } from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../__mocks__/db';
import { getOperationHandler } from '../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../constants/roles';
import * as db from '../../../../database/db';
import { ApiNotFoundError } from '../../../../errors/api-error';
import { HTTP403 } from '../../../../errors/http-error';
import { authorizationDependencies } from '../../../../request-handlers/security/authorization';
import { DownloadService } from '../../../../services/download/download-service';
import { UserService } from '../../../../services/user-service';

chai.use(sinonChai);

describe('paths/submission/{submissionId}/download', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('createSubmissionDownload', () => {
    it('creates a download of the submission for the authenticated user and returns 201', async () => {
      const dbConnectionObj = getMockDBConnection({ systemUserId: () => 42 });
      sinon.stub(db.dbDependencies, 'getDBConnection').returns(dbConnectionObj);
      sinon.stub(UserService.prototype, 'getUserById').resolves({} as any);
      const createStub = sinon
        .stub(DownloadService.prototype, 'createSubmissionDownloadRequest')
        .resolves({ download_id: 'download-uuid-auth' });

      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.keycloak_token = 'valid-token';
      mockReq.params = { submissionId: '14' };

      await createSubmissionDownload()(mockReq, mockRes, mockNext);

      expect(createStub).to.have.been.calledOnceWithExactly({ submissionId: 14, requestedBy: 42 });
      expect(mockRes.statusValue).to.equal(201);
      expect(mockRes.jsonValue).to.have.property('download_id', 'download-uuid-auth');
      expect(mockRes.jsonValue.download_url).to.match(/\/api\/download\/download-uuid-auth$/);
    });

    it('rolls back, releases, and propagates when the service throws', async () => {
      const rollbackStub = sinon.stub();
      const releaseStub = sinon.stub();
      const dbConnectionObj = getMockDBConnection({
        systemUserId: () => 20,
        rollback: rollbackStub,
        release: releaseStub
      });
      sinon.stub(db.dbDependencies, 'getDBConnection').returns(dbConnectionObj);
      sinon.stub(UserService.prototype, 'getUserById').resolves({} as any);
      const serviceError = new ApiNotFoundError('Submission not found');
      sinon.stub(DownloadService.prototype, 'createSubmissionDownloadRequest').rejects(serviceError);

      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.keycloak_token = 'valid-token';
      mockReq.params = { submissionId: '14' };

      try {
        await createSubmissionDownload()(mockReq, mockRes, mockNext);
        expect.fail();
      } catch (error) {
        expect(error).to.equal(serviceError);
        expect(rollbackStub).to.have.been.calledOnce;
        expect(releaseStub).to.have.been.calledOnce;
      }
    });
  });

  describe('POST authorization', () => {
    it("authorizes only the submission's team and data administrators", async () => {
      sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { submissionId: '14' };

      await getOperationHandler(POST, 0)(mockReq, mockRes, mockNext);

      expect(mockReq.authorization_scheme).to.eql({
        or: [
          { discriminator: 'Team', entity: 'submission', submissionId: 14 },
          { discriminator: 'SystemRole', validSystemRoles: [SYSTEM_ROLE.DATA_ADMINISTRATOR] }
        ]
      });
      expect(mockNext).to.have.been.calledOnce;
    });

    it('rejects users outside the submission team before creating a download', async () => {
      sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
      const createStub = sinon.stub(DownloadService.prototype, 'createSubmissionDownloadRequest');
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = { submissionId: '14' };

      try {
        await getOperationHandler(POST, 0)(mockReq, mockRes, mockNext);
        expect.fail('Expected authorization failure');
      } catch (error_) {
        expect(error_).to.be.instanceOf(HTTP403);
      }

      expect(mockNext).not.to.have.been.called;
      expect(createStub).not.to.have.been.called;
    });

    it('documents bearer authentication only, with no anonymous access', () => {
      expect(POST.apiDoc?.security).to.eql([{ Bearer: [] }]);
    });
  });
});
