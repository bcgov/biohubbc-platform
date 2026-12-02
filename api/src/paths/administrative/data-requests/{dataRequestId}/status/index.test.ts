import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { PATCH } from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../../__mocks__/db';
import { getOperationHandler } from '../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import * as db from '../../../../../database/db';
import { HTTP403 } from '../../../../../errors/http-error';
import { DataRequest } from '../../../../../models/data-request';
import { authorizationDependencies } from '../../../../../request-handlers/security/authorization';
import { DataRequestService } from '../../../../../services/data-request-service';

chai.use(sinonChai);

const DATA_REQUEST_ID = '11111111-1111-1111-1111-111111111111';

const approvedDataRequest: DataRequest = {
  data_request_id: DATA_REQUEST_ID,
  reason: 'Research purposes',
  team_id: '22222222-2222-2222-2222-222222222222',
  requested_by: 1,
  ticket_id: '33333333-3333-3333-3333-333333333333',
  download_id: '44444444-4444-4444-4444-444444444444',
  policy_id: '55555555-5555-5555-5555-555555555555',
  create_date: '2026-01-02',
  status: 'approved'
};

describe('administrative/data-requests/{dataRequestId}/status', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('AC4 — only system admins may call it: the operation authorizes the System Administrator role and nothing else', async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { dataRequestId: DATA_REQUEST_ID };

    await getOperationHandler(PATCH, 0)(mockReq, mockRes, mockNext);

    expect(mockReq.authorization_scheme).to.eql({
      and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN], discriminator: 'SystemRole' }]
    });
    expect(mockNext).to.have.been.calledOnce;
  });

  it('AC4 — only system admins may call it: a caller who is not authorized is refused with 403 and no status is set', async () => {
    sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
    const statusStub = sinon.stub(DataRequestService.prototype, 'updateDataRequestStatus');
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { dataRequestId: DATA_REQUEST_ID };
    mockReq.body = { status: 'approved' };

    let error: unknown;
    try {
      await getOperationHandler(PATCH, 0)(mockReq, mockRes, mockNext);
    } catch (caught) {
      error = caught;
    }

    expect(error).to.be.instanceOf(HTTP403);
    expect(mockNext).not.to.have.been.called;
    expect(statusStub).not.to.have.been.called;
  });

  it('AC4 — only system admins may call it: the handler sets the status once with the path id and body status, and answers 200 with the result', async () => {
    const connection = getMockDBConnection({
      open: sinon.stub().resolves(),
      commit: sinon.stub().resolves(),
      rollback: sinon.stub().resolves(),
      release: sinon.stub()
    });
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    const statusStub = sinon
      .stub(DataRequestService.prototype, 'updateDataRequestStatus')
      .resolves(approvedDataRequest);

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { dataRequestId: DATA_REQUEST_ID };
    mockReq.body = { status: 'approved' };

    // The route handler follows the authorization handler in the operation.
    await getOperationHandler(PATCH, 1)(mockReq, mockRes, mockNext);

    expect(statusStub).to.have.been.calledOnceWithExactly(DATA_REQUEST_ID, 'approved');
    expect(connection.commit).to.have.been.calledOnce;
    expect(connection.release).to.have.been.calledOnce;
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql(approvedDataRequest);
  });

  it('rolls back, releases the connection and rethrows when setting the status fails', async () => {
    const connection = getMockDBConnection({
      open: sinon.stub().resolves(),
      commit: sinon.stub().resolves(),
      rollback: sinon.stub().resolves(),
      release: sinon.stub()
    });
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    const failure = new Error('status update failed');
    sinon.stub(DataRequestService.prototype, 'updateDataRequestStatus').rejects(failure);

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { dataRequestId: DATA_REQUEST_ID };
    mockReq.body = { status: 'approved' };

    let error: unknown;
    try {
      await getOperationHandler(PATCH, 1)(mockReq, mockRes, mockNext);
    } catch (caught) {
      error = caught;
    }

    expect(error).to.equal(failure);
    expect(connection.rollback).to.have.been.calledOnce;
    expect(connection.commit).not.to.have.been.called;
    expect(connection.release).to.have.been.calledOnce;
  });
});
