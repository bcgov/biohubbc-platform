import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getSeriesSubmissionList } from '.';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../../../__mocks__/db';
import { getOperationHandler, getParameterSchema, getResponseBodySchema } from '../../../../../__mocks__/operation';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { ApiNotFoundError } from '../../../../../errors/api-error';
import { ensureHTTPError } from '../../../../../errors/http-error';
import { SubmissionWithUploadCount } from '../../../../../models/series';
import { authorizationDependencies } from '../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../services/series-service';
import { ApiPaginationResults } from '../../../../../zod-schema/pagination';

chai.use(sinonChai);

const adminScheme = {
  and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR], discriminator: 'SystemRole' }]
};

const submissionPage: { submissions: SubmissionWithUploadCount[]; pagination: ApiPaginationResults } = {
  submissions: [
    {
      submission_id: 12,
      name: 'Moose survey',
      submitted_timestamp: '2026-10-01T00:00:00.000Z',
      upload_count: 2
    }
  ],
  pagination: { total: 11, per_page: 10, current_page: 2, last_page: 2, sort: 'upload_count', order: 'asc' }
};

describe('paths/administrative/series/{seriesId}/submission', () => {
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

  it('accepts exactly the listed sort columns and defaults to the submitted date', () => {
    const sort = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'sort'));
    expect(sort('submission_id')).to.be.true;
    expect(sort('name')).to.be.true;
    expect(sort('submitted_timestamp')).to.be.true;
    expect(sort('upload_count')).to.be.true;
    expect(sort('publish_timestamp')).to.be.false;
    expect(sort.schema).to.have.property('default', 'submitted_timestamp');
  });

  it("GET returns the requested page of the series' submissions with their upload counts", async () => {
    const { commit, release } = registerTransactionStubs();
    const list = sinon.stub(SeriesService.prototype, 'getSeriesSubmissionList').resolves(submissionPage);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };
    mockReq.query = { page: '2', limit: '10', sort: 'upload_count', order: 'asc' };

    await getSeriesSubmissionList()(mockReq, mockRes, mockNext);

    expect(list).to.have.been.calledOnceWithExactly(7, { page: 2, limit: 10, sort: 'upload_count', order: 'asc' });
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql(submissionPage);
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('rolls back, releases and passes the service error through', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiNotFoundError('Series not found');
    sinon.stub(SeriesService.prototype, 'getSeriesSubmissionList').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };

    try {
      await getSeriesSubmissionList()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });
});
