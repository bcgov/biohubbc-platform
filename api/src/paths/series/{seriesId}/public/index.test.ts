import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getPublicSeries } from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../__mocks__/db';
import { getParameterSchema, getResponseBodySchema } from '../../../../__mocks__/operation';
import { MAX_INTEGER_ID } from '../../../../constants/database';
import * as db from '../../../../database/db';
import { ApiNotFoundError } from '../../../../errors/api-error';
import { ensureHTTPError } from '../../../../errors/http-error';
import { PublicSeriesWithSubseries } from '../../../../models/series';
import { SeriesService } from '../../../../services/series-service';

chai.use(sinonChai);

const publicSeries: PublicSeriesWithSubseries = {
  series: {
    series_id: 11,
    name: '2025',
    description: null,
    path: [
      { series_id: 4, name: 'Moose Monitoring' },
      { series_id: 11, name: '2025' }
    ]
  },
  subseries: [{ series_id: 12, name: 'Spring', description: 'Spring flights' }]
};

/**
 * Register a mock connection as the API user's, and prepare a request for series 11 that carries no token.
 *
 * @return The request handler mocks, the stub that hands out the connection, and the stubs that end its transaction.
 */
function prepareAnonymousRequest() {
  const stubs = {
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub().resolves()
  };
  const getConnection = sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(getMockDBConnection(stubs));

  const mocks = getRequestHandlerMocks();
  mocks.mockReq.params = { seriesId: '11' };

  return { ...mocks, ...stubs, getConnection };
}

describe('paths/series/{seriesId}/public', () => {
  afterEach(() => sinon.restore());

  it('is open to anyone: the operation is the handler alone and declares no security', () => {
    expect(GET).to.have.lengthOf(1);
    expect(GET.apiDoc?.security).to.be.undefined;
  });

  it('answers an anonymous request on the API user connection with the series and its subseries', async () => {
    const { mockReq, mockRes, mockNext, getConnection, commit, rollback, release } = prepareAnonymousRequest();
    const read = sinon.stub(SeriesService.prototype, 'getPublicSeries').resolves(publicSeries);

    await getPublicSeries()(mockReq, mockRes, mockNext);

    expect(getConnection).to.have.been.calledOnce;
    expect(read).to.have.been.calledOnceWithExactly(11);
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal(publicSeries);
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('tells clients never to store the response', async () => {
    const { mockReq, mockRes, mockNext } = prepareAnonymousRequest();
    sinon.stub(SeriesService.prototype, 'getPublicSeries').resolves(publicSeries);

    await getPublicSeries()(mockReq, mockRes, mockNext);

    expect(mockRes.setHeader).to.have.been.calledOnceWithExactly('Cache-Control', 'no-store');
  });

  for (const { label, body } of [
    { label: 'a series with subseries and no description', body: publicSeries },
    {
      label: 'a described series with no subseries',
      body: { series: { ...publicSeries.series, description: 'Annual surveys' }, subseries: [] }
    }
  ]) {
    it(`answers with a body the response schema accepts for ${label}`, async () => {
      const { mockReq, mockRes, mockNext } = prepareAnonymousRequest();
      sinon.stub(SeriesService.prototype, 'getPublicSeries').resolves(body);

      await getPublicSeries()(mockReq, mockRes, mockNext);

      const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
      expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    });
  }

  it('rolls back and passes on the 404 of a series that is missing, ended or not public', async () => {
    const { mockReq, mockRes, mockNext, commit, rollback, release } = prepareAnonymousRequest();
    const failure = new ApiNotFoundError('Series not found');
    sinon.stub(SeriesService.prototype, 'getPublicSeries').rejects(failure);

    try {
      await getPublicSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
      expect(ensureHTTPError(error).status).to.equal(404);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('takes the series id as a positive integer an id column can hold', () => {
    const validate = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'seriesId'));

    expect([1, MAX_INTEGER_ID, 0, MAX_INTEGER_ID + 1, 1.5, 'abc'].map((value) => validate(value))).to.deep.equal([
      true,
      true,
      false,
      false,
      false,
      false
    ]);
  });
});
