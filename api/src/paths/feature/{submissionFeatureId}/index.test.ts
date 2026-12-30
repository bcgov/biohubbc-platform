import Ajv from 'ajv';
import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import * as index from '.';
import { getMockDBConnection, getRequestHandlerMocks, registerTransactionStubs } from '../../../__mocks__/db';
import { getResponseBodySchema } from '../../../__mocks__/operation';
import * as db from '../../../database/db';
import { HTTP400, HTTPError } from '../../../errors/http-error';
import { SeriesPathItem } from '../../../models/series';
import { SubmissionFeature } from '../../../repositories/submission-repository';
import { GetPublicSubmissionFeatureSchema, GetSubmissionFeatureSchema } from '../../../schemas/submission-feature';
import { SeriesService } from '../../../services/series-service';
import { SubmissionFeatureService } from '../../../services/submission-feature-service';

chai.use(sinonChai);

const mockFeature: SubmissionFeature = {
  submission_feature_id: 1,
  uuid: '123e4567-e89b-12d3-a456-426614174000',
  urn: 'urn:1:feature:1',
  create_date: '2026-01-02T12:00:00.000Z',
  submission_id: 1,
  feature_type_id: 1,
  source_id: null,
  successor_submission_feature_id: null,
  terminal_submission_feature_id: 1,
  feature_type_name: 'sample_site',
  contributor_name: 'SIMS',
  secured: true,
  security_reasons: ['Moose']
};

const seriesPath: SeriesPathItem[] = [
  { series_id: 1, name: 'Moose Monitoring' },
  { series_id: 2, name: '2025' },
  { series_id: 3, name: 'Winter' }
];

describe('index', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('getSubmissionFeatureById', () => {
    it('rethrows the feature lookup error before the series path is read', async () => {
      const { commit, rollback, release } = registerTransactionStubs();

      const getSubmissionFeatureByIdStub = sinon
        .stub(SubmissionFeatureService.prototype, 'getSubmissionFeatureById')
        .throws(new HTTP400('Error', ['Error']));
      const findSeriesPathStub = sinon
        .stub(SeriesService.prototype, 'findPublicSeriesPathBySubmissionFeatureId')
        .resolves(seriesPath);

      const requestHandler = index.getSubmissionFeatureById();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      mockReq.keycloak_token = {};
      mockReq.params = {
        submissionFeatureId: '1'
      };

      try {
        await requestHandler(mockReq, mockRes, mockNext);
        expect.fail('Expected error to be thrown');
      } catch (error) {
        expect((error as HTTPError).status).to.equal(400);
        expect((error as HTTPError).message).to.equal('Error');
      }

      expect(getSubmissionFeatureByIdStub).to.have.been.calledOnceWithExactly(1);
      expect(findSeriesPathStub).to.have.callCount(0);
      expect(commit).to.have.callCount(0);
      expect(rollback).to.have.been.calledOnce;
      expect(release).to.have.been.calledOnce;
    });

    it('returns the feature beside the public series path of its submission', async () => {
      const { commit, rollback, release } = registerTransactionStubs();

      const getSubmissionFeatureByIdStub = sinon
        .stub(SubmissionFeatureService.prototype, 'getSubmissionFeatureById')
        .resolves(mockFeature);
      const findSeriesPathStub = sinon
        .stub(SeriesService.prototype, 'findPublicSeriesPathBySubmissionFeatureId')
        .resolves(seriesPath);

      const requestHandler = index.getSubmissionFeatureById();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      mockReq.keycloak_token = {};
      mockReq.params = {
        submissionFeatureId: '1'
      };

      await requestHandler(mockReq, mockRes, mockNext);

      expect(getSubmissionFeatureByIdStub).to.have.been.calledOnceWithExactly(1);
      expect(findSeriesPathStub).to.have.been.calledOnceWithExactly(1);
      expect(findSeriesPathStub).to.have.been.calledAfter(getSubmissionFeatureByIdStub);
      expect(mockRes.statusValue).to.eql(200);
      expect(mockRes.jsonValue).to.eql({ feature: mockFeature, series_path: seriesPath });
      expect(commit).to.have.been.calledOnce;
      expect(rollback).to.have.callCount(0);
      expect(release).to.have.been.calledOnce;
      expect(release).to.have.been.calledAfter(commit);
    });

    it('returns a null series path for a feature outside any public series', async () => {
      registerTransactionStubs();
      sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionFeatureById').resolves(mockFeature);
      sinon.stub(SeriesService.prototype, 'findPublicSeriesPathBySubmissionFeatureId').resolves(null);

      const requestHandler = index.getSubmissionFeatureById();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      mockReq.keycloak_token = {};
      mockReq.params = {
        submissionFeatureId: '1'
      };

      await requestHandler(mockReq, mockRes, mockNext);

      expect(mockRes.statusValue).to.eql(200);
      expect(mockRes.jsonValue).to.eql({ feature: mockFeature, series_path: null });
    });

    it('rolls back and releases the connection when the series path cannot be read', async () => {
      const { commit, rollback, release } = registerTransactionStubs();
      const failure = new Error('series path failed');
      sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionFeatureById').resolves(mockFeature);
      sinon.stub(SeriesService.prototype, 'findPublicSeriesPathBySubmissionFeatureId').rejects(failure);

      const requestHandler = index.getSubmissionFeatureById();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      mockReq.keycloak_token = {};
      mockReq.params = {
        submissionFeatureId: '1'
      };

      try {
        await requestHandler(mockReq, mockRes, mockNext);
        expect.fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.equal(failure);
      }

      expect(commit).to.have.callCount(0);
      expect(rollback).to.have.been.calledOnce;
      expect(release).to.have.been.calledOnce;
    });

    it('uses the API user connection for anonymous (no token) requests', async () => {
      const dbConnectionObj = getMockDBConnection();
      const getAPIUserDBConnectionStub = sinon
        .stub(db.dbDependencies, 'getAPIUserDBConnection')
        .returns(dbConnectionObj);
      const getDBConnectionStub = sinon.stub(db.dbDependencies, 'getDBConnection').returns(dbConnectionObj);

      sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionFeatureById').resolves(mockFeature);
      sinon.stub(SeriesService.prototype, 'findPublicSeriesPathBySubmissionFeatureId').resolves(null);
      const requestHandler = index.getSubmissionFeatureById();
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();

      // No keycloak_token on the request => anonymous caller reading an unsecured feature.
      mockReq.params = {
        submissionFeatureId: '1'
      };

      await requestHandler(mockReq, mockRes, mockNext);

      expect(getAPIUserDBConnectionStub).to.have.been.calledOnce;
      expect(getDBConnectionStub).to.have.callCount(0);
      expect(mockRes.statusValue).to.eql(200);
    });
  });

  describe('response schema', () => {
    it('declares the feature as the other feature routes do, and a series path beside it', () => {
      expect(getResponseBodySchema(index.GET, 200)).to.equal(GetPublicSubmissionFeatureSchema);
      expect(GetPublicSubmissionFeatureSchema.required).to.deep.equal(['feature', 'series_path']);
      expect(GetPublicSubmissionFeatureSchema.properties?.feature).to.equal(
        GetSubmissionFeatureSchema.properties?.feature
      );
    });

    it('accepts a three-level path and a null path, and rejects a body without one', () => {
      const ajv = new Ajv({ strict: false, formats: { uuid: true, 'date-time': true } });
      const validate = ajv.compile(getResponseBodySchema(index.GET, 200));

      expect(validate({ feature: mockFeature, series_path: seriesPath }), JSON.stringify(validate.errors)).to.be.true;
      expect(validate({ feature: mockFeature, series_path: null }), JSON.stringify(validate.errors)).to.be.true;
      expect(validate({ feature: mockFeature })).to.be.false;
      expect(validate({ feature: mockFeature, series_path: [{ series_id: 1, name: 'Moose', description: 'x' }] })).to.be
        .false;
    });
  });
});
