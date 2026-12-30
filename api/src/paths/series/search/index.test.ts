import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMatchedSeries, POST } from '.';
import { expectForbidden, prepareContributorAuthorization } from '../../../__mocks__/contributor-authorization';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../__mocks__/db';
import { getOperationHandler, getRequestBodySchema, getResponseBodySchema } from '../../../__mocks__/operation';
import { MatchedSeries } from '../../../models/series';
import { SeriesService } from '../../../services/series-service';

chai.use(sinonChai);

const matchedSeries: MatchedSeries[] = [
  { series_id: 4, name: 'Moose', path: [{ series_id: 4, name: 'Moose' }] },
  {
    series_id: 12,
    name: '2025',
    path: [
      { series_id: 4, name: 'Moose' },
      { series_id: 12, name: '2025' }
    ]
  }
];

describe('paths/series/search', () => {
  afterEach(() => sinon.restore());

  for (const { source, client, token, selected } of [
    {
      source: 'the request, over the token clientId',
      client: { clientId: 'selected-client' },
      token: { clientId: 'unrelated-client' },
      selected: 'selected-client'
    },
    {
      source: 'the request, over the token azp',
      client: { clientId: 'selected-client' },
      token: { azp: 'unrelated-client' },
      selected: 'selected-client'
    },
    {
      source: 'the token clientId',
      client: {},
      token: { clientId: 'token-client', azp: 'other-client' },
      selected: 'token-client'
    },
    { source: 'the token azp', client: {}, token: { azp: 'token-client' }, selected: 'token-client' }
  ]) {
    it(`POST authorizes the contributor from ${source}`, async () => {
      const { mockReq, mockRes, mockNext, membership } = prepareContributorAuthorization(
        { ...client, keyword: 'moose' },
        token,
        true
      );

      await getOperationHandler(POST, 0)(mockReq, mockRes, mockNext);

      expect(mockReq.authorization_scheme).to.deep.equal({
        or: [{ discriminator: 'Contributor', clientId: selected }]
      });
      expect(membership).to.have.been.calledOnceWithExactly(selected, 5);
      expect(mockReq.contributor_id).to.equal(77);
      expect(mockNext).to.have.been.calledOnce;
    });
  }

  it('POST answers 403 to a caller who is not an active member of the contributor', async () => {
    await expectForbidden(
      POST,
      prepareContributorAuthorization({ clientId: 'selected-client', keyword: 'moose' }, {}, false)
    );
  });

  it('POST answers 403 when neither the request nor the token names a contributor', async () => {
    await expectForbidden(POST, prepareContributorAuthorization({ keyword: 'moose' }, {}, true));
  });

  it('POST returns the matching series of the authorized contributor', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const search = sinon.stub(SeriesService.prototype, 'getMatchedSeries').resolves(matchedSeries);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.contributor_id = 77;
    mockReq.body = { keyword: 'moose' };

    await getMatchedSeries()(mockReq, mockRes, mockNext);

    expect(search).to.have.been.calledOnceWithExactly(77, 'moose');
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal({ series: matchedSeries });
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(POST, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('POST rolls back and rethrows when the search fails', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new Error('Database unavailable');
    sinon.stub(SeriesService.prototype, 'getMatchedSeries').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.contributor_id = 77;
    mockReq.body = { keyword: 'moose' };

    try {
      await getMatchedSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  for (const [label, body] of [
    ['an empty keyword', { keyword: '' }],
    ['a keyword', { keyword: 'moose' }],
    ['a keyword and a clientId', { clientId: 'client', keyword: 'moose' }]
  ] as const) {
    it(`POST accepts a body with ${label}`, () => {
      const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));

      expect(validate(body), JSON.stringify(validate.errors)).to.be.true;
    });
  }

  for (const [label, body] of [
    ['no keyword', {}],
    ['a null keyword', { keyword: null }],
    ['a keyword over 200 characters', { keyword: 'x'.repeat(201) }],
    ['an empty clientId', { keyword: 'a', clientId: '' }],
    ['an unknown field', { keyword: 'a', client_id: 'client' }]
  ] as const) {
    it(`POST refuses a body with ${label}`, () => {
      const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));

      expect(validate(body)).to.be.false;
    });
  }
});
