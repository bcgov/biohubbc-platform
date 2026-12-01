// Integration test for the indexed-property read paths that surface reference-typed values as structured
// objects: the search result row `properties` JSON (SearchFeatureRepository) and the feature-detail
// properties list (SubmissionFeaturePropertyRepository). Both must emit the same object for the same
// indexed row, and the list path must search and sort on the object's label.
//
// Fixtures write canonical rows straight into the typed property tables against seeded feature types.
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { FeaturePropertyRepository } from '../../repositories/feature-property-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SubmissionFeaturePropertyRepository } from '../../repositories/submission-feature-property-repository';
import { BlueprintCompositionService } from '../../services/blueprint-composition-service';
import { BlueprintFeatureTypeService } from '../../services/blueprint-feature-type-service';
import { BlueprintVersionService } from '../../services/blueprint-version-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import {
  addCodeProperty,
  addTaxonProperty,
  createBlueprintFeatureTypeProperty,
  createCodesetCode,
  createTaxon,
  getBlueprintFeatureTypePropertyId,
  insertSubmissionFeaturePropertyFeature
} from '../helpers/test-feature-property-helpers';
import {
  createTestFeature,
  createTestSubmission,
  getActiveDefaultBlueprintId
} from '../helpers/test-submission-helpers';

// Deterministic token: no seeded value contains it, so label searches can't match pre-existing data.
const TOKEN = 'INTPROPVAL411';

describe('Indexed property value read paths (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let propertyRepository: SubmissionFeaturePropertyRepository;
  let searchRepository: SearchFeatureRepository;
  let closureService: SubmissionFeatureClosureService;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    propertyRepository = new SubmissionFeaturePropertyRepository(connection);
    searchRepository = new SearchFeatureRepository(connection);
    closureService = new SubmissionFeatureClosureService(connection);
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
  });

  /**
   * Complete the fixture ingestion state and read a feature through the public search path.
   * Newest features sort first so the fixture is on the first page regardless of how many seeded
   * features share its type.
   */
  async function findSearchRow(featureTypeName: string, submissionFeatureId: number) {
    // Direct fixture inserts bypass ingestion. Search requires closure rows, including the self-loop,
    // both for discovery and to establish that a feature is unsecured.
    const result = await connection.sql(SQL`
      SELECT submission_upload_id FROM submission_feature WHERE submission_feature_id = ${submissionFeatureId};
    `);
    await closureService.computeClosureForUpload(result.rows[0].submission_upload_id);

    const rows = await searchRepository.searchFeaturesByExpressionTree(featureTypeName, null, {
      limit: 25,
      sort: 'submission_feature_id',
      order: 'desc'
    });

    const row = rows.find((candidate) => candidate.submission_feature_id === submissionFeatureId);
    expect(row, `search row for feature ${submissionFeatureId}`).to.not.be.undefined;

    return row!;
  }

  /** Read back the TSN the fixture assigned to a taxon row. */
  async function getTaxonTsn(taxonId: number): Promise<number> {
    const result = await connection.sql(SQL`SELECT itis_tsn FROM taxon WHERE taxon_id = ${taxonId};`);

    return result.rows[0].itis_tsn;
  }

  describe('taxon values', () => {
    // A taxon value belongs on a taxon-declared property. `species_observation.taxon_id` reads like
    // one but is declared `number` — 20260820120000 moved it back, storing the public ITIS TSN.
    const featureTypeName = 'habitat_feature';
    const propertyName = 'associated_species';

    it('returns the same structured taxon value from the search row and the properties list', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const taxonId = await createTaxon(connection, `Canis ${TOKEN}`, 'Gray Wolf', null, null, 'Species');
      await addTaxonProperty(connection, featureId, propertyName, taxonId);

      const expected = { taxon_id: taxonId, tsn: await getTaxonTsn(taxonId), rank: 'Species', label: `Canis ${TOKEN}` };

      const rows = await propertyRepository.getSubmissionFeatureProperties(featureId, { page: 1, limit: 25 });
      const taxonRow = rows.find((row) => row.id.startsWith('taxon:'));
      expect(taxonRow).to.not.be.undefined;
      expect(taxonRow?.value).to.deep.equal(expected);

      const searchRow = await findSearchRow(featureTypeName, featureId);
      const searchValue = searchRow.properties[propertyName];
      expect(Array.isArray(searchValue) ? searchValue[0] : searchValue).to.deep.equal(expected);
    });

    it('labels a taxon with the scientific name, and keeps a null rank', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const taxonId = await createTaxon(connection, `Ursus ${TOKEN}`, 'Black Bear');
      await addTaxonProperty(connection, featureId, propertyName, taxonId);

      const rows = await propertyRepository.getSubmissionFeatureProperties(featureId, { page: 1, limit: 25 });
      const taxonRow = rows.find((row) => row.id.startsWith('taxon:'));

      expect(taxonRow?.value).to.include({ taxon_id: taxonId, rank: null, label: `Ursus ${TOKEN}` });
    });

    it('searches the properties list by the taxon label, not by its identifiers', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const taxonId = await createTaxon(connection, `Alces ${TOKEN}`, 'Moose', null, null, 'Species');
      await addTaxonProperty(connection, featureId, propertyName, taxonId);

      const byLabel = await propertyRepository.getSubmissionFeatureProperties(
        featureId,
        { page: 1, limit: 25 },
        { search: `alces ${TOKEN.toLowerCase()}` }
      );
      expect(byLabel.map((row) => row.id.split(':')[0])).to.deep.equal(['taxon']);
      expect(await propertyRepository.getSubmissionFeaturePropertiesCount(featureId, { search: 'alces' })).to.equal(1);

      const byTsn = await propertyRepository.getSubmissionFeatureProperties(
        featureId,
        { page: 1, limit: 25 },
        { search: String(await getTaxonTsn(taxonId)) }
      );
      expect(byTsn).to.be.empty;
    });

    it('omits taxa that have been end-dated, on both read paths', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const taxonId = await createTaxon(connection, `Vulpes ${TOKEN}`, 'Red Fox', null, null, 'Species');
      await addTaxonProperty(connection, featureId, propertyName, taxonId);
      await connection.sql(SQL`
        UPDATE taxon SET record_end_date = now() - interval '1 day' WHERE taxon_id = ${taxonId};
      `);

      const rows = await propertyRepository.getSubmissionFeatureProperties(featureId, { page: 1, limit: 25 });
      expect(rows.filter((row) => row.id.startsWith('taxon:'))).to.be.empty;

      const searchRow = await findSearchRow(featureTypeName, featureId);
      expect(searchRow.properties[propertyName]).to.be.undefined;
    });

    it('sorts the properties list by the taxon label when sorting by value', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const lateTaxonId = await createTaxon(connection, `Zapus ${TOKEN}`, 'Jumping Mouse');
      const earlyTaxonId = await createTaxon(connection, `Alces ${TOKEN}`, 'Moose');
      await addTaxonProperty(connection, featureId, propertyName, lateTaxonId);
      await addTaxonProperty(connection, featureId, propertyName, earlyTaxonId);

      const ascending = await propertyRepository.getSubmissionFeatureProperties(featureId, {
        page: 1,
        limit: 25,
        sort: 'value',
        order: 'asc'
      });
      const labels = ascending
        .filter((row) => row.id.startsWith('taxon:'))
        .map((row) => (typeof row.value === 'string' ? row.value : row.value.label));

      expect(labels).to.deep.equal([`Alces ${TOKEN}`, `Zapus ${TOKEN}`]);
    });
  });

  describe('code values', () => {
    const featureTypeName = 'survey';
    const propertyName = 'site_select_strategy';

    it('returns the same structured code value from the search row and the properties list', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const codeId = await createCodesetCode(connection, 'random', `Random ${TOKEN}`, null, {
        key: `site_select_strategies_${TOKEN}`,
        label: 'Site Selection Strategies'
      });
      await addCodeProperty(connection, featureId, propertyName, codeId);

      const expected = {
        codeset_key: `site_select_strategies_${TOKEN}`,
        codeset_label: 'Site Selection Strategies',
        code_key: 'random',
        code_label: `Random ${TOKEN}`,
        label: `Random ${TOKEN}`
      };

      const rows = await propertyRepository.getSubmissionFeatureProperties(featureId, { page: 1, limit: 25 });
      const codeRow = rows.find((row) => row.id.startsWith('code:'));
      expect(codeRow).to.not.be.undefined;
      expect(codeRow?.value).to.deep.equal(expected);

      const searchRow = await findSearchRow(featureTypeName, featureId);
      const searchValue = searchRow.properties[propertyName];
      expect(Array.isArray(searchValue) ? searchValue[0] : searchValue).to.deep.equal(expected);
    });

    it('omits codes that have been end-dated, on both read paths', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const codeId = await createCodesetCode(connection, 'stratified', `Stratified ${TOKEN}`, null, {
        key: `strategies_ended_${TOKEN}`
      });
      await addCodeProperty(connection, featureId, propertyName, codeId);
      await connection.sql(SQL`
        UPDATE contributor_codeset_code SET record_end_date = now() - interval '1 day'
        WHERE contributor_codeset_code_id = ${codeId};
      `);

      const rows = await propertyRepository.getSubmissionFeatureProperties(featureId, { page: 1, limit: 25 });
      expect(rows.filter((row) => row.id.startsWith('code:'))).to.be.empty;

      const searchRow = await findSearchRow(featureTypeName, featureId);
      expect(searchRow.properties[propertyName]).to.be.undefined;
    });

    it('searches the properties list by the code label, not by the codeset key', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const codeId = await createCodesetCode(connection, 'systematic', `Systematic ${TOKEN}`, null, {
        key: `strategies_${TOKEN}`
      });
      await addCodeProperty(connection, featureId, propertyName, codeId);

      const byLabel = await propertyRepository.getSubmissionFeatureProperties(
        featureId,
        { page: 1, limit: 25 },
        { search: `systematic ${TOKEN.toLowerCase()}` }
      );
      expect(byLabel.map((row) => row.id.split(':')[0])).to.deep.equal(['code']);

      const byCodesetKey = await propertyRepository.getSubmissionFeatureProperties(
        featureId,
        { page: 1, limit: 25 },
        { search: `strategies_${TOKEN.toLowerCase()}` }
      );
      expect(byCodesetKey).to.be.empty;
    });
  });

  describe('feature reference values', () => {
    const sourceFeatureTypeName = 'sample_period';
    const targetFeatureTypeName = 'sample_site';

    it('returns the same structured feature reference value from the search row and the properties list', async () => {
      const submissionId = await createTestSubmission(connection);
      const { blueprintFeatureTypePropertyId, propertyName } = await createBlueprintFeatureTypeProperty(
        connection,
        sourceFeatureTypeName,
        targetFeatureTypeName
      );
      const targetId = await createTestFeature(connection, submissionId, targetFeatureTypeName, {});
      const sourceId = await createTestFeature(connection, submissionId, sourceFeatureTypeName, {});
      await insertSubmissionFeaturePropertyFeature(connection, sourceId, blueprintFeatureTypePropertyId, targetId);

      const urn = `urn:${submissionId}:${targetFeatureTypeName}:${targetId}`;
      const expected = { urn, label: urn };

      const rows = await propertyRepository.getSubmissionFeatureProperties(sourceId, { page: 1, limit: 25 });
      const featureRow = rows.find((row) => row.id.startsWith('feature:'));
      expect(featureRow).to.not.be.undefined;
      expect(featureRow?.value).to.deep.equal(expected);

      const searchRow = await findSearchRow(sourceFeatureTypeName, sourceId);
      const searchValue = searchRow.properties[propertyName];
      expect(Array.isArray(searchValue) ? searchValue[0] : searchValue).to.deep.equal(expected);
    });

    it('retains ended references in direct detail reads but omits them from current search results', async () => {
      const submissionId = await createTestSubmission(connection);
      const { blueprintFeatureTypePropertyId, propertyName } = await createBlueprintFeatureTypeProperty(
        connection,
        sourceFeatureTypeName,
        targetFeatureTypeName
      );
      const targetId = await createTestFeature(connection, submissionId, targetFeatureTypeName, {});
      const sourceId = await createTestFeature(connection, submissionId, sourceFeatureTypeName, {});
      await insertSubmissionFeaturePropertyFeature(connection, sourceId, blueprintFeatureTypePropertyId, targetId);
      await connection.sql(SQL`
        UPDATE submission_feature SET record_end_date = now() - interval '1 day' WHERE submission_feature_id = ${targetId};
      `);

      const rows = await propertyRepository.getSubmissionFeatureProperties(sourceId, { page: 1, limit: 25 });
      const urn = `urn:${submissionId}:${targetFeatureTypeName}:${targetId}`;
      const featureRows = rows.filter((row) => row.id.startsWith('feature:'));
      expect(featureRows).to.have.length(1);
      const expected = { urn, label: urn };
      expect(featureRows[0].value).to.deep.equal(expected);

      const searchRow = await findSearchRow(sourceFeatureTypeName, sourceId);
      expect(searchRow.properties[propertyName]).to.be.undefined;
    });

    it('omits references to targets that have never been published on both read paths', async () => {
      const submissionId = await createTestSubmission(connection);
      const { blueprintFeatureTypePropertyId, propertyName } = await createBlueprintFeatureTypeProperty(
        connection,
        sourceFeatureTypeName,
        targetFeatureTypeName
      );
      const targetId = await createTestFeature(connection, submissionId, targetFeatureTypeName, {});
      const sourceId = await createTestFeature(connection, submissionId, sourceFeatureTypeName, {});
      await insertSubmissionFeaturePropertyFeature(connection, sourceId, blueprintFeatureTypePropertyId, targetId);
      await connection.sql(
        SQL`UPDATE submission_feature SET record_effective_date = NULL WHERE submission_feature_id = ${targetId};`
      );
      const rows = await propertyRepository.getSubmissionFeatureProperties(sourceId, { page: 1, limit: 25 });
      expect(rows.filter((row) => row.id.startsWith('feature:'))).to.be.empty;
      const searchRow = await findSearchRow(sourceFeatureTypeName, sourceId);
      expect(searchRow.properties[propertyName]).to.be.undefined;
    });
  });

  /** Attach one uploaded artifact to a feature, the way ingestion does for a file feature. */
  async function attachArtifact(featureId: number, objectKey: string): Promise<void> {
    const systemUserId = connection.systemUserId();
    const artifact = await connection.sql(SQL`
      INSERT INTO artifact (bucket, object_key, artifact_status, uploaded_at, format, create_user)
      VALUES ('integration-test', ${objectKey}, 'uploaded', now(), 'bin', ${systemUserId})
      RETURNING artifact_id;
    `);
    await connection.sql(SQL`
      INSERT INTO submission_feature_artifact (submission_feature_id, artifact_id, create_user)
      VALUES (${featureId}, ${artifact.rows[0].artifact_id}, ${systemUserId});
    `);
  }

  /** End-date one Blueprint assignment. */
  async function retireAssignment(blueprintFeatureTypePropertyId: number): Promise<void> {
    await connection.sql(SQL`
      UPDATE blueprint_feature_type_property
      SET record_end_date = now()
      WHERE blueprint_feature_type_property_id = ${blueprintFeatureTypePropertyId};
    `);
  }

  /** Insert a number property that no Blueprint assigns yet and return its id. */
  async function createUnassignedNumberProperty(): Promise<{ featurePropertyId: number; name: string }> {
    const name = `${TOKEN.toLowerCase()}_${Date.now()}`;
    const result = await connection.sql(SQL`
      INSERT INTO feature_property (feature_property_type_id, name, display_name, record_effective_date, create_user)
      SELECT fpt.feature_property_type_id, ${name}, ${name}, now(), ${connection.systemUserId()}
      FROM feature_property_type fpt
      WHERE fpt.name = 'number'
      RETURNING feature_property_id;
    `);
    return { featurePropertyId: result.rows[0].feature_property_id, name };
  }

  describe('artifact values', () => {
    const featureTypeName = 'file';

    it('keeps labelling an artifact with its property after the assignment is retired', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      const objectKey = `uploads/${TOKEN}/hello.bin`;
      await attachArtifact(featureId, objectKey);

      const before = await propertyRepository.getSubmissionFeatureProperties(featureId, { page: 1, limit: 25 });
      expect(before.find((row) => row.id.startsWith('artifact_key:'))?.value).to.equal(objectKey);

      await retireAssignment(await getBlueprintFeatureTypePropertyId(connection, featureId, 'artifact_key'));

      const after = await propertyRepository.getSubmissionFeatureProperties(featureId, { page: 1, limit: 25 });
      expect(after.find((row) => row.id.startsWith('artifact_key:'))?.value).to.equal(objectKey);
    });
  });

  describe('property columns', () => {
    const featureTypeName = 'capture';

    it('lists a property assigned to the feature type only under a Blueprint that is not the default', async () => {
      const { featurePropertyId, name } = await createUnassignedNumberProperty();
      const blueprintVersionService = new BlueprintVersionService(connection);
      const blueprintCompositionService = new BlueprintCompositionService(connection);
      const blueprintFeatureTypeService = new BlueprintFeatureTypeService(connection);
      const draft = await blueprintVersionService.createBlueprintVersion(
        await getActiveDefaultBlueprintId(connection),
        {}
      );
      const featureTypes = await blueprintFeatureTypeService.getBlueprintFeatureTypes(
        draft.blueprint_id,
        { keyword: featureTypeName },
        { page: 1, limit: 100 }
      );
      const blueprintFeatureType = featureTypes.types.find((featureType) => featureType.name === featureTypeName);
      expect(blueprintFeatureType, `draft includes ${featureTypeName}`).to.not.be.undefined;
      await blueprintCompositionService.createBlueprintFeatureTypeProperty(draft.blueprint_id, {
        blueprintFeatureTypeId: blueprintFeatureType!.blueprint_feature_type_id,
        featurePropertyId
      });

      const columns = await new FeaturePropertyRepository(connection).getFeatureTypeProperties(featureTypeName);

      expect(columns.map((column) => column.name)).to.include(name);
      // The draft copied every existing assignment, so each property is still one column.
      expect(columns.filter((column) => column.name === 'comment')).to.have.lengthOf(1);
    });

    it('keeps a column whose assignment has been retired', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      await retireAssignment(await getBlueprintFeatureTypePropertyId(connection, featureId, 'comment'));

      const columns = await new FeaturePropertyRepository(connection).getFeatureTypeProperties(featureTypeName);

      expect(columns.map((column) => column.name)).to.include('comment');
    });
  });
});
