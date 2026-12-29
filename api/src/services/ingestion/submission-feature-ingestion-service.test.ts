import { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import { getMockDBConnection } from '../../__mocks__/db';
import { ApiConflictError } from '../../errors/api-error';
import { IFlattenedBlock } from '../../models/submission-feature';
import { FeatureIngestionRepository } from '../../repositories/ingestion/feature-ingestion-repository';
import { SubmissionFeatureIngestionService } from './submission-feature-ingestion-service';

describe('SubmissionFeatureIngestionService', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('ingestFeatureBatch', () => {
    it('persists shallow-validated feature rows with raw payload and byte size', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      const insertStub = sinon.stub(FeatureIngestionRepository.prototype, 'insertSubmissionFeatures').resolves(2);
      const knownFeatureTypeMap = new Map<string, number>([
        ['survey', 1],
        ['sample_site', 2]
      ]);

      const features: IFlattenedBlock[] = [
        {
          id: 'feature-1',
          type: 'survey',
          properties: { name: 'Test Survey' },
          content: ['feature-2'],
          parent: null,
          universal_id: 'external-survey-1'
        },
        {
          id: 'feature-2',
          type: 'sample_site',
          properties: { name: 'Site A' },
          content: [],
          parent: 'feature-1'
        }
      ];

      await service.ingestFeatureBatch(42, 'submission-upload-1', features, knownFeatureTypeMap);

      expect(insertStub.calledOnce).to.be.true;
      const insertedRows = insertStub.firstCall.args[0];
      expect(insertedRows).to.have.length(2);

      expect(insertedRows[0]).to.include({
        submissionId: 42,
        submissionUploadId: 'submission-upload-1',
        sourceId: 'feature-1',
        featureTypeId: 1,
        featureTypeName: 'survey',
        universalId: 'external-survey-1'
      });
      expect(JSON.parse(insertedRows[0].dataJson)).to.deep.equal({
        id: 'feature-1',
        type: 'survey',
        properties: { name: 'Test Survey' },
        content: ['feature-2'],
        parent: null,
        universal_id: 'external-survey-1'
      });
      expect(insertedRows[0].dataByteSize).to.equal(Buffer.byteLength(insertedRows[0].dataJson));
      expect(insertedRows[0].contentHash).to.match(/^[0-9a-f]{64}$/);
      expect(insertedRows[1].contentHash).to.match(/^[0-9a-f]{64}$/);
      expect(insertedRows[0].contentHash).to.not.equal(insertedRows[1].contentHash);
    });

    it('returns early when batch is empty', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      const insertStub = sinon.stub(FeatureIngestionRepository.prototype, 'insertSubmissionFeatures').resolves(0);

      await service.ingestFeatureBatch(42, 'submission-upload-1', [], new Map([['survey', 1]]));

      expect(insertStub.called).to.be.false;
    });

    it('inserts a retired feature type using its original feature type id', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      const insertStub = sinon.stub(FeatureIngestionRepository.prototype, 'insertSubmissionFeatures').resolves(1);
      const knownFeatureTypeMap = new Map<string, number>([
        ['dataset', 1],
        ['survey', 2]
      ]);
      const feature: IFlattenedBlock = {
        id: 'legacy-feature',
        type: 'dataset',
        properties: { name: 'Legacy Dataset' },
        content: [],
        parent: null
      };

      await service.ingestFeatureBatch(42, 'submission-upload-1', [feature], knownFeatureTypeMap);

      expect(insertStub.calledOnce).to.be.true;
      const insertedRows = insertStub.firstCall.args[0];
      expect(insertedRows).to.have.length(1);
      expect(insertedRows[0]).to.include({
        submissionId: 42,
        submissionUploadId: 'submission-upload-1',
        sourceId: 'legacy-feature',
        featureTypeId: 1
      });
      expect(JSON.parse(insertedRows[0].dataJson)).to.deep.equal(feature);
    });

    it('skips unknown feature types and only inserts known feature rows', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      const insertStub = sinon.stub(FeatureIngestionRepository.prototype, 'insertSubmissionFeatures').resolves(1);
      const knownFeatureTypeMap = new Map<string, number>([['survey', 1]]);

      const features: IFlattenedBlock[] = [
        {
          id: 'feature-1',
          type: 'survey',
          properties: { name: 'Test Survey' },
          content: [],
          parent: null
        },
        {
          id: 'feature-2',
          type: 'unknown_type',
          properties: { name: 'Unknown Feature' },
          content: [],
          parent: null
        }
      ];

      await service.ingestFeatureBatch(42, 'submission-upload-1', features, knownFeatureTypeMap);

      expect(insertStub.calledOnce).to.be.true;
      const insertedRows = insertStub.firstCall.args[0] as Array<{ sourceId: string; featureTypeId: number }>;
      expect(insertedRows).to.have.length(1);
      expect(insertedRows[0]).to.include({ sourceId: 'feature-1', featureTypeId: 1 });
    });

    it('matches a feature type whatever its case or padding in the tarball', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      const insertStub = sinon.stub(FeatureIngestionRepository.prototype, 'insertSubmissionFeatures').resolves(1);
      const feature: IFlattenedBlock = {
        id: 'feature-1',
        type: ' Linework ',
        properties: { name: 'Fence line' },
        content: [],
        parent: null
      };

      await service.ingestFeatureBatch(42, 'submission-upload-1', [feature], new Map([['linework', 30]]));

      expect(insertStub.calledOnce).to.be.true;
      const insertedRows = insertStub.firstCall.args[0];
      expect(insertedRows).to.have.length(1);
      expect(insertedRows[0]).to.include({ featureTypeId: 30, featureTypeName: 'linework' });
      expect(JSON.parse(insertedRows[0].dataJson)).to.deep.equal(feature);
    });
  });
  describe('deleteSubmissionFeaturesBySubmissionUploadId', () => {
    it('deletes the features of one submission upload attempt after the security guard has passed', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      const guardStub = sinon
        .stub(service.submissionFeatureSecurityService, 'lockSubmissionFeatureSecurityForFeatureDelete')
        .resolves();
      const deleteStub = sinon
        .stub(FeatureIngestionRepository.prototype, 'deleteSubmissionFeaturesBySubmissionUploadId')
        .resolves();

      await service.deleteSubmissionFeaturesBySubmissionUploadId('submission-upload-1');

      sinon.assert.callOrder(guardStub, deleteStub);
      sinon.assert.calledOnceWithExactly(guardStub, 'submission-upload-1');
      expect(deleteStub.calledOnceWithExactly('submission-upload-1')).to.be.true;
    });

    it('deletes nothing when a security rule names a feature of the upload', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      const refusal = new ApiConflictError('refused');
      sinon
        .stub(service.submissionFeatureSecurityService, 'lockSubmissionFeatureSecurityForFeatureDelete')
        .rejects(refusal);
      const deleteStub = sinon
        .stub(FeatureIngestionRepository.prototype, 'deleteSubmissionFeaturesBySubmissionUploadId')
        .resolves();

      let thrown: unknown;
      try {
        await service.deleteSubmissionFeaturesBySubmissionUploadId('submission-upload-1');
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.equal(refusal);
      sinon.assert.notCalled(deleteStub);
    });
  });
  describe('getKnownFeatureTypeMap', () => {
    it('maps active and retired feature type names to identifiers', async () => {
      const service = new SubmissionFeatureIngestionService(getMockDBConnection());
      sinon.stub(FeatureIngestionRepository.prototype, 'getKnownFeatureTypeMap').resolves([
        { feature_type_id: 1, name: 'survey', display_name: 'Survey', description: null },
        { feature_type_id: 2, name: 'dataset', display_name: 'Dataset', description: null }
      ]);

      expect(await service.getKnownFeatureTypeMap()).to.eql(
        new Map([
          ['survey', 1],
          ['dataset', 2]
        ])
      );
    });
  });
});
