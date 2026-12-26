import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { createSeries, GET, getAccessibleSeriesList, POST } from '.';
import { expectForbidden, prepareContributorAuthorization } from '../../__mocks__/contributor-authorization';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../__mocks__/db';
import {
  getOperationHandler,
  getParameterSchema,
  getRequestBodySchema,
  getResponseBodySchema
} from '../../__mocks__/operation';
import { MAX_INTEGER_ID } from '../../constants/database';
import { ApiConflictError } from '../../errors/api-error';
import { AccessibleSeries, SeriesWithPath } from '../../models/series';
import { authorizationDependencies } from '../../request-handlers/security/authorization';
import { SeriesService } from '../../services/series-service';
import { ApiPaginationResults } from '../../zod-schema/pagination';

chai.use(sinonChai);

const submitter = { guid: 'user-guid', identifier: 'user', identitySource: 'IDIR' };

const series: SeriesWithPath = {
  series_id: 12,
  parent_series_id: 4,
  contributor_id: 77,
  contributor_name: 'selected-client',
  name: '2025',
  description: null,
  depth: 2,
  can_have_subseries: true,
  path: [
    { series_id: 4, name: 'Moose' },
    { series_id: 12, name: '2025' }
  ]
};

const accessibleSeriesPage: { series: AccessibleSeries[]; pagination: ApiPaginationResults } = {
  series: [
    {
      series_id: 12,
      name: '2025',
      contributor_name: 'SIMS',
      create_date: '2026-12-24T00:00:00.000Z',
      path: [
        { series_id: 4, name: 'Moose' },
        { series_id: 12, name: '2025' }
      ]
    }
  ],
  pagination: { total: 11, per_page: 10, current_page: 2, last_page: 2, sort: 'create_date', order: 'desc' }
};

describe('paths/series', () => {
  afterEach(() => sinon.restore());

  it('GET authorizes any system user', async () => {
    const authorize = sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);

    expect(authorize.firstCall.args[0].authorization_scheme).to.deep.equal({
      and: [{ discriminator: 'SystemUser' }]
    });
    expect(mockNext).to.have.been.calledOnce;
  });

  it('GET answers with the requested page of the series whose team the caller is on', async () => {
    const { commit, rollback, release } = registerTransactionStubs({ systemUserId: () => 42 });
    const list = sinon.stub(SeriesService.prototype, 'getAccessibleSeriesList').resolves(accessibleSeriesPage);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.query = { keyword: 'moose', page: '2', limit: '10', sort: 'create_date', order: 'desc' };

    await getAccessibleSeriesList()(mockReq, mockRes, mockNext);

    expect(list).to.have.been.calledOnceWithExactly(
      42,
      { keyword: 'moose' },
      { page: 2, limit: 10, sort: 'create_date', order: 'desc' }
    );
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal(accessibleSeriesPage);
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('GET rolls back and rethrows when the service fails', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new Error('Read failed');
    sinon.stub(SeriesService.prototype, 'getAccessibleSeriesList').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    try {
      await getAccessibleSeriesList()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('GET sorts by path, contributor name or created date, and by path when the request names no sort', () => {
    expect(getParameterSchema(GET, 'sort')).to.deep.equal({
      type: 'string',
      enum: ['path', 'contributor_name', 'create_date'],
      default: 'path'
    });
  });

  it('GET takes a keyword of up to 200 characters', () => {
    const validate = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'keyword'));

    expect(validate('x'.repeat(200))).to.be.true;
    expect(validate('x'.repeat(201))).to.be.false;
  });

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
        { ...client, name: 'Moose', parentSeriesId: null },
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
      prepareContributorAuthorization({ clientId: 'selected-client', name: 'Moose', parentSeriesId: null }, {}, false)
    );
  });

  it('POST answers 403 when neither the request nor the token names a contributor', async () => {
    await expectForbidden(POST, prepareContributorAuthorization({ name: 'Moose', parentSeriesId: null }, {}, true));
  });

  it('POST creates the series for the authorized contributor and answers 201 with it', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const create = sinon.stub(SeriesService.prototype, 'createSeries').resolves(series);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.contributor_id = 77;
    mockReq.body = {
      clientId: 'selected-client',
      name: '2025',
      description: 'Counts',
      parentSeriesId: 4,
      submitters: [submitter]
    };

    await createSeries()(mockReq, mockRes, mockNext);

    expect(create).to.have.been.calledOnceWithExactly(
      { contributor_id: 77, parent_series_id: 4, name: '2025', description: 'Counts' },
      [submitter]
    );
    expect(mockRes.statusValue).to.equal(201);
    expect(mockRes.jsonValue).to.deep.equal({ series });
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(POST, 201));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('POST creates a root series with no description and no submitters', async () => {
    registerTransactionStubs();
    const create = sinon.stub(SeriesService.prototype, 'createSeries').resolves(series);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.contributor_id = 77;
    mockReq.body = { name: 'Moose', parentSeriesId: null };

    await createSeries()(mockReq, mockRes, mockNext);

    expect(create.firstCall.args).to.deep.equal([
      { contributor_id: 77, parent_series_id: null, name: 'Moose', description: null },
      []
    ]);
  });

  it('POST rolls back and rethrows when the series is rejected', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiConflictError('A series with this name already exists');
    sinon.stub(SeriesService.prototype, 'createSeries').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.contributor_id = 77;
    mockReq.body = { name: 'Moose', parentSeriesId: null };

    try {
      await createSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  for (const [label, body] of [
    ['a root series', { name: 'Moose', parentSeriesId: null }],
    ['a subseries', { name: 'Moose', parentSeriesId: 4 }],
    ['the largest parentSeriesId', { name: 'Moose', parentSeriesId: MAX_INTEGER_ID }],
    [
      'every field',
      { clientId: 'client', name: 'Moose', description: null, parentSeriesId: 4, submitters: [submitter] }
    ]
  ] as const) {
    it(`POST accepts a body with ${label}`, () => {
      const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));

      expect(validate(body), JSON.stringify(validate.errors)).to.be.true;
    });
  }

  for (const [label, body] of [
    ['no parentSeriesId', { name: 'Moose' }],
    ['no name', { parentSeriesId: null }],
    ['an empty name', { name: '', parentSeriesId: null }],
    ['a name over 200 characters', { name: 'x'.repeat(201), parentSeriesId: null }],
    ['a description over 3000 characters', { name: 'Moose', description: 'x'.repeat(3001), parentSeriesId: null }],
    ['a parentSeriesId of 0', { name: 'Moose', parentSeriesId: 0 }],
    ['a parentSeriesId above the integer range', { name: 'Moose', parentSeriesId: MAX_INTEGER_ID + 1 }],
    ['a text parentSeriesId', { name: 'Moose', parentSeriesId: '4' }],
    ['an empty clientId', { name: 'Moose', parentSeriesId: null, clientId: '' }],
    ['an unknown field', { name: 'Moose', parentSeriesId: null, client_id: 'client' }],
    ['an incomplete submitter', { name: 'Moose', parentSeriesId: null, submitters: [{ guid: 'user-guid' }] }],
    ['over 100 submitters', { name: 'Moose', parentSeriesId: null, submitters: new Array(101).fill(submitter) }]
  ] as const) {
    it(`POST refuses a body with ${label}`, () => {
      const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));

      expect(validate(body)).to.be.false;
    });
  }
});
