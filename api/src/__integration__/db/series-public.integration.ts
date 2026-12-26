// Integration tests for the public series read: which series anyone can open, and the path and public subseries it shows.
// They also cover the series path a feature page shows, which is that path when the feature's series is public.
//
// A feature with no closure reads as secured, so every fixture that must be open computes the closure itself: pg-boss is
// not running, and the jobs that build it are stubs. Each test runs in one transaction that is rolled back.
//
// The public read and the series scope of the feature search are separate SQL. Every case reads its series through both,
// so a series is public exactly when an anonymous search limited to it finds something.
//
// Run with: npm run test:db -- --grep "Public series"

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { MAX_INTEGER_ID } from '../../constants/database';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiNotFoundError } from '../../errors/api-error';
import { PublicSeriesWithSubseries, SeriesPathItem, SeriesRecord } from '../../models/series';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SeriesRepository } from '../../repositories/series-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionUploadReconciliationService } from '../../services/reconciliation/submission-upload-reconciliation-service';
import { SeriesService } from '../../services/series-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionValidationService } from '../../services/submission-validation-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { secureFeature } from '../helpers/test-rbac-helpers';
import {
  assignTestSubmissionToSeries,
  createTestSeries,
  endTestSeries,
  getTestSubmissionContributorId
} from '../helpers/test-series-helpers';
import {
  createTestFeature,
  createTestSubmission,
  createTestUploadWithFeatures
} from '../helpers/test-submission-helpers';

/**
 * Create a submission and file it in a series.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} seriesId - The series, which must belong to the contributor of test submissions.
 * @return {Promise<number>} The id of the submission.
 */
async function createSubmissionInSeries(connection: IDBConnection, seriesId: number): Promise<number> {
  const submissionId = await createTestSubmission(connection);
  await assignTestSubmissionToSeries(connection, submissionId, seriesId);

  return submissionId;
}

/**
 * Rebuild the closure of a submission's current features, as the closure job does.
 *
 * @param {IDBConnection} connection - The open connection the closure is written on.
 * @param {number} submissionId - The submission.
 * @return {Promise<unknown>} Resolves once the closure is built.
 */
function rebuildClosure(connection: IDBConnection, submissionId: number): Promise<unknown> {
  return new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);
}

/**
 * Create a submission in a series, holding one current feature that is not secured.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} seriesId - The series the submission is filed in.
 * @return {Promise<number>} The id of the submission.
 */
async function createOpenSubmissionInSeries(connection: IDBConnection, seriesId: number): Promise<number> {
  const submissionId = await createSubmissionInSeries(connection, seriesId);
  await createTestFeature(connection, submissionId, 'survey', { name: 'open' });
  await rebuildClosure(connection, submissionId);

  return submissionId;
}

/**
 * Create a submission in a series, holding one current feature that is secured.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} seriesId - The series the submission is filed in.
 * @return {Promise<number>} The id of the submission.
 */
async function createSecuredSubmissionInSeries(connection: IDBConnection, seriesId: number): Promise<number> {
  const submissionId = await createSubmissionInSeries(connection, seriesId);
  await secureFeature(connection, await createTestFeature(connection, submissionId, 'survey', { name: 'secured' }));
  await rebuildClosure(connection, submissionId);

  return submissionId;
}

/**
 * Create an upload of one feature that is ready to approve: indexed, reconciled and validated.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} submissionId - The submission the upload belongs to.
 * @param {string} contentHash - The feature's content hash. Its source id is always `A`, so an upload with another hash
 * replaces the feature of the upload approved before it.
 * @return {Promise<string>} The submission upload id.
 */
async function createApprovableUpload(
  connection: IDBConnection,
  submissionId: number,
  contentHash: string
): Promise<string> {
  const submissionUploadId = await createTestUploadWithFeatures(
    connection,
    submissionId,
    'survey',
    [{ source_id: 'A', content_hash: contentHash, data: { id: 'A', type: 'survey', properties: {} } }],
    'indexed'
  );
  await new SubmissionUploadReconciliationService(connection).reconcileSubmissionFeatures(submissionUploadId);

  const validationService = new SubmissionValidationService(connection);
  const jobId = randomUUID();
  await validationService.createSubmissionValidation(submissionUploadId, submissionId, jobId);
  await validationService.updateSubmissionValidationStatus(jobId, 'completed', {});

  return submissionUploadId;
}

/**
 * Approve an upload and apply the approval, as the approval job does. The submission's closure is left to be rebuilt.
 *
 * @param {IDBConnection} connection - The open connection the approval is written on.
 * @param {string} submissionUploadId - The upload.
 * @return {Promise<void>}
 */
async function approveUpload(connection: IDBConnection, submissionUploadId: string): Promise<void> {
  const uploadService = new SubmissionUploadService(connection);
  await uploadService.updateSubmissionUploadDecision(submissionUploadId, { decision: 'approved' });
  await uploadService.applySubmissionUploadApproval(submissionUploadId);
}

/**
 * Count the features an anonymous search limited to a series finds. Every feature in this suite is a survey.
 *
 * @param {IDBConnection} connection - The open connection the search runs on.
 * @param {number} seriesId - The series.
 * @return {Promise<number>} The number of features.
 */
function countFoundFeatures(connection: IDBConnection, seriesId: number): Promise<number> {
  return new SearchFeatureRepository(connection).countFeaturesByExpressionTree(
    'survey',
    null,
    { type: 'anonymous' },
    { seriesId }
  );
}

/**
 * Assert that a series is public and that an anonymous search limited to it finds its open features.
 *
 * @param {IDBConnection} connection - The open connection the series is read on.
 * @param {number} seriesId - The series.
 * @param {number} featureCount - The number of open features in the series and the series under it, at least one.
 * @return {Promise<PublicSeriesWithSubseries>} The public series and its public subseries.
 */
async function expectSeriesPublic(
  connection: IDBConnection,
  seriesId: number,
  featureCount: number
): Promise<PublicSeriesWithSubseries> {
  const result = await new SeriesService(connection).getPublicSeries(seriesId);

  expect(result.series.series_id).to.equal(seriesId);
  expect(await countFoundFeatures(connection, seriesId)).to.equal(featureCount);

  return result;
}

/**
 * Assert that a series is not found and that an anonymous search limited to it finds nothing. Every reason a series is
 * not public goes through this one check, so they all give the same error.
 *
 * @param {IDBConnection} connection - The open connection the series is read on.
 * @param {number} seriesId - The series.
 * @return {Promise<void>}
 */
async function expectSeriesNotFound(connection: IDBConnection, seriesId: number): Promise<void> {
  let rejection: unknown;

  try {
    await new SeriesService(connection).getPublicSeries(seriesId);
  } catch (error) {
    rejection = error;
  }

  expect(rejection).to.be.instanceOf(ApiNotFoundError);
  expect((rejection as ApiNotFoundError).message).to.equal('Series not found');
  expect(await countFoundFeatures(connection, seriesId)).to.equal(0);
}

/**
 * Read the public series path of the submission a feature belongs to.
 *
 * @param {IDBConnection} connection - The open connection the path is read on.
 * @param {number} submissionFeatureId - The feature.
 * @return {Promise<SeriesPathItem[] | null>} The path, or null when there is none to show.
 */
function findFeatureSeriesPath(
  connection: IDBConnection,
  submissionFeatureId: number
): Promise<SeriesPathItem[] | null> {
  return new SeriesService(connection).findPublicSeriesPathBySubmissionFeatureId(submissionFeatureId);
}

describe('Public series (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let contributorId: number;
  let root: SeriesRecord;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-bitmap-job-id' });
    sinon
      .stub(SubmissionUploadService.dependencies, 'publishComputeSubmissionFeatureClosureJob')
      .resolves({ status: 'published', jobId: 'stub-closure-job-id' });
    sinon
      .stub(SubmissionUploadService.dependencies, 'publishApproveSubmissionUploadJob')
      .resolves({ status: 'published', jobId: 'stub-approve-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();

    contributorId = await getTestSubmissionContributorId(connection, await createTestSubmission(connection));
    root = await createTestSeries(connection, { contributorId });
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    await connection.release();
  });

  /**
   * Create a series under another.
   *
   * @param {SeriesRecord} parent - The parent series.
   * @param {string} [name] - The name of the subseries. A random name by default.
   * @return {Promise<SeriesRecord>} The subseries.
   */
  function createSubseries(parent: SeriesRecord, name?: string): Promise<SeriesRecord> {
    return createTestSeries(connection, { contributorId, parentSeriesId: parent.series_id, name });
  }

  describe('public', () => {
    it('returns the name, description and path of a series that holds an open current feature', async () => {
      await connection.sql(SQL`UPDATE series SET description = 'Annual surveys' WHERE series_id = ${root.series_id};`);
      await createOpenSubmissionInSeries(connection, root.series_id);

      const result = await expectSeriesPublic(connection, root.series_id, 1);

      expect(result).to.deep.equal({
        series: {
          series_id: root.series_id,
          name: root.name,
          description: 'Annual surveys',
          path: [{ series_id: root.series_id, name: root.name }]
        },
        subseries: []
      });
    });

    it('includes a parent whose only published data is in a subseries, at any level', async () => {
      const child = await createSubseries(root);
      const grandchild = await createSubseries(child);
      await createOpenSubmissionInSeries(connection, grandchild.series_id);

      const rootResult = await expectSeriesPublic(connection, root.series_id, 1);
      const childResult = await expectSeriesPublic(connection, child.series_id, 1);
      const grandchildResult = await expectSeriesPublic(connection, grandchild.series_id, 1);

      expect(rootResult.subseries).to.deep.equal([{ series_id: child.series_id, name: child.name, description: null }]);
      expect(childResult.subseries).to.deep.equal([
        { series_id: grandchild.series_id, name: grandchild.name, description: null }
      ]);
      expect(grandchildResult.series.path).to.deep.equal([
        { series_id: root.series_id, name: root.name },
        { series_id: child.series_id, name: child.name },
        { series_id: grandchild.series_id, name: grandchild.name }
      ]);
    });

    it('lists the public subseries only, by name ignoring case', async () => {
      const openB = await createSubseries(root, 'b open');
      const openA = await createSubseries(root, 'A open');
      const empty = await createSubseries(root, 'c empty');
      const secured = await createSubseries(root, 'd secured');
      const ended = await createSubseries(root, 'e ended');
      await createOpenSubmissionInSeries(connection, openB.series_id);
      await createOpenSubmissionInSeries(connection, openA.series_id);
      await createSubmissionInSeries(connection, empty.series_id);
      await createSecuredSubmissionInSeries(connection, secured.series_id);
      await createOpenSubmissionInSeries(connection, ended.series_id);
      await endTestSeries(connection, ended.series_id);

      const result = await expectSeriesPublic(connection, root.series_id, 2);

      expect(result.subseries).to.deep.equal([
        { series_id: openA.series_id, name: 'A open', description: null },
        { series_id: openB.series_id, name: 'b open', description: null }
      ]);
      await expectSeriesPublic(connection, openA.series_id, 1);
      await expectSeriesPublic(connection, openB.series_id, 1);
      await expectSeriesNotFound(connection, empty.series_id);
      await expectSeriesNotFound(connection, secured.series_id);
      await expectSeriesNotFound(connection, ended.series_id);
    });

    it('includes a series that holds both secured and open features', async () => {
      await createSecuredSubmissionInSeries(connection, root.series_id);
      await createOpenSubmissionInSeries(connection, root.series_id);

      await expectSeriesPublic(connection, root.series_id, 1);
    });

    it('starts when an upload is approved and its closure is built', async () => {
      const submissionId = await createSubmissionInSeries(connection, root.series_id);
      const submissionUploadId = await createApprovableUpload(connection, submissionId, 'a'.repeat(64));

      await expectSeriesNotFound(connection, root.series_id);

      await approveUpload(connection, submissionUploadId);

      // The approval removed the submission's closure, so its features read as secured until it is rebuilt.
      await expectSeriesNotFound(connection, root.series_id);

      await rebuildClosure(connection, submissionId);

      await expectSeriesPublic(connection, root.series_id, 1);
    });
  });

  describe('not found', () => {
    it('answers for an id no series has', async () => {
      await expectSeriesNotFound(connection, MAX_INTEGER_ID);
    });

    it('answers for an ended series that holds open features', async () => {
      await createOpenSubmissionInSeries(connection, root.series_id);
      await endTestSeries(connection, root.series_id);

      await expectSeriesNotFound(connection, root.series_id);
    });

    it('answers for a series with no submissions', async () => {
      await expectSeriesNotFound(connection, root.series_id);
    });

    it('answers for a series whose only open features are under an ended subseries', async () => {
      const child = await createSubseries(root);
      const grandchild = await createSubseries(child);
      await createOpenSubmissionInSeries(connection, grandchild.series_id);
      await endTestSeries(connection, child.series_id);

      await expectSeriesNotFound(connection, root.series_id);
    });

    it('answers for a subseries with no published data of its own, though its parent is public', async () => {
      const child = await createSubseries(root);
      await createOpenSubmissionInSeries(connection, root.series_id);

      const parentResult = await expectSeriesPublic(connection, root.series_id, 1);

      expect(parentResult.subseries).to.deep.equal([]);
      await expectSeriesNotFound(connection, child.series_id);
    });

    it('answers for a series whose only submission has ended', async () => {
      const submissionId = await createOpenSubmissionInSeries(connection, root.series_id);
      await connection.sql(SQL`UPDATE submission SET record_end_date = now() WHERE submission_id = ${submissionId};`);

      await expectSeriesNotFound(connection, root.series_id);
    });

    it('answers for a series whose features are not yet published', async () => {
      const submissionId = await createOpenSubmissionInSeries(connection, root.series_id);
      await expectSeriesPublic(connection, root.series_id, 1);

      // The closure still holds the feature as open, so its publication date alone decides.
      await connection.sql(
        SQL`UPDATE submission_feature SET record_effective_date = NULL WHERE submission_id = ${submissionId};`
      );

      await expectSeriesNotFound(connection, root.series_id);
    });

    it('answers for a series whose only feature was superseded by one that has ended', async () => {
      const submissionId = await createSubmissionInSeries(connection, root.series_id);
      await approveUpload(connection, await createApprovableUpload(connection, submissionId, 'a'.repeat(64)));
      await approveUpload(connection, await createApprovableUpload(connection, submissionId, 'b'.repeat(64)));
      await rebuildClosure(connection, submissionId);

      // The successor is current, so the series is public until it ends.
      await expectSeriesPublic(connection, root.series_id, 1);

      const ended = await connection.sql(SQL`
        UPDATE submission_feature
        SET record_end_date = now()
        WHERE submission_id = ${submissionId}
          AND successor_submission_feature_id IS NULL;
      `);
      expect(ended.rowCount).to.equal(1);

      // The feature's lifecycle decides, whether or not the closure still holds it.
      await expectSeriesNotFound(connection, root.series_id);
      await rebuildClosure(connection, submissionId);
      await expectSeriesNotFound(connection, root.series_id);
    });

    it('answers for a series whose only current features are secured', async () => {
      await createSecuredSubmissionInSeries(connection, root.series_id);

      await expectSeriesNotFound(connection, root.series_id);
    });

    it('answers for a series whose features have no closure yet', async () => {
      const submissionId = await createSubmissionInSeries(connection, root.series_id);
      await createTestFeature(connection, submissionId, 'survey', { name: 'no closure' });

      await expectSeriesNotFound(connection, root.series_id);
    });
  });

  describe('feature series path', () => {
    it('returns the path root first for a feature filed three levels deep', async () => {
      const year = await createSubseries(root, '2025');
      const season = await createSubseries(year, 'Winter');
      const submissionId = await createSubmissionInSeries(connection, season.series_id);
      const featureId = await createTestFeature(connection, submissionId, 'survey', { name: 'Winter survey' });
      await rebuildClosure(connection, submissionId);

      const path = await findFeatureSeriesPath(connection, featureId);

      expect(path).to.deep.equal([
        { series_id: root.series_id, name: root.name },
        { series_id: year.series_id, name: '2025' },
        { series_id: season.series_id, name: 'Winter' }
      ]);
      const publicSeason = await expectSeriesPublic(connection, season.series_id, 1);
      expect(path).to.deep.equal(publicSeason.series.path);
    });

    it('returns null for an open feature whose submission is in no series', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, 'survey', { name: 'open' });
      await rebuildClosure(connection, submissionId);

      expect(await findFeatureSeriesPath(connection, featureId)).to.be.null;
    });

    it('returns null for an open feature whose series has ended', async () => {
      const submissionId = await createSubmissionInSeries(connection, root.series_id);
      const featureId = await createTestFeature(connection, submissionId, 'survey', { name: 'open' });
      await rebuildClosure(connection, submissionId);
      const path = [{ series_id: root.series_id, name: root.name }];
      expect(await findFeatureSeriesPath(connection, featureId)).to.deep.equal(path);

      await endTestSeries(connection, root.series_id);

      expect(await findFeatureSeriesPath(connection, featureId)).to.be.null;
      await expectSeriesNotFound(connection, root.series_id);
    });

    it('returns null for a feature whose series holds only secured features, though the parent is public', async () => {
      const child = await createSubseries(root);
      await createOpenSubmissionInSeries(connection, root.series_id);
      const submissionId = await createSubmissionInSeries(connection, child.series_id);
      const featureId = await createTestFeature(connection, submissionId, 'survey', { name: 'secured' });
      await secureFeature(connection, featureId);
      await rebuildClosure(connection, submissionId);

      expect(await findFeatureSeriesPath(connection, featureId)).to.be.null;
      await expectSeriesPublic(connection, root.series_id, 1);
      await expectSeriesNotFound(connection, child.series_id);
    });

    it('returns the path for a secured feature whose series also holds an open feature', async () => {
      const submissionId = await createSubmissionInSeries(connection, root.series_id);
      const securedId = await createTestFeature(connection, submissionId, 'survey', { name: 'secured' });
      await createTestFeature(connection, submissionId, 'survey', { name: 'open' });
      await secureFeature(connection, securedId);
      await rebuildClosure(connection, submissionId);

      const path = await findFeatureSeriesPath(connection, securedId);

      expect(path).to.deep.equal([{ series_id: root.series_id, name: root.name }]);
      await expectSeriesPublic(connection, root.series_id, 1);
    });

    it('returns the path for a superseded feature only while its series is public', async () => {
      const submissionId = await createSubmissionInSeries(connection, root.series_id);
      const oldId = await createTestFeature(connection, submissionId, 'survey', { name: 'old' });
      const newId = await createTestFeature(connection, submissionId, 'survey', { name: 'new' });
      await connection.sql(SQL`
        UPDATE submission_feature
        SET record_end_date = now(), successor_submission_feature_id = ${newId}
        WHERE submission_feature_id = ${oldId};
      `);
      await rebuildClosure(connection, submissionId);

      const path = await findFeatureSeriesPath(connection, oldId);

      expect(path).to.deep.equal([{ series_id: root.series_id, name: root.name }]);
      await expectSeriesPublic(connection, root.series_id, 1);

      await connection.sql(
        SQL`UPDATE submission_feature SET record_end_date = now() WHERE submission_feature_id = ${newId};`
      );
      await rebuildClosure(connection, submissionId);

      expect(await findFeatureSeriesPath(connection, oldId)).to.be.null;
      await expectSeriesNotFound(connection, root.series_id);
    });

    it('resolves no row, and so no path, for an id no feature has', async () => {
      const row = await new SeriesRepository(connection).findPublicSeriesPathBySubmissionFeatureId(MAX_INTEGER_ID);

      expect(row).to.be.undefined;
      expect(await findFeatureSeriesPath(connection, MAX_INTEGER_ID)).to.be.null;
    });
  });
});
