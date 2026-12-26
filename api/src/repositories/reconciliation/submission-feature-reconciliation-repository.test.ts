import { expect } from 'chai';
import sinon from 'sinon';
import { getMockDBConnection, mockQueryResult } from '../../__mocks__/db';
import { SubmissionFeatureReconciliationRepository } from './submission-feature-reconciliation-repository';

describe('SubmissionFeatureReconciliationRepository', () => {
  afterEach(() => sinon.restore());

  it('replaces source identity errors and returns the invalid feature occurrence count', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([{ count: 3 }], 1));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    expect(await repository.replaceSourceIdentityErrors('upload-id')).to.equal(3);
    const text = sql.firstCall.args[0].text as string;
    expect(text).to.include('DELETE FROM submission_feature_error');
    expect(text).to.include('MISSING_FEATURE_SOURCE_ID');
    expect(text).to.include('DUPLICATE_FEATURE_SOURCE_ID');
    expect(text).to.include('missing AS');
    expect(text).to.include('duplicates AS');
    expect(text).to.include("NULLIF(btrim(source_id), '') IS NULL");
    expect(text).to.include("NULLIF(btrim(source_id), '') IS NOT NULL");
    expect(text).to.include('GROUP BY source_id');
  });

  it('resolves and locks the direct upload predecessor recorded at creation', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([{ submission_upload_id: 'predecessor-upload-id' }], 1));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    expect(await repository.findPredecessorSubmissionUploadId('upload-id', 9)).to.equal('predecessor-upload-id');
    const text = sql.firstCall.args[0].text as string;
    expect(text).to.include('candidate.successor_submission_upload_id =');
    expect(text).to.include('FOR NO KEY UPDATE OF candidate');
    expect(text).to.not.include('submission_upload_status');
    expect(text).to.not.include("candidate.status = 'indexed'");
    expect(text).to.not.include('candidate.record_end_date IS NULL');
  });

  it('returns null when no direct upload predecessor exists', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([], 0));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    expect(await repository.findPredecessorSubmissionUploadId('upload-id', 9)).to.be.null;
  });

  it('classifies by submission and source id against the pending predecessor before published state', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([], 3));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    await repository.reconcileSubmissionFeatures('upload-id', 9, 'predecessor-upload-id');
    const text = sql.firstCall.args[0].text as string;
    expect(text).to.include('candidate.source_id = incoming.source_id');
    expect(text).to.not.include('candidate.feature_type_id');
    expect(text).to.include('candidate.record_effective_date <= now()');
    expect(text).to.include('candidate.successor_submission_feature_id IS NULL');
    expect(text).to.include("THEN 'unmodified'");
    expect(text).to.include('UPDATE submission_feature incoming');
    expect(text).to.include('baseline_submission_feature_id = classified.baseline_submission_feature_id');
    expect(text).to.include('parent_submission_feature_id = classified.parent_submission_feature_id');
    expect(sql).to.have.been.calledOnce;
  });

  it('refreshes submission_feature statistics in one statement', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([], 0));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    await repository.analyzeSubmissionFeatures();

    expect(sql).to.have.been.calledOnce;
    expect(sql.firstCall.args[0].text).to.include('ANALYZE submission_feature');
  });

  it('links direct predecessors', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([], 2));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    expect(await repository.linkReconciledSubmissionFeaturePredecessors('upload-id', 9)).to.equal(2);
    const linkText = sql.firstCall.args[0].text as string;
    expect(linkText).to.include('successor_submission_feature_id = incoming.submission_feature_id');
    expect(linkText).to.include('incoming.reconciliation IS NOT NULL');
  });

  it('activates every reconciliation outcome', async () => {
    const sql = sinon.stub().resolves(mockQueryResult([], 3));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    expect(await repository.activateReconciledSubmissionFeatures('upload-id', 9)).to.equal(3);
    const activateText = sql.firstCall.args[0].text as string;
    expect(activateText).to.include('reconciliation IS NOT NULL');
  });

  it('counts reconciliation outcomes across the complete feature lifecycle', async () => {
    const sql = sinon.stub().resolves(
      mockQueryResult(
        [
          { reconciliation: 'new', count: 4 },
          { reconciliation: 'unmodified', count: 7 }
        ],
        2
      )
    );
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ sql }));

    expect(await repository.getSubmissionFeatureReconciliationOverviewCounts('upload-id')).to.eql({
      new: 4,
      modified: 0,
      unmodified: 7
    });
    const text = sql.firstCall.args[0].text as string;
    expect(text).to.not.include('record_effective_date');
    expect(text).to.not.include('record_end_date');
  });

  it('pages one outcome of an upload by feature id with its raw data, across the complete feature lifecycle', async () => {
    const rows = [{ submission_feature_id: 5, data: { id: 'A', type: 'survey', properties: {} } }];
    const knex = sinon.stub().resolves(mockQueryResult(rows, 1));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ knex }));

    expect(
      await repository.getReconciliationFeatureData(
        { submissionId: 9, submissionUploadId: 'upload-id', reconciliation: 'modified' },
        {},
        { page: 3, limit: 10, order: 'desc' }
      )
    ).to.eql(rows);
    const { sql, bindings } = knex.firstCall.args[0].toSQL();
    expect(sql).to.include('"submission_feature_id", "data"');
    expect(sql).to.include('order by "submission_feature_id" desc');
    expect(sql).to.not.include('record_effective_date');
    expect(sql).to.not.include('record_end_date');
    expect(sql).to.not.include('feature_type');
    expect(bindings).to.eql([9, 'upload-id', 'modified', 10, 20]);
  });

  it('limits both the page and its count to one feature type within the same upload and outcome', async () => {
    const knex = sinon.stub().resolves(mockQueryResult([{ count: 3 }], 1));
    const repository = new SubmissionFeatureReconciliationRepository(getMockDBConnection({ knex }));
    const scope = { submissionId: 9, submissionUploadId: 'upload-id', reconciliation: 'modified' as const };
    const filters = { featureTypeName: 'observation' };

    await repository.getReconciliationFeatureData(scope, filters, { page: 1, limit: 10 });
    expect(await repository.getReconciliationFeatureDataCount(scope, filters)).to.equal(3);

    const page = knex.firstCall.args[0].toSQL();
    const count = knex.secondCall.args[0].toSQL();
    for (const { sql } of [page, count]) {
      expect(sql).to.include('"feature_type_id" in (select "feature_type_id" from "feature_type" where "name" = ?)');
      expect(sql).to.not.include('record_effective_date');
    }
    expect(page.bindings).to.eql([9, 'upload-id', 'modified', 'observation', 10]);
    expect(count.bindings).to.eql([9, 'upload-id', 'modified', 'observation']);
  });
});
