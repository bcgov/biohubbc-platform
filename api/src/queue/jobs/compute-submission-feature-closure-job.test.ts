import chai, { expect } from 'chai';
import { describe } from 'mocha';
import PgBoss from 'pg-boss';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection, mockQueryResult } from '../../__mocks__/db';
import * as db from '../../database/db';
import { SubmissionFeatureClosureRepository } from '../../repositories/submission-feature-closure-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { publisherDependencies } from '../publisher';
import {
  IComputeSubmissionFeatureClosureJobData,
  computeSubmissionFeatureClosureFailedHandler,
  computeSubmissionFeatureClosureJobHandler
} from './compute-submission-feature-closure-job';

chai.use(sinonChai);

describe('computeSubmissionFeatureClosureJobHandler', () => {
  beforeEach(() => {
    sinon.stub(SecurityScopeService.prototype, 'publishScopeFeatureBitmapRefreshJobsForSubmission').resolves();
    sinon.stub(SubmissionUploadService.prototype, 'getSubmissionUpload').resolves({
      submission_upload_id: 'upload-uuid-1',
      submission_id: 1,
      upload_id: '11111111-1111-4111-8111-111111111111',
      team_id: '44444444-4444-4444-4444-444444444444',
      status: 'indexed',
      decision: 'pending',
      ticket_id: '22222222-2222-4222-8222-222222222222',
      blueprint_id: 1
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  const createMockJob = (
    data: IComputeSubmissionFeatureClosureJobData,
    id = 'job-1'
  ): PgBoss.Job<IComputeSubmissionFeatureClosureJobData> =>
    ({
      id,
      name: 'compute-submission-feature-closure',
      data
    } as PgBoss.Job<IComputeSubmissionFeatureClosureJobData>);

  it('should recompute the closure for the submission, queue scope feature bitmap refreshes, and commit', async () => {
    const mockDBConnection = getMockDBConnection();
    mockDBConnection.open = sinon.stub().resolves();
    mockDBConnection.commit = sinon.stub().resolves();
    mockDBConnection.release = sinon.stub();
    mockDBConnection.query = sinon.stub().resolves(mockQueryResult([]));

    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(mockDBConnection);

    const recomputeStub = sinon
      .stub(SubmissionFeatureClosureService.prototype, 'computeClosureForSubmission')
      .resolves({ insertedCount: 42 });
    const send = sinon.stub().resolves('job-id');
    sinon.stub(publisherDependencies, 'getPgBoss').returns({ send, createQueue: sinon.stub().resolves() } as any);

    await computeSubmissionFeatureClosureJobHandler([createMockJob({ submissionUploadId: 'upload-uuid-1' })]);

    expect(recomputeStub).to.have.been.calledOnceWith(1);
    expect(
      SecurityScopeService.prototype.publishScopeFeatureBitmapRefreshJobsForSubmission
    ).to.have.been.calledOnceWith(1);
    expect(mockDBConnection.query).to.have.been.calledOnceWith(
      "SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2::text, $3))",
      ['submission-feature-active-state', 1, 3]
    );
    // Indexing is the only trigger for security screening, so a rebuild (including the one approval queues)
    // publishes no job of its own.
    expect(send).not.to.have.been.called;
    expect(mockDBConnection.commit).to.have.been.calledOnce;
  });

  it('should roll back and rethrow when the service throws', async () => {
    const mockDBConnection = getMockDBConnection();
    const rollbackStub = sinon.stub().resolves();
    mockDBConnection.open = sinon.stub().resolves();
    mockDBConnection.commit = sinon.stub().resolves();
    mockDBConnection.rollback = rollbackStub;
    mockDBConnection.release = sinon.stub();
    mockDBConnection.query = sinon.stub().resolves(mockQueryResult([]));

    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(mockDBConnection);

    const testError = new Error('Closure recompute failed');
    sinon.stub(SubmissionFeatureClosureService.prototype, 'computeClosureForSubmission').rejects(testError);

    try {
      await computeSubmissionFeatureClosureJobHandler([createMockJob({ submissionUploadId: 'upload-uuid-1' })]);
      expect.fail('Should have thrown an error');
    } catch (error) {
      expect((error as Error).message).to.equal('Closure recompute failed');
    }

    expect(rollbackStub).to.have.been.calledOnce;
  });

  it('should rebuild the closure before the scope refresh, then commit, without recomputing coverage itself', async () => {
    // Verifies: the closure service owns the coverage recompute, and the refresh is queued only once it has returned

    // Step 1: Stub the connection and the steps of the job
    const commit = sinon.stub().resolves();
    const lock = sinon.stub().resolves(mockQueryResult([]));
    const connection = getMockDBConnection({ commit, query: lock });
    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(connection);
    const computeClosure = sinon
      .stub(SubmissionFeatureClosureService.prototype, 'computeClosureForSubmission')
      .resolves({ insertedCount: 42 });
    const recomputeCoverage = sinon
      .stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission')
      .resolves();
    const triggerRefresh = SecurityScopeService.prototype
      .publishScopeFeatureBitmapRefreshJobsForSubmission as sinon.SinonStub;

    // Step 2: Run the job
    await computeSubmissionFeatureClosureJobHandler([createMockJob({ submissionUploadId: 'upload-uuid-1' })]);

    // Step 3: Verify the order, the job's own transaction, and that the job leaves coverage to the closure service
    sinon.assert.callOrder(lock, computeClosure, triggerRefresh, commit);
    expect(computeClosure.firstCall.thisValue.connection).to.equal(connection);
    sinon.assert.notCalled(recomputeCoverage);
  });

  it('should roll back, rethrow and queue no scope refresh when the closure service fails on coverage', async () => {
    // Verifies: a failed recompute takes the new closure with it, so features stay hidden until a retry succeeds

    // Step 1: Stub the connection, with the coverage recompute inside the real closure service failing
    const commit = sinon.stub().resolves();
    const rollback = sinon.stub().resolves();
    sinon.stub(db.dbDependencies, 'getAPIUserDBConnection').returns(getMockDBConnection({ commit, rollback }));
    sinon.stub(SubmissionFeatureClosureRepository.prototype, 'invalidateClosureForSubmission').resolves();
    sinon.stub(SubmissionFeatureClosureRepository.prototype, 'computeClosureForSubmission').resolves(42);
    const failure = new Error('Coverage recompute failed');
    sinon.stub(SubmissionFeatureSecurityService.prototype, 'recomputeSecurityCoverageForSubmission').rejects(failure);

    // Step 2: Run the job
    let thrown: unknown;
    try {
      await computeSubmissionFeatureClosureJobHandler([createMockJob({ submissionUploadId: 'upload-uuid-1' })]);
    } catch (error) {
      thrown = error;
    }

    // Step 3: Verify the error reaches pg-boss and nothing is kept or queued
    expect(thrown).to.equal(failure);
    sinon.assert.calledOnce(rollback);
    sinon.assert.notCalled(commit);
    expect(SecurityScopeService.prototype.publishScopeFeatureBitmapRefreshJobsForSubmission).not.to.have.been.called;
  });
});

describe('computeSubmissionFeatureClosureFailedHandler', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('logs failure without transitioning the upload or recomputing the closure', async () => {
    const recomputeStub = sinon.stub(SubmissionFeatureClosureService.prototype, 'computeClosureForSubmission');

    const job = {
      id: 'job-1',
      name: 'compute-submission-feature-closure-failed',
      data: { submissionUploadId: 'upload-uuid-1' },
      output: { message: 'Closure recompute failed after retries' }
    } as unknown as PgBoss.Job<IComputeSubmissionFeatureClosureJobData>;

    // `indexed` is terminal and screening is independent, so a failed closure must not change
    // the upload status — the handler only logs.
    await computeSubmissionFeatureClosureFailedHandler([job]);

    expect(recomputeStub).not.to.have.been.called;
  });

  it('logs the default message when output is null without recomputing the closure', async () => {
    const recomputeStub = sinon.stub(SubmissionFeatureClosureService.prototype, 'computeClosureForSubmission');

    const job = {
      id: 'job-2',
      name: 'compute-submission-feature-closure-failed',
      data: { submissionUploadId: 'upload-uuid-2' },
      output: null
    } as unknown as PgBoss.Job<IComputeSubmissionFeatureClosureJobData>;

    await computeSubmissionFeatureClosureFailedHandler([job]);

    expect(recomputeStub).not.to.have.been.called;
  });
});
