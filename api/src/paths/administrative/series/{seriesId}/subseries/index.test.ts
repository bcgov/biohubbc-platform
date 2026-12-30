import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getSubseriesList } from '.';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../../../__mocks__/db';
import { getOperationHandler, getParameterSchema, getResponseBodySchema } from '../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { ApiNotFoundError } from '../../../../../errors/api-error';
import { ensureHTTPError } from '../../../../../errors/http-error';
import { SeriesWithCounts } from '../../../../../models/series';
import { authorizationDependencies } from '../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../services/series-service';
import { ApiPaginationResults } from '../../../../../zod-schema/pagination';

chai.use(sinonChai);

const adminScheme = {
  and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR], discriminator: 'SystemRole' }]
};

const subseriesPage: { series: SeriesWithCounts[]; pagination: ApiPaginationResults } = {
  series: [
    {
      series_id: 9,
      name: '2025',
      description: null,
      contributor_id: 4,
      contributor_name: 'SIMS',
      subseries_count: 2,
      submission_count: 1
    }
  ],
  pagination: { total: 1, per_page: 25, current_page: 1, last_page: 1, sort: undefined, order: undefined }
};

describe('paths/administrative/series/{seriesId}/subseries', () => {
  afterEach(() => sinon.restore());

  for (const [name, operation] of Object.entries({ GET })) {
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

  it("declares the series id and the root list's query parameters", () => {
    const names = (GET.apiDoc?.parameters ?? []).map((parameter) => 'name' in parameter && parameter.name);
    expect(names).to.deep.equal(['seriesId', 'page', 'limit', 'order', 'sort', 'keyword']);

    const sort = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'sort'));
    expect(sort('name')).to.be.true;
    expect(sort('contributor_name')).to.be.true;
    expect(sort('subseries_count')).to.be.true;
    expect(sort('submission_count')).to.be.true;
    expect(sort('series_id')).to.be.false;
  });

  it("GET returns the requested page of the series' subseries", async () => {
    const { commit, release } = registerTransactionStubs();
    const list = sinon.stub(SeriesService.prototype, 'getSubseriesList').resolves(subseriesPage);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };
    mockReq.query = { keyword: '20', page: '1', limit: '25' };

    await getSubseriesList()(mockReq, mockRes, mockNext);

    expect(list).to.have.been.calledOnceWithExactly(
      7,
      { keyword: '20' },
      { page: 1, limit: 25, sort: undefined, order: undefined }
    );
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql(subseriesPage);
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('rolls back, releases and passes the service error through', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiNotFoundError('Series not found');
    sinon.stub(SeriesService.prototype, 'getSubseriesList').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };

    try {
      await getSubseriesList()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });
});
