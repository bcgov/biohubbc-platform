import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getSubmissionSeries, PUT, updateSubmissionSeries } from '.';
import { getRequestHandlerMocks, registerTransactionStubs } from '../../../../../__mocks__/db';
import {
  getOperationHandler,
  getParameterSchema,
  getRequestBodySchema,
  getResponseBodySchema
} from '../../../../../__mocks__/operation';
import { MAX_INTEGER_ID } from '../../../../../constants/database';
import { SYSTEM_ROLE } from '../../../../../constants/roles';
import { ApiConflictError, ApiNotFoundError } from '../../../../../errors/api-error';
import { ensureHTTPError } from '../../../../../errors/http-error';
import { SubmissionWithSeriesPath } from '../../../../../models/series';
import { authorizationDependencies } from '../../../../../request-handlers/security/authorization';
import { SeriesService } from '../../../../../services/series-service';
import { SubmissionService } from '../../../../../services/submission-service';

chai.use(sinonChai);

const adminScheme = {
  and: [{ validSystemRoles: [SYSTEM_ROLE.SYSTEM_ADMIN, SYSTEM_ROLE.DATA_ADMINISTRATOR], discriminator: 'SystemRole' }]
};

const filedSubmission: SubmissionWithSeriesPath = {
  submission_id: 7,
  name: 'Moose 2025',
  series_id: 3,
  series_path: [
    { series_id: 1, name: 'Moose Monitoring' },
    { series_id: 3, name: '2025' }
  ]
};

describe('paths/administrative/submission/{submissionId}/series', () => {
  afterEach(() => sinon.restore());

  for (const [name, operation] of Object.entries({ PUT, GET })) {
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

    it(`accepts a submissionId from 1 to the largest integer id on ${name}`, () => {
      const validate = new Ajv({ strict: false }).compile(getParameterSchema(operation, 'submissionId'));

      expect(validate(1)).to.be.true;
      expect(validate(MAX_INTEGER_ID)).to.be.true;
      expect(validate(0)).to.be.false;
      expect(validate(MAX_INTEGER_ID + 1)).to.be.false;
      expect(validate('abc')).to.be.false;
    });
  }

  it('requires a seriesId that is an integer id or null', () => {
    const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(PUT));

    expect(validate({ seriesId: 4 })).to.be.true;
    expect(validate({ seriesId: MAX_INTEGER_ID })).to.be.true;
    expect(validate({ seriesId: null })).to.be.true;
    expect(validate({})).to.be.false;
    expect(validate({ seriesId: 0 })).to.be.false;
    expect(validate({ seriesId: MAX_INTEGER_ID + 1 })).to.be.false;
    expect(validate({ seriesId: '4' })).to.be.false;
    expect(validate({ seriesId: 4, contributorId: 1 })).to.be.false;
  });

  it('takes an optional fromSeriesId that is an integer id', () => {
    const validate = new Ajv({ strict: false }).compile(getRequestBodySchema(PUT));

    expect(validate({ seriesId: null, fromSeriesId: 3 })).to.be.true;
    expect(validate({ seriesId: 4, fromSeriesId: MAX_INTEGER_ID })).to.be.true;
    expect(validate({ seriesId: null, fromSeriesId: null })).to.be.false;
    expect(validate({ seriesId: null, fromSeriesId: 0 })).to.be.false;
    expect(validate({ seriesId: null, fromSeriesId: MAX_INTEGER_ID + 1 })).to.be.false;
    expect(validate({ seriesId: null, fromSeriesId: '3' })).to.be.false;
  });

  it('PUT files the submission in the series and answers 204 with no body', async () => {
    const { commit, release } = registerTransactionStubs();
    const update = sinon.stub(SubmissionService.prototype, 'updateSubmissionSeries').resolves();
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };
    mockReq.body = { seriesId: 9 };

    await updateSubmissionSeries()(mockReq, mockRes, mockNext);

    expect(update).to.have.been.calledOnceWithExactly(7, 9, undefined);
    expect(mockRes.statusValue).to.equal(204);
    expect(mockRes.send).to.have.been.calledOnceWithExactly();
    expect(commit).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('PUT removes the submission from its series when seriesId is null', async () => {
    registerTransactionStubs();
    const update = sinon.stub(SubmissionService.prototype, 'updateSubmissionSeries').resolves();
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };
    mockReq.body = { seriesId: null };

    await updateSubmissionSeries()(mockReq, mockRes, mockNext);

    expect(update.firstCall.args).to.deep.equal([7, null, undefined]);
    expect(mockRes.statusValue).to.equal(204);
  });

  it('PUT passes on the series the caller last saw the submission in', async () => {
    registerTransactionStubs();
    const update = sinon.stub(SubmissionService.prototype, 'updateSubmissionSeries').resolves();
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };
    mockReq.body = { seriesId: null, fromSeriesId: 3 };

    await updateSubmissionSeries()(mockReq, mockRes, mockNext);

    expect(update.firstCall.args).to.deep.equal([7, null, 3]);
    expect(mockRes.statusValue).to.equal(204);
  });

  it('passes a series of another contributor through as a conflict', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiConflictError('Series belongs to another contributor');
    sinon.stub(SubmissionService.prototype, 'updateSubmissionSeries').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };
    mockReq.body = { seriesId: 9 };

    try {
      await updateSubmissionSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('passes a missing submission through as not found', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiNotFoundError('Submission not found');
    sinon.stub(SubmissionService.prototype, 'updateSubmissionSeries').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };
    mockReq.body = { seriesId: 9 };

    try {
      await updateSubmissionSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('GET declares a 200 body that holds the submission with a series path or with none', () => {
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));

    expect(validate(filedSubmission)).to.be.true;
    expect(validate({ ...filedSubmission, series_id: null, series_path: null })).to.be.true;
    expect(validate({ ...filedSubmission, team_id: 'x' })).to.be.false;
    expect(validate({ submission_id: 7, name: 'Moose 2025', series_id: null })).to.be.false;
  });

  it('GET answers 200 with the submission and its series path', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const get = sinon.stub(SeriesService.prototype, 'getSubmissionWithSeriesPath').resolves(filedSubmission);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };

    await getSubmissionSeries()(mockReq, mockRes, mockNext);

    expect(get).to.have.been.calledOnceWithExactly(7);
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal(filedSubmission);
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('GET rolls back and passes a missing submission through as not found', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiNotFoundError('Submission not found');
    sinon.stub(SeriesService.prototype, 'getSubmissionWithSeriesPath').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { submissionId: '7' };

    try {
      await getSubmissionSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });
});
