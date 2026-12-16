import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { PATCH, updateDownloadVersionDecision } from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../../../../__mocks__/db';
import { getOperationHandler } from '../../../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../../../constants/roles';
import * as db from '../../../../../../../database/db';
import { HTTP403 } from '../../../../../../../errors/http-error';
import { authorizationDependencies } from '../../../../../../../request-handlers/security/authorization';
import { DownloadService } from '../../../../../../../services/download/download-service';

chai.use(sinonChai);

const DOWNLOAD_ID = '11111111-1111-1111-1111-111111111111';
const DOWNLOAD_VERSION_ID = '22222222-2222-2222-2222-222222222222';

describe('download version decision handler', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('AC3 — only system admins may call it: the operation authorizes the System Administrator role and nothing else', async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { downloadId: DOWNLOAD_ID, downloadVersionId: DOWNLOAD_VERSION_ID };

    await getOperationHandler(PATCH, 0)(mockReq, mockRes, mockNext);

    expect(mockReq.authorization_scheme).to.eql({
      and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN], discriminator: 'SystemRole' }]
    });
    expect(mockNext).to.have.been.calledOnce;
  });

  it('AC3 — only system admins may call it: a caller who is not authorized is refused with 403 and no decision is set', async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
    const decisionStub = sinon.stub(DownloadService.prototype, 'updateDownloadVersionDecision');
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { downloadId: DOWNLOAD_ID, downloadVersionId: DOWNLOAD_VERSION_ID };
    mockReq.body = { decision: 'approved' };

    let error: unknown;
    try {
      await getOperationHandler(PATCH, 0)(mockReq, mockRes, mockNext);
    } catch (caught) {
      error = caught;
    }

    expect(error).to.be.instanceOf(HTTP403);
    expect(mockNext).not.to.have.been.called;
    expect(decisionStub).not.to.have.been.called;
  });

  it('AC3 — only system admins may call it: the handler sets the decision once with the path ids and body decision, and answers 200 with the result', async () => {
    const connection = stubConnection();
    const decisionStub = sinon
      .stub(DownloadService.prototype, 'updateDownloadVersionDecision')
      .resolves({ download_version_id: DOWNLOAD_VERSION_ID, decision: 'approved' });

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { downloadId: DOWNLOAD_ID, downloadVersionId: DOWNLOAD_VERSION_ID };
    mockReq.body = { decision: 'approved' };

    await updateDownloadVersionDecision()(mockReq, mockRes, mockNext);

    expect(decisionStub).to.have.been.calledOnceWithExactly(DOWNLOAD_ID, DOWNLOAD_VERSION_ID, 'approved');
    expect(connection.commit).to.have.been.calledOnce;
    expect(connection.release).to.have.been.calledOnce;
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql({ download_version_id: DOWNLOAD_VERSION_ID, decision: 'approved' });
  });

  it('rolls back, releases the connection and rethrows when setting the decision fails', async () => {
    const connection = stubConnection();
    const failure = new Error('decision failed');
    sinon.stub(DownloadService.prototype, 'updateDownloadVersionDecision').rejects(failure);

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { downloadId: DOWNLOAD_ID, downloadVersionId: DOWNLOAD_VERSION_ID };
    mockReq.body = { decision: 'approved' };

    let error: unknown;
    try {
      await updateDownloadVersionDecision()(mockReq, mockRes, mockNext);
    } catch (caught) {
      error = caught;
    }

    expect(error).to.equal(failure);
    expect(connection.commit).not.to.have.been.called;
    expect(connection.rollback).to.have.been.calledOnce;
    expect(connection.release).to.have.been.calledOnce;
  });
});

/**
 * Stub the request-scoped database connection.
 *
 * @returns {ReturnType<typeof getMockDBConnection>} Connection whose lifecycle methods are spies.
 */
const stubConnection = () => {
  const connection = getMockDBConnection({
    open: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub()
  });
  sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
  return connection;
};
