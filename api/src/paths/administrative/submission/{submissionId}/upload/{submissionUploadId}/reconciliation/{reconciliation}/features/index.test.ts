import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getReconciliationFeatures } from '.';
import { getMockDBConnection, getRequestHandlerMocks } from '../../../../../../../../../__mocks__/db';
import * as db from '../../../../../../../../../database/db';
import { SubmissionUploadService } from '../../../../../../../../../services/upload/submission-upload-service';

chai.use(sinonChai);

describe('getReconciliationFeatures', () => {
  afterEach(() => sinon.restore());

  it('returns a cursor page of features of the requested feature type for the outcome', async () => {
    const connection = getMockDBConnection();
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    sinon.stub(connection, 'open').resolves();
    sinon.stub(connection, 'commit').resolves();
    sinon.stub(connection, 'release').resolves();

    const page = {
      features: [
        {
          submission_id: 7,
          submission_feature_id: 20,
          uuid: '33333333-3333-4333-8333-333333333333',
          feature_type_id: 3,
          feature_type_name: 'survey',
          properties: { name: 'North' },
          is_secured: false,
          create_date: '2026-01-01T00:00:00.000Z'
        }
      ],
      properties: [],
      pagination: {
        limit: 10,
        sort: 'relevancy_score',
        order: 'desc' as const,
        next_cursor: null,
        previous_cursor: null
      }
    };
    const getData = sinon.stub(SubmissionUploadService.prototype, 'getSubmissionUploadFeaturePage').resolves(page);
    const { mockReq, mockRes } = getRequestHandlerMocks();
    mockReq.params = {
      submissionId: '16',
      submissionUploadId: '11111111-1111-4111-8111-111111111111',
      reconciliation: 'modified'
    };
    mockReq.query = { limit: '10', feature_type: 'survey' };

    await getReconciliationFeatures()(mockReq, mockRes, () => {});

    expect(getData).to.have.been.calledOnceWithExactly(
      16,
      mockReq.params.submissionUploadId,
      { featureTypeName: 'survey', reconciliation: 'modified' },
      { limit: 10, sort: 'relevancy_score', order: 'desc', boundary: undefined }
    );
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.eql(page);
    expect(connection.commit).to.have.been.calledOnce;
    expect(connection.release).to.have.been.calledOnce;
  });

  it('rolls back and releases when the read fails', async () => {
    const connection = getMockDBConnection();
    sinon.stub(db.dbDependencies, 'getDBConnection').returns(connection);
    sinon.stub(connection, 'open').resolves();
    sinon.stub(connection, 'rollback').resolves();
    sinon.stub(connection, 'release').resolves();
    sinon.stub(SubmissionUploadService.prototype, 'getSubmissionUploadFeaturePage').rejects(new Error('read failed'));
    const { mockReq, mockRes } = getRequestHandlerMocks();
    mockReq.params = {
      submissionId: '16',
      submissionUploadId: '11111111-1111-4111-8111-111111111111',
      reconciliation: 'new'
    };

    try {
      await getReconciliationFeatures()(mockReq, mockRes, () => {});
      expect.fail('Expected the read to fail');
    } catch (error) {
      expect((error as Error).message).to.equal('read failed');
    }

    expect(connection.rollback).to.have.been.calledOnce;
    expect(connection.release).to.have.been.calledOnce;
  });
});
