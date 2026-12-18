import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { SubmissionUploadValidationMetricRepository } from './submission-upload-validation-metric-repository';

chai.use(sinonChai);

describe('SubmissionUploadValidationMetricRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('replaces metrics for the upload using numeric property statistics and active metric names', async () => {
    const sqlSpy = sinon.stub().resolves({ rowCount: 0, rows: [] });
    const repository = new SubmissionUploadValidationMetricRepository(getMockDBConnection({ sql: sqlSpy }));
    const submissionUploadId = '550e8400-e29b-41d4-a716-446655440000';

    await repository.computeSubmissionUploadValidationMetrics(submissionUploadId);

    expect(sqlSpy).to.have.been.calledTwice;
    expect(sqlSpy.firstCall.args[0].text).to.match(/DELETE FROM submission_upload_validation_metric/i);
    expect(sqlSpy.firstCall.args[0].text).to.include('WHERE submission_upload_id =');

    const insertSql = sqlSpy.secondCall.args[0].text;
    expect(insertSql).to.match(/INSERT INTO submission_upload_validation_metric/i);
    expect(insertSql).to.include('sf.submission_upload_id =');
    expect(insertSql).to.include('ROUND(AVG(value), 2) AS avg_value');
    expect(insertSql).to.include("WHEN 'Third Quartile' THEN statistics.q3_value");
    expect(insertSql).to.include("WHEN 'Total Count' THEN statistics.total_count");
    expect(insertSql).to.include('vm.record_end_date IS NULL');
  });
});
