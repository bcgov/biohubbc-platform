import { expect } from 'chai';
import sinon from 'sinon';
import { POST, startUpload } from '.';
import { getMockDBConnection, getRequestHandlerMocks, registerTransactionStubs } from '../../../../__mocks__/db';
import { getOperationHandler } from '../../../../__mocks__/operation';
import { dbDependencies } from '../../../../database/db';
import { HTTP403 } from '../../../../errors/http-error';
import { SystemUserExtended } from '../../../../models/system-user';
import { ContributorRepository } from '../../../../repositories/contributor-repository';
import { authorizationDependencies } from '../../../../request-handlers/security/authorization';
import { UploadIngestionService } from '../../../../services/upload/upload-ingestion-service';
import { PresignedUploadUrlResponse } from '../../../../services/upload/upload-ingestion-service.interface';

/**
 * Register a mock connection and stub the service so that creating an upload succeeds.
 *
 * @return The connection's stubs, the service's response and the service stub.
 */
function registerUpload() {
  const response = { submissionUuid: 'submission-uuid' } as PresignedUploadUrlResponse;

  return {
    ...registerTransactionStubs(),
    response,
    uploadOperation: sinon.stub(UploadIngestionService.prototype, 'createSubmissionArchiveUpload').resolves(response)
  };
}

describe('Submission upload request contributor selection', () => {
  afterEach(() => sinon.restore());

  for (const selection of [
    { body: 'selected-client', selected: 'selected-client', token: { clientId: 'unrelated-client' } },
    { body: 'selected-client', selected: 'selected-client', token: { azp: 'unrelated-client' } },
    { body: undefined, selected: 'token-client', token: { clientId: 'token-client', azp: 'other-client' } },
    { body: undefined, selected: 'token-client', token: { azp: 'token-client' } }
  ]) {
    it(`authorizes selected contributor from request or token ${Object.keys(selection.token)[0]}`, async () => {
      const { commit, release, response, uploadOperation } = registerUpload();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      const submitters = [{ guid: 'user-guid', identifier: 'user', identitySource: 'IDIR' }];
      mockReq.body = {
        client_id: selection.body,
        bytes: 100,
        archiveFormat: 'tar.gz',
        name: 'Name',
        description: 'Description',
        comment: 'Comment',
        submitters,
        blueprint_id: 7,
        seriesId: 9
      };
      mockReq.keycloak_token = selection.token;
      mockReq.system_user = { system_user_id: 5, role_names: [] } as unknown as SystemUserExtended;
      sinon.stub(authorizationDependencies, 'getAPIUserDBConnection').returns(getMockDBConnection());
      const membership = sinon
        .stub(ContributorRepository.prototype, 'findContributorMembershipByClientId')
        .withArgs(selection.selected, 5)
        .resolves({ contributor_id: 77, is_member: true });
      await getOperationHandler(POST, 0)(mockReq, mockRes, mockNext);
      expect(mockReq.authorization_scheme).eql({
        or: [{ discriminator: 'Contributor', clientId: selection.selected }]
      });
      expect(membership.calledOnceWithExactly(selection.selected, 5)).is.true;
      await startUpload()(mockReq, mockRes, mockNext);
      expect(uploadOperation.calledOnce).is.true;
      expect(uploadOperation.firstCall.args[0]).eql({
        contributorId: 77,
        bytes: 100,
        archiveFormat: 'tar.gz',
        name: 'Name',
        description: 'Description',
        comment: 'Comment',
        submitters,
        blueprintId: 7,
        seriesId: 9
      });
      expect(mockRes.statusValue).equals(201);
      expect(mockRes.jsonValue).eql(response);
      expect(commit.calledOnce).is.true;
      expect(release.calledOnce).is.true;
    });
  }

  it('passes a null series through to the upload', async () => {
    const { uploadOperation } = registerUpload();
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = { bytes: 100, name: 'Name', description: 'Description', comment: 'Comment', seriesId: null };

    await startUpload()(mockReq, mockRes, mockNext);

    expect(uploadOperation.callCount).to.equal(1);
    expect(uploadOperation.firstCall.args[0].seriesId).to.be.null;
  });

  it('passes no series when the request names none', async () => {
    const { uploadOperation } = registerUpload();
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = { bytes: 100, name: 'Name', description: 'Description', comment: 'Comment' };

    await startUpload()(mockReq, mockRes, mockNext);

    expect(uploadOperation.callCount).to.equal(1);
    expect(uploadOperation.firstCall.args[0].seriesId).to.be.undefined;
  });

  for (const clientId of [undefined, null, '', 'unauthorized']) {
    it(`rejects invalid selection or missing membership (${clientId}) even with a token client`, async () => {
      sinon.stub(authorizationDependencies, 'getAPIUserDBConnection').returns(getMockDBConnection());
      const membership = sinon
        .stub(ContributorRepository.prototype, 'findContributorMembershipByClientId')
        .resolves({ contributor_id: 77, is_member: false });
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.body = { client_id: clientId };
      mockReq.keycloak_token = { clientId: 'valid-token-client' };
      mockReq.system_user = { system_user_id: 5, role_names: [] } as unknown as SystemUserExtended;
      try {
        await getOperationHandler(POST, 0)(mockReq, mockRes, mockNext);
        expect.fail('Expected authorization rejection');
      } catch (error_) {
        expect(error_).to.be.instanceOf(HTTP403);
      }
      expect(mockNext.called).is.false;
      expect(membership.called).equals(clientId === undefined || clientId === 'unauthorized');
    });
  }

  it('rejects creation when neither request nor token identifies a contributor', async () => {
    sinon.stub(authorizationDependencies, 'getAPIUserDBConnection').returns(getMockDBConnection());
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = {};
    mockReq.keycloak_token = {};
    mockReq.system_user = { system_user_id: 5, role_names: [] } as unknown as SystemUserExtended;
    try {
      await getOperationHandler(POST, 0)(mockReq, mockRes, mockNext);
      expect.fail('Expected missing contributor rejection');
    } catch (error_) {
      expect(error_).to.be.instanceOf(HTTP403);
    }
    expect(mockNext.called).is.false;
  });

  it('rolls back and releases when upload creation fails', async () => {
    const connection = getMockDBConnection({ commit: sinon.stub(), rollback: sinon.stub(), release: sinon.stub() });
    sinon.stub(dbDependencies, 'getDBConnection').returns(connection);
    sinon
      .stub(UploadIngestionService.prototype, 'createSubmissionArchiveUpload')
      .rejects(new HTTP403('Not authorized'));
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.keycloak_token = { clientId: 'token-client' };
    try {
      await startUpload()(mockReq, mockRes, mockNext);
      expect.fail('Expected authorization failure');
    } catch (error) {
      expect(error).instanceOf(HTTP403);
    }
    expect((connection.commit as sinon.SinonStub).called).is.false;
    expect((connection.rollback as sinon.SinonStub).calledOnce).is.true;
    expect((connection.release as sinon.SinonStub).calledOnce).is.true;
  });

  it('retains endpoint authorization before processing an upload', async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    try {
      await getOperationHandler(POST, 0)(mockReq, mockRes, mockNext);
      expect.fail('Expected authorization failure');
    } catch (error) {
      expect(error).instanceOf(HTTP403);
    }
    expect(mockNext.called).is.false;
  });
});
