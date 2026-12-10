import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../__mocks__/db';
import * as db from '../../../database/db';
import { ArtifactAccessRequestService } from '../../../services/artifact-access-request-service';
import { requestAccess } from './requestAccess';

chai.use(sinonChai);

describe('requestAccess', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('sends the access request emails and returns true', async () => {
    const mockDBConnection = getMockDBConnection({ commit: sinon.stub(), release: sinon.stub() });
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = { fullName: 'Pat Example' };

    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(mockDBConnection);
    const sendStub = sinon.stub(ArtifactAccessRequestService.prototype, 'sendAccessRequestEmails').resolves();

    const requestHandler = requestAccess();
    await requestHandler(mockReq, mockRes, mockNext);

    expect(sendStub).to.have.been.calledOnceWithExactly({ fullName: 'Pat Example' });
    expect(mockDBConnection.commit).to.have.been.calledOnce;
    expect(mockDBConnection.release).to.have.been.calledOnce;
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.be.true;
  });

  it('rolls back, releases and rethrows when sending fails', async () => {
    const mockDBConnection = getMockDBConnection({ rollback: sinon.stub(), release: sinon.stub() });
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(mockDBConnection);
    sinon.stub(ArtifactAccessRequestService.prototype, 'sendAccessRequestEmails').rejects(new Error('test error'));

    const requestHandler = requestAccess();

    try {
      await requestHandler(mockReq, mockRes, mockNext);
      expect.fail('Expected the handler to reject');
    } catch (actualError) {
      expect((actualError as Error).message).to.equal('test error');
    }

    expect(mockDBConnection.rollback).to.have.been.calledOnce;
    expect(mockDBConnection.release).to.have.been.calledOnce;
  });
});
