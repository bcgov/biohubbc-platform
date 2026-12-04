import { expect } from 'chai';
import sinon from 'sinon';
import { getMockDBConnection } from '../../__mocks__/db';
import { ApiNotFoundError } from '../../errors/api-error';
import { SubmissionFeatureReconciliationRepository } from '../../repositories/reconciliation/submission-feature-reconciliation-repository';
import { SubmissionService } from '../submission-service';
import { SubmissionUploadService } from '../upload/submission-upload-service';
import { SubmissionUploadReconciliationService } from './submission-upload-reconciliation-service';

const UPLOAD_ID = '550e8400-e29b-41d4-a716-446655440000';

const UPLOAD = {
  submission_upload_id: UPLOAD_ID,
  submission_id: 9,
  upload_id: '660e8400-e29b-41d4-a716-446655440000',
  team_id: '880e8400-e29b-41d4-a716-446655440000',
  ticket_id: '770e8400-e29b-41d4-a716-446655440000',
  blueprint_id: 1,
  status: 'indexed' as const,
  decision: 'pending' as const
};

describe('SubmissionUploadReconciliationService', () => {
  afterEach(() => sinon.restore());

  function stubUpload() {
    sinon.stub(SubmissionUploadService.prototype, 'getSubmissionUpload').resolves(UPLOAD);
    sinon.stub(SubmissionService.prototype, 'lockSubmissionFeatureStateForSubmissionId').resolves();
  }

  it('replaces source identity errors and returns the invalid feature occurrence count', async () => {
    const replaceErrors = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'replaceSourceIdentityErrors')
      .resolves(3);
    const service = new SubmissionUploadReconciliationService(getMockDBConnection());

    expect(await service.validateSubmissionFeatureSourceIdentity(UPLOAD_ID)).to.equal(3);
    expect(replaceErrors).to.have.been.calledOnceWithExactly(UPLOAD_ID);
  });

  it('classifies an upload under the feature-state lock', async () => {
    stubUpload();
    sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'findPredecessorSubmissionUploadId')
      .resolves('predecessor-upload-id');
    const reconcile = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'reconcileSubmissionFeatures')
      .resolves();
    const service = new SubmissionUploadReconciliationService(getMockDBConnection());

    expect(await service.reconcileSubmissionFeatures(UPLOAD_ID)).to.equal('predecessor-upload-id');
    expect(reconcile).to.have.been.calledWith(UPLOAD_ID, 9, 'predecessor-upload-id');
  });

  it('returns immutable reconciliation overview counts for the requested submission upload', async () => {
    const getUpload = sinon
      .stub(SubmissionUploadService.prototype, 'getSubmissionUploadBySubmissionId')
      .resolves(UPLOAD);
    const getCounts = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'getSubmissionFeatureReconciliationOverviewCounts')
      .resolves({ new: 4, modified: 2, unmodified: 7 });
    const service = new SubmissionUploadReconciliationService(getMockDBConnection());

    expect(await service.getSubmissionFeatureReconciliationCounts(9, UPLOAD_ID)).to.eql({
      new: 4,
      modified: 2,
      unmodified: 7
    });
    expect(getCounts).to.have.been.calledOnceWithExactly(UPLOAD_ID);
    expect(getUpload).to.have.been.calledOnceWithExactly(9, UPLOAD_ID);
  });

  it('rejects reconciliation counts when the upload belongs to another submission', async () => {
    sinon
      .stub(SubmissionUploadService.prototype, 'getSubmissionUploadBySubmissionId')
      .rejects(new ApiNotFoundError('Submission upload not found'));
    const service = new SubmissionUploadReconciliationService(getMockDBConnection());

    try {
      await service.getSubmissionFeatureReconciliationCounts(10, UPLOAD_ID);
      expect.fail('Expected submission upload ownership check to fail');
    } catch (error) {
      expect(error).to.be.instanceOf(ApiNotFoundError);
    }
  });

  it('pages raw feature data with the count of the same outcome and feature type as its total', async () => {
    const getUpload = sinon
      .stub(SubmissionUploadService.prototype, 'getSubmissionUploadBySubmissionId')
      .resolves(UPLOAD);
    const overviewCounts = sinon.stub(
      SubmissionFeatureReconciliationRepository.prototype,
      'getSubmissionFeatureReconciliationOverviewCounts'
    );
    const features = [{ submission_feature_id: 5, data: { id: 'A' } }];
    const getData = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'getReconciliationFeatureData')
      .resolves(features);
    const getCount = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'getReconciliationFeatureDataCount')
      .resolves(12);
    const service = new SubmissionUploadReconciliationService(getMockDBConnection());
    const scope = { submissionId: 9, submissionUploadId: UPLOAD_ID, reconciliation: 'modified' as const };
    const filters = { featureTypeName: 'observation' };
    const pagination = { page: 2, limit: 10 };

    expect(await service.getReconciliationFeatureData(scope, filters, pagination)).to.eql({
      features,
      pagination: { total: 12, per_page: 10, current_page: 2, last_page: 2, sort: undefined, order: undefined }
    });
    expect(getData).to.have.been.calledOnceWithExactly(scope, filters, pagination);
    expect(getCount).to.have.been.calledOnceWithExactly(scope, filters);
    expect(overviewCounts).to.not.have.been.called;
    expect(getUpload).to.have.been.calledOnceWithExactly(9, UPLOAD_ID);
  });

  it('rejects raw feature data when the upload belongs to another submission', async () => {
    sinon
      .stub(SubmissionUploadService.prototype, 'getSubmissionUploadBySubmissionId')
      .rejects(new ApiNotFoundError('Submission upload not found'));
    const getData = sinon.stub(SubmissionFeatureReconciliationRepository.prototype, 'getReconciliationFeatureData');
    const service = new SubmissionUploadReconciliationService(getMockDBConnection());

    try {
      await service.getReconciliationFeatureData(
        { submissionId: 10, submissionUploadId: UPLOAD_ID, reconciliation: 'new' },
        { featureTypeName: 'observation' },
        { page: 1, limit: 10 }
      );
      expect.fail('Expected submission upload ownership check to fail');
    } catch (error) {
      expect(error).to.be.instanceOf(ApiNotFoundError);
    }
    expect(getData).to.not.have.been.called;
  });

  it('activates the stored reconciliation during approval', async () => {
    stubUpload();
    const getCounts = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'getSubmissionFeatureReconciliationCounts')
      .resolves({ new: 1, modified: 1, unmodified: 1 });
    const link = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'linkReconciledSubmissionFeaturePredecessors')
      .resolves(2);
    const activate = sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'activateReconciledSubmissionFeatures')
      .resolves(3);
    const service = new SubmissionUploadReconciliationService(getMockDBConnection());

    expect(await service.activateSubmissionUploadReconciliation(UPLOAD_ID)).to.eql({
      new: 1,
      modified: 1,
      unmodified: 1
    });
    expect(getCounts).to.have.been.calledBefore(link);
    expect(link).to.have.been.calledBefore(activate);
    expect(activate).to.have.been.calledWith(UPLOAD_ID, 9);
  });

  it('rejects publication when activation count diverges from reconciliation', async () => {
    stubUpload();
    sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'getSubmissionFeatureReconciliationCounts')
      .resolves({ new: 1, modified: 1, unmodified: 1 });
    sinon
      .stub(SubmissionFeatureReconciliationRepository.prototype, 'linkReconciledSubmissionFeaturePredecessors')
      .resolves(2);
    sinon.stub(SubmissionFeatureReconciliationRepository.prototype, 'activateReconciledSubmissionFeatures').resolves(2);

    try {
      await new SubmissionUploadReconciliationService(getMockDBConnection()).activateSubmissionUploadReconciliation(
        UPLOAD_ID
      );
      expect.fail('Expected lifecycle count assertion to fail');
    } catch (error) {
      expect((error as Error).message).to.equal('Applied feature lifecycle counts diverged from reconciliation');
    }
  });
});
