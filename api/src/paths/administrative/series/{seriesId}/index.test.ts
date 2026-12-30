import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getSeries } from '.';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../../__mocks__/db';
import { getOperationHandler, getParameterSchema, getResponseBodySchema } from '../../../../__mocks__/operation';
import { MAX_INTEGER_ID } from '../../../../constants/database';
import { SYSTEM_ROLE } from '../../../../constants/roles';
import { ApiNotFoundError } from '../../../../errors/api-error';
import { ensureHTTPError } from '../../../../errors/http-error';
import { SeriesWithPath } from '../../../../models/series';
import { authorizationDependencies } from '../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../services/series-service';

chai.use(sinonChai);

const adminScheme = {
  and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR], discriminator: 'SystemRole' }]
};

const series: SeriesWithPath = {
  series_id: 31,
  parent_series_id: 9,
  contributor_id: 4,
  contributor_name: 'SIMS',
  name: 'Spring',
  description: null,
  depth: 3,
  can_have_subseries: false,
  path: [
    { series_id: 3, name: 'Moose' },
    { series_id: 9, name: '2025' },
    { series_id: 31, name: 'Spring' }
  ]
};

describe('paths/administrative/series/{seriesId}', () => {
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

  it('accepts a seriesId from 1 to the largest integer id', () => {
    const validate = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'seriesId'));

    expect(validate(1)).to.be.true;
    expect(validate(MAX_INTEGER_ID)).to.be.true;
    expect(validate(0)).to.be.false;
    expect(validate(MAX_INTEGER_ID + 1)).to.be.false;
  });

  it('GET returns the series with its depth and path', async () => {
    const { commit, release } = registerTransactionStubs();
    const get = sinon.stub(SeriesService.prototype, 'getSeries').resolves(series);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '31' };

    await getSeries()(mockReq, mockRes, mockNext);

    expect(get).to.have.been.calledOnceWithExactly(31);
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql({ series });
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('rolls back, releases and passes the service error through', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiNotFoundError('Series not found');
    sinon.stub(SeriesService.prototype, 'getSeries').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '31' };

    try {
      await getSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });
});
