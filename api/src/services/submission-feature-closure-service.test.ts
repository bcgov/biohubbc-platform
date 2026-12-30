import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { SubmissionUpload } from '../models/submission-upload';
import { SubmissionFeatureClosureRepository } from '../repositories/submission-feature-closure-repository';
import { SubmissionFeatureClosureService } from './submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from './submission-feature-security-service';
import { SubmissionUploadService } from './upload/submission-upload-service';

chai.use(sinonChai);

describe('SubmissionFeatureClosureService', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('computeClosureForSubmission', () => {
    it('should delete the prior rows, recompute, and wrap the row count in insertedCount', async () => {
      const deleteStub = sinon
        .stub(SubmissionFeatureClosureRepository.prototype, 'invalidateClosureForSubmission')
        .resolves();
      const computeStub = sinon
        .stub(SubmissionFeatureClosureRepository.prototype, 'computeClosureForSubmission')
        .resolves(5);
      sinon.stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission').resolves();

      const service = new SubmissionFeatureClosureService(getMockDBConnection());

      const result = await service.computeClosureForSubmission(42);

      expect(deleteStub).to.have.been.calledOnceWith(42);
      expect(computeStub).to.have.been.calledOnceWith(42);
      expect(deleteStub).to.have.been.calledBefore(computeStub);
      expect(result).to.eql({ insertedCount: 5 });
    });

    it('should recompute security coverage after the rebuild, on the same connection', async () => {
      // Verifies: no caller can rebuild the closure without the coverage the access check reads
      const deleteStub = sinon
        .stub(SubmissionFeatureClosureRepository.prototype, 'invalidateClosureForSubmission')
        .resolves();
      const computeStub = sinon
        .stub(SubmissionFeatureClosureRepository.prototype, 'computeClosureForSubmission')
        .resolves(5);
      const recomputeCoverage = sinon
        .stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission')
        .resolves();
      const connection = getMockDBConnection();

      await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(42);

      sinon.assert.callOrder(deleteStub, computeStub, recomputeCoverage);
      sinon.assert.calledOnceWithExactly(recomputeCoverage, 42);
      expect(recomputeCoverage.firstCall.thisValue.connection).to.equal(connection);
    });

    it('should not recompute coverage when the rebuild fails', async () => {
      sinon.stub(SubmissionFeatureClosureRepository.prototype, 'invalidateClosureForSubmission').resolves();
      const failure = new Error('Closure insert failed');
      sinon.stub(SubmissionFeatureClosureRepository.prototype, 'computeClosureForSubmission').rejects(failure);
      const recomputeCoverage = sinon
        .stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission')
        .resolves();

      let thrown: unknown;
      try {
        await new SubmissionFeatureClosureService(getMockDBConnection()).computeClosureForSubmission(42);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.equal(failure);
      sinon.assert.notCalled(recomputeCoverage);
    });

    it('should reject when the coverage recompute fails', async () => {
      sinon.stub(SubmissionFeatureClosureRepository.prototype, 'invalidateClosureForSubmission').resolves();
      sinon.stub(SubmissionFeatureClosureRepository.prototype, 'computeClosureForSubmission').resolves(5);
      const failure = new Error('Coverage recompute failed');
      sinon.stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission').rejects(failure);

      let thrown: unknown;
      try {
        await new SubmissionFeatureClosureService(getMockDBConnection()).computeClosureForSubmission(42);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.equal(failure);
    });
  });

  describe('ensureSubmissionFeatureClosure', () => {
    it('queues a rebuild when a current feature lacks closure rows', async () => {
      sinon.stub(SubmissionFeatureClosureRepository.prototype, 'hasMissingClosureForSubmission').resolves(true);
      const publishStub = sinon
        .stub(SubmissionFeatureClosureService.dependencies, 'publishComputeSubmissionFeatureClosureJob')
        .resolves({ status: 'published', jobId: 'closure-job' });
      const connection = getMockDBConnection();

      await new SubmissionFeatureClosureService(connection).ensureSubmissionFeatureClosure(42, 'upload-1');

      expect(publishStub).to.have.been.calledOnceWithExactly(connection, { submissionUploadId: 'upload-1' });
    });

    it('queues nothing when the closure is complete', async () => {
      const missingStub = sinon
        .stub(SubmissionFeatureClosureRepository.prototype, 'hasMissingClosureForSubmission')
        .resolves(false);
      const publishStub = sinon.stub(
        SubmissionFeatureClosureService.dependencies,
        'publishComputeSubmissionFeatureClosureJob'
      );

      await new SubmissionFeatureClosureService(getMockDBConnection()).ensureSubmissionFeatureClosure(42, 'upload-1');

      expect(missingStub).to.have.been.calledOnceWith(42);
      expect(publishStub).not.to.have.been.called;
    });
  });

  describe('computeClosureForUpload', () => {
    it("should resolve the upload's submission and recompute that submission's closure", async () => {
      const getUploadStub = sinon.stub(SubmissionUploadService.prototype, 'getSubmissionUpload').resolves({
        submission_upload_id: 'cb7d9e3a-4f12-4c1b-9d4a-1e2f3a4b5c6d',
        submission_id: 42,
        upload_id: 'a1b2c3d4-0000-0000-0000-000000000000',
        status: 'indexed',
        ticket_id: 'b2c3d4e5-0000-0000-0000-000000000000',
        blueprint_id: 1
      } as SubmissionUpload);
      const deleteStub = sinon
        .stub(SubmissionFeatureClosureRepository.prototype, 'invalidateClosureForSubmission')
        .resolves();
      const computeStub = sinon
        .stub(SubmissionFeatureClosureRepository.prototype, 'computeClosureForSubmission')
        .resolves(5);
      const recomputeCoverage = sinon
        .stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission')
        .resolves();

      const service = new SubmissionFeatureClosureService(getMockDBConnection());

      const result = await service.computeClosureForUpload('cb7d9e3a-4f12-4c1b-9d4a-1e2f3a4b5c6d');

      expect(getUploadStub).to.have.been.calledOnceWith('cb7d9e3a-4f12-4c1b-9d4a-1e2f3a4b5c6d');
      expect(deleteStub).to.have.been.calledOnceWith(42);
      expect(computeStub).to.have.been.calledOnceWith(42);
      sinon.assert.calledOnceWithExactly(recomputeCoverage, 42);
      expect(result).to.eql({ insertedCount: 5 });
    });
  });
});
