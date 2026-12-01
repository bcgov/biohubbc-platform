import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ReconciliationType } from '../../models/reconciliation';
import { SubmissionUploadScope } from '../../models/submission-upload';
import { SubmissionFeatureReconciliationRepository } from '../../repositories/reconciliation/submission-feature-reconciliation-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SearchFeatureService } from '../../services/search-feature-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { createTestUpload, insertPendingFeature } from '../helpers/test-feature-property-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

// All fixtures and lifecycle changes are rolled back after each test.
describe('Reconciliation feature browsing (integration)', function () {
  this.timeout(30000);
  let connection: IDBConnection;
  let scope: SubmissionUploadScope & { reconciliation: ReconciliationType };
  let service: SearchFeatureService;

  before(() => initDBPool(defaultPoolConfig));
  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    const submissionId = await createTestSubmission(connection);
    const submissionUploadId = await createTestUpload(connection, submissionId);
    scope = { submissionId, submissionUploadId, reconciliation: 'unmodified' };
    service = new SearchFeatureService(connection);
  });
  afterEach(async () => {
    await connection.rollback();
    await connection.release();
  });

  /**
   * Insert a pending feature and its stored reconciliation classification.
   * @param {string} featureType Seeded feature type.
   * @param {ReconciliationType} outcome Classification stored on the new row.
   * @returns {Promise<number>} Inserted feature identifier.
   */
  async function insertFeature(featureType: string, outcome: ReconciliationType): Promise<number> {
    const id = await insertPendingFeature(connection, scope.submissionId, scope.submissionUploadId, featureType);
    await connection.sql(
      SQL`UPDATE submission_feature SET reconciliation = ${outcome}::submission_feature_reconciliation_type WHERE submission_feature_id = ${id}`
    );
    return id;
  }

  it('matches overview counts across feature lifecycles and excludes other uploads and outcomes', async () => {
    const first = await insertFeature('animal', 'unmodified');
    const second = await insertFeature('animal', 'unmodified');
    const survey = await insertFeature('survey', 'unmodified');
    await insertFeature('animal', 'new');
    await insertFeature('animal', 'modified');
    await insertPendingFeature(connection, scope.submissionId, scope.submissionUploadId, 'animal');
    await connection.sql(
      SQL`UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${second}`
    );
    const otherUpload = await createTestUpload(connection, scope.submissionId);
    const other = await insertPendingFeature(connection, scope.submissionId, otherUpload, 'animal');
    await connection.sql(
      SQL`UPDATE submission_feature SET reconciliation = 'unmodified' WHERE submission_feature_id = ${other}`
    );
    const filters = { reconciliation: scope.reconciliation };
    const featureTypes = await service.listSubmissionUploadFeatureTypes(scope, filters, { page: 1, limit: 10 });
    const overview = await new SubmissionFeatureReconciliationRepository(
      connection
    ).getSubmissionFeatureReconciliationOverviewCounts(scope.submissionUploadId);
    expect(overview.unmodified).to.equal(3);
    expect(featureTypes.pagination.total).to.equal(2);
    expect(featureTypes.feature_types).to.deep.equal([
      { feature_type_name: 'animal', count: 2 },
      { feature_type_name: 'survey', count: 1 }
    ]);
    const secondPage = await service.listSubmissionUploadFeatureTypes(scope, filters, {
      page: 2,
      limit: 1,
      sort: 'count',
      order: 'desc'
    });
    expect(secondPage.feature_types).to.deep.equal([{ feature_type_name: 'survey', count: 1 }]);
    const uploadService = new SubmissionUploadService(connection);
    const readFeatureIds = async (featureTypeName: string) => {
      const page = await uploadService.getSubmissionUploadFeaturePage(
        scope.submissionId,
        scope.submissionUploadId,
        { featureTypeName, reconciliation: scope.reconciliation },
        { limit: 10, sort: 'submission_feature_id', order: 'asc' }
      );
      return page.features.map((feature) => feature.submission_feature_id);
    };
    expect(await readFeatureIds('animal')).to.deep.equal([first, second]);
    expect(await readFeatureIds('survey')).to.deep.equal([survey]);
    expect(await readFeatureIds('not-a-feature-type')).to.deep.equal([]);
    expect(
      await new SearchFeatureRepository(connection).listSubmissionUploadFeatureTypes(
        { ...scope, submissionId: -1 },
        filters,
        { page: 1, limit: 10 }
      )
    ).to.deep.equal([]);
  });

  it('returns empty counts and pages for an outcome without matches', async () => {
    const featureTypes = await service.listSubmissionUploadFeatureTypes(
      scope,
      { reconciliation: scope.reconciliation },
      { page: 1, limit: 10 }
    );
    expect(featureTypes.feature_types).to.deep.equal([]);
    expect(featureTypes.pagination.total).to.equal(0);
  });
});
