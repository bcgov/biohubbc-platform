import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getContributors } from '.';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../__mocks__/db';
import { getOperationHandler, getResponseBodySchema } from '../../__mocks__/operation';
import { Contributor } from '../../models/contributor';
import { authorizationDependencies } from '../../request-handlers/security/authorization';
import { ContributorService } from '../../services/contributor-service';

chai.use(sinonChai);

const contributors: Contributor[] = [
  { contributor_id: 3, client_id: 'SIMS' },
  { contributor_id: 1, client_id: 'WILD' }
];

describe('paths/contributor', () => {
  afterEach(() => sinon.restore());

  it('authorizes any system user', async () => {
    const authorize = sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);

    expect(authorize.firstCall.args[0].authorization_scheme).to.deep.equal({
      and: [{ discriminator: 'SystemUser' }]
    });
    expect(mockNext).to.have.been.calledOnce;
  });

  it('answers with the contributors the caller is a member of', async () => {
    const { commit, rollback, release } = registerTransactionStubs({ systemUserId: () => 42 });
    const read = sinon.stub(ContributorService.prototype, 'getContributorsBySystemUserId').resolves(contributors);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    await getContributors()(mockReq, mockRes, mockNext);

    expect(read).to.have.been.calledOnceWithExactly(42);
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal({ contributors });
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('rolls back and rethrows when the service fails', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new Error('Read failed');
    sinon.stub(ContributorService.prototype, 'getContributorsBySystemUserId').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    try {
      await getContributors()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });
});
