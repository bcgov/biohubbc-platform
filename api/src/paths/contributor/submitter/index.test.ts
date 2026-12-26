import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getContributorSubmitters } from '.';
import { expectForbidden, prepareContributorAuthorization } from '../../../__mocks__/contributor-authorization';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../__mocks__/db';
import { getOperationHandler, getParameterSchema, getResponseBodySchema } from '../../../__mocks__/operation';
import { ContributorSubmitter } from '../../../models/system-user';
import { SubmitterSchema } from '../../../openapi/schemas/upload';
import { ContributorSystemUserService } from '../../../services/contributor-system-user-service';

chai.use(sinonChai);

const submitters: ContributorSubmitter[] = [
  { user_guid: 'g1', user_identifier: 'aperson', display_name: 'Alpha Person', identity_source: 'IDIR' },
  { user_guid: 'g2', user_identifier: 'basic', display_name: 'Basic Person', identity_source: 'BCEIDBASIC' },
  { user_guid: 'g3', user_identifier: 'business', display_name: null, identity_source: 'BCEIDBUSINESS' }
];

describe('paths/contributor/submitter', () => {
  afterEach(() => sinon.restore());

  for (const { source, query, token, selected } of [
    {
      source: 'the query, over the token',
      query: { clientId: 'selected-client' },
      token: { clientId: 'token-client' },
      selected: 'selected-client'
    },
    { source: 'the token clientId', query: {}, token: { clientId: 'token-client' }, selected: 'token-client' },
    { source: 'the token azp', query: {}, token: { azp: 'token-client' }, selected: 'token-client' }
  ]) {
    it(`authorizes the contributor from ${source}`, async () => {
      const { mockReq, mockRes, mockNext, membership } = prepareContributorAuthorization({}, token, true);
      mockReq.query = query;

      await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);

      expect(mockReq.authorization_scheme).to.deep.equal({
        or: [{ discriminator: 'Contributor', clientId: selected }]
      });
      expect(membership).to.have.been.calledOnceWithExactly(selected, 5);
      expect(mockNext).to.have.been.calledOnce;
    });
  }

  it('answers 403 to a caller who is not an active member of the contributor', async () => {
    const request = prepareContributorAuthorization({}, {}, false);
    request.mockReq.query = { clientId: 'selected-client' };

    await expectForbidden(GET, request);
  });

  it('lists the members of the contributor the rule resolved, leaving out the caller', async () => {
    const { mockReq, mockRes, mockNext } = prepareContributorAuthorization({}, {}, true);
    mockReq.query = { clientId: 'selected-client' };
    const { commit, rollback, release } = registerTransactionStubs({ systemUserId: () => 5 });
    const read = sinon.stub(ContributorSystemUserService.prototype, 'getContributorSubmitters').resolves(submitters);

    await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);
    await getOperationHandler(GET, 1)(mockReq, mockRes, mockNext);

    expect(read).to.have.been.calledOnceWithExactly(77, 5);
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal({ submitters });
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('answers with members who can each be sent as a submitter of a new series', () => {
    const ajv = new Ajv({ strict: false });
    const validateResponse = ajv.compile(getResponseBodySchema(GET, 200));
    const validateSubmitter = ajv.compile(SubmitterSchema);

    expect(validateResponse({ submitters }), JSON.stringify(validateResponse.errors)).to.be.true;
    expect(
      submitters.map((member) =>
        validateSubmitter({
          guid: member.user_guid,
          identifier: member.user_identifier,
          identitySource: member.identity_source
        })
      )
    ).to.deep.equal([true, true, true]);
  });

  it('refuses to describe a service account as a submitter', () => {
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));

    expect(validate({ submitters: [{ ...submitters[0], identity_source: 'SYSTEM' }] })).to.be.false;
  });

  it('takes a client id of 1 to 100 characters', () => {
    const validate = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'clientId'));

    expect(['', 'x', 'x'.repeat(100), 'x'.repeat(101)].map((value) => validate(value))).to.deep.equal([
      false,
      true,
      true,
      false
    ]);
  });

  it('rolls back and rethrows when the service fails', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new Error('Read failed');
    sinon.stub(ContributorSystemUserService.prototype, 'getContributorSubmitters').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.contributor_id = 77;

    try {
      await getContributorSubmitters()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });
});
