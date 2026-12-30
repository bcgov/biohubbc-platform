import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getAssignableSubmissions, POST } from '.';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../../../../__mocks__/db';
import {
  getOperationHandler,
  getRequestBodySchema,
  getResponseBodySchema
} from '../../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../../constants/roles';
import { ApiNotFoundError } from '../../../../../../errors/api-error';
import { ensureHTTPError } from '../../../../../../errors/http-error';
import { SubmissionWithSeriesPath } from '../../../../../../models/series';
import { authorizationDependencies } from '../../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../../services/series-service';

chai.use(sinonChai);

const adminScheme = {
  and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR], discriminator: 'SystemRole' }]
};

const submissions: SubmissionWithSeriesPath[] = [
  { submission_id: 12, name: 'Moose 2024', series_id: null, series_path: null },
  {
    submission_id: 13,
    name: 'Moose 2025',
    series_id: 9,
    series_path: [
      { series_id: 3, name: 'Moose' },
      { series_id: 9, name: '2025' }
    ]
  }
];

describe('paths/administrative/series/{seriesId}/submission/search', () => {
  afterEach(() => sinon.restore());

  for (const [name, operation] of Object.entries({ POST })) {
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

  it('requires a keyword of at most 200 characters, which may be empty', () => {
    const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(POST));

    expect(validate({ keyword: '' })).to.be.true;
    expect(validate({ keyword: 'moose' })).to.be.true;
    expect(validate({})).to.be.false;
    expect(validate({ keyword: 'x'.repeat(201) })).to.be.false;
    expect(validate({ keyword: 'moose', page: 1 })).to.be.false;
  });

  it('POST returns the submissions that can be added, each with its current series path', async () => {
    const { commit, release } = registerTransactionStubs();
    const search = sinon.stub(SeriesService.prototype, 'getAssignableSubmissions').resolves(submissions);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };
    mockReq.body = { keyword: 'moose' };

    await getAssignableSubmissions()(mockReq, mockRes, mockNext);

    expect(search).to.have.been.calledOnceWithExactly(7, 'moose');
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql({ submissions });
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(POST, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('rolls back, releases and passes the service error through', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiNotFoundError('Series not found');
    sinon.stub(SeriesService.prototype, 'getAssignableSubmissions').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };
    mockReq.body = { keyword: 'moose' };

    try {
      await getAssignableSubmissions()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });
});
