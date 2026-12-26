import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { createSeries, GET, getSeriesList, POST } from '.';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../__mocks__/db';
import {
  getOperationHandler,
  getParameterSchema,
  getRequestBodySchema,
  getResponseBodySchema
} from '../../../__mocks__/operation';
import { MAX_INTEGER_ID } from '../../../constants/database';
import { SYSTEM_ROLE } from '../../../constants/roles';
import { ApiConflictError } from '../../../errors/api-error';
import { ensureHTTPError } from '../../../errors/http-error';
import { SeriesWithCounts, SeriesWithPath } from '../../../models/series';
import { authorizationDependencies } from '../../../request-handlers/security/authorization';
import { SeriesService } from '../../../services/series-service';
import { ApiPaginationResults } from '../../../zod-schema/pagination';

chai.use(sinonChai);

const adminScheme = {
  and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR], discriminator: 'SystemRole' }]
};

const submitter = { guid: 'ABC', identifier: 'user', identitySource: 'IDIR' };

const seriesPage: { series: SeriesWithCounts[]; pagination: ApiPaginationResults } = {
  series: [
    {
      series_id: 9,
      name: 'Moose',
      description: null,
      contributor_id: 4,
      contributor_name: 'SIMS',
      subseries_count: 2,
      submission_count: 1
    }
  ],
  pagination: { total: 11, per_page: 10, current_page: 2, last_page: 2, sort: 'contributor_name', order: 'desc' }
};

const series: SeriesWithPath = {
  series_id: 31,
  parent_series_id: 9,
  contributor_id: 4,
  contributor_name: 'SIMS',
  name: '2025',
  description: 'Spring surveys',
  depth: 2,
  can_have_subseries: true,
  path: [
    { series_id: 9, name: 'Moose' },
    { series_id: 31, name: '2025' }
  ]
};

describe('paths/administrative/series', () => {
  afterEach(() => sinon.restore());

  for (const [name, operation] of Object.entries({ GET, POST })) {
    it(`lets system and data administrators through to ${name}`, async () => {
      sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      await getOperationHandler(operation, 0)(mockReq, mockRes, mockNext);

      expect(mockReq.authorization_scheme).to.deep.equal(adminScheme);
      expect(mockNext).to.have.been.calledOnce;
    });

    it(`answers 403 to a caller who is neither, before ${name} runs`, async () => {
      sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(false);
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      try {
        await getOperationHandler(operation, 0)(mockReq, mockRes, mockNext);
        expect.fail('Expected forbidden');
      } catch (error) {
        expect(ensureHTTPError(error).status).to.equal(403);
      }

      expect(mockNext).to.have.callCount(0);
    });
  }

  it('accepts exactly the listed sort columns, bounds the page size and limits the keyword length', () => {
    const sort = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'sort'));
    expect(sort('name')).to.be.true;
    expect(sort('contributor_name')).to.be.true;
    expect(sort('subseries_count')).to.be.true;
    expect(sort('submission_count')).to.be.true;
    expect(sort('series_id')).to.be.false;

    const limit = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'limit'));
    expect(limit(0)).to.be.false;
    expect(limit(201)).to.be.false;
    expect(limit(25)).to.be.true;
    expect(new Ajv({ strict: false }).compile(getParameterSchema(GET, 'page'))(0)).to.be.false;

    const keyword = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'keyword'));
    expect(keyword('x'.repeat(200))).to.be.true;
    expect(keyword('x'.repeat(201))).to.be.false;
  });

  it('GET returns the requested page of root series and commits before releasing', async () => {
    const { commit, release } = registerTransactionStubs();
    const list = sinon.stub(SeriesService.prototype, 'getSeriesList').resolves(seriesPage);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.query = { keyword: 'moose', page: '2', limit: '10', sort: 'contributor_name', order: 'desc' };

    await getSeriesList()(mockReq, mockRes, mockNext);

    expect(list).to.have.been.calledOnceWithExactly(
      { keyword: 'moose' },
      { page: 2, limit: 10, sort: 'contributor_name', order: 'desc' }
    );
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql(seriesPage);
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('GET lists every root series on the first page when no query is sent', async () => {
    registerTransactionStubs();
    const list = sinon.stub(SeriesService.prototype, 'getSeriesList').resolves(seriesPage);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    await getSeriesList()(mockReq, mockRes, mockNext);

    expect(list.firstCall.args).to.deep.equal([
      { keyword: undefined },
      { page: 1, limit: 25, sort: undefined, order: undefined }
    ]);
  });

  it('GET rolls back, releases and passes the service error through', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new Error('Database unavailable');
    sinon.stub(SeriesService.prototype, 'getSeriesList').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

    try {
      await getSeriesList()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('POST accepts a root series and a subseries request and rejects a request without a parent, with a blank or over-long name, an unknown field or more than 100 submitters', () => {
    const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));
    const root = { contributorId: 4, name: 'Moose', parentSeriesId: null };

    expect(validate(root)).to.be.true;
    expect(
      validate({
        contributorId: 4,
        name: '2025',
        description: 'Spring',
        parentSeriesId: 9,
        submitters: [submitter]
      })
    ).to.be.true;
    expect(validate({ contributorId: 4, name: 'Moose' })).to.be.false;
    expect(validate({ ...root, name: '' })).to.be.false;
    expect(validate({ ...root, name: 'x'.repeat(201) })).to.be.false;
    expect(validate({ ...root, description: 'x'.repeat(3001) })).to.be.false;
    expect(validate({ ...root, contributorId: 0 })).to.be.false;
    expect(validate({ ...root, clientId: 'SIMS' })).to.be.false;
    expect(validate({ ...root, submitters: new Array(101).fill(submitter) })).to.be.false;
  });

  for (const field of ['contributorId', 'parentSeriesId']) {
    it(`POST accepts a ${field} up to the largest integer id and refuses a larger one`, () => {
      const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));
      const root = { contributorId: 4, name: 'Moose', parentSeriesId: null };

      expect(validate({ ...root, [field]: MAX_INTEGER_ID })).to.be.true;
      expect(validate({ ...root, [field]: MAX_INTEGER_ID + 1 })).to.be.false;
    });
  }

  for (const field of ['guid', 'identifier']) {
    it(`POST accepts a submitter ${field} of up to 200 characters`, () => {
      const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));
      const root = { contributorId: 4, name: 'Moose', parentSeriesId: null };

      expect(validate({ ...root, submitters: [{ ...submitter, [field]: 'x'.repeat(200) }] })).to.be.true;
      expect(validate({ ...root, submitters: [{ ...submitter, [field]: 'x'.repeat(201) }] })).to.be.false;
    });
  }

  it('POST creates the series for the named contributor and answers 201 with it', async () => {
    const { commit, release } = registerTransactionStubs();
    const create = sinon.stub(SeriesService.prototype, 'createSeries').resolves(series);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = {
      contributorId: 4,
      name: '2025',
      description: 'Spring surveys',
      parentSeriesId: 9,
      submitters: [submitter]
    };

    await createSeries()(mockReq, mockRes, mockNext);

    expect(create).to.have.been.calledOnceWithExactly(
      { contributor_id: 4, parent_series_id: 9, name: '2025', description: 'Spring surveys' },
      [submitter]
    );
    expect(mockRes.statusValue).to.equal(201);
    expect(mockRes.jsonValue).to.eql({ series });
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(POST, 201));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('POST stores no description and names no submitters when both are omitted', async () => {
    registerTransactionStubs();
    const create = sinon.stub(SeriesService.prototype, 'createSeries').resolves(series);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = { contributorId: 4, name: 'Moose', parentSeriesId: null };

    await createSeries()(mockReq, mockRes, mockNext);

    expect(create.firstCall.args).to.deep.equal([
      { contributor_id: 4, parent_series_id: null, name: 'Moose', description: null },
      []
    ]);
  });

  it('POST rolls back, releases and passes the service error through', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiConflictError('A series with this name already exists');
    sinon.stub(SeriesService.prototype, 'createSeries').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.body = { contributorId: 4, name: 'Moose', parentSeriesId: null };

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
});
