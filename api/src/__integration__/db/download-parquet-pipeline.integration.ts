// Integration test for the Parquet download pipeline — verifies the typed-table
// cursor + hydration path that reads from submission_feature_property_* tables
// and resolves code labels, taxon names, geometry GeoJSON, and JSONB fallback.
//
// Tests the stored-feature-set cursor + hydration helper that powers
// `DownloadPipelineService.writeFeatureTypeParquet`:
//   streamFeatureBaseByFeatureIds  →  fetchTypedPropertyRows
//
// Also covers: status transitions and the writeFeatureTypeParquet artifact contract
// (one artifact + one download_version_artifact row per feature type, idempotent on retry).
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import * as parquetjs from '@dsnp/parquetjs';
import { expect } from 'chai';
import { randomInt, randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError, ApiValidationError } from '../../errors/api-error';
import { DATETIME_DATE_SUFFIX, DATETIME_TIME_SUFFIX } from '../../models/datetime-column';
import { ParquetFeatureData } from '../../models/download';
import { DownloadStatusEnum } from '../../models/download-status';
import { PolicyEffect } from '../../models/policy-statement';
import { ActivePolicyStatementWithExpression } from '../../repositories/authorization/policy-statement-repository';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { BaseFeatureRow, DownloadRepository } from '../../repositories/download/download-repository';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { buildBroadFeatureTypeSubquery } from '../../repositories/expression-evaluation';
import { PolicyService } from '../../services/access-policy/policy-service';
import { PolicyStatementService } from '../../services/access-policy/policy-statement-service';
import { BlueprintCompositionService } from '../../services/blueprint-composition-service';
import { BlueprintFeatureTypeService } from '../../services/blueprint-feature-type-service';
import { BlueprintVersionService } from '../../services/blueprint-version-service';
import { DownloadPipelineService } from '../../services/download/download-pipeline-service';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadService } from '../../services/download/download-service';
import { ObjectStorageService } from '../../services/object-storage/object-storage-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { TicketService } from '../../services/ticket-service';
import { CsvPropertyDefinition } from '../../utils/csv-utils';
import { buildParquetKey } from '../../utils/export-utils';
import { allOf, predicate } from '../helpers/test-expression-helpers';
import {
  addPropertyValue,
  createAssignedFeatureProperty,
  createBlueprintFeatureTypeProperty,
  createTestUpload,
  getBlueprintFeatureTypePropertyId,
  insertSubmissionFeaturePropertyFeature
} from '../helpers/test-feature-property-helpers';
import { secureFeature, setupFullAccess } from '../helpers/test-rbac-helpers';
import {
  createTestFeature,
  createTestSubmission,
  getActiveDefaultBlueprintId
} from '../helpers/test-submission-helpers';

/**
 * Helper: assemble ParquetFeatureData from base rows + typed property rows.
 * Mirrors the service-layer hydrateFeatureBatch logic for integration testing.
 * Pure function — extracted to module scope so it is not re-created per test.
 */
function assembleFeatureData(
  baseBatch: {
    submission_feature_id: number;
    uuid: string;
    feature_type_name: string;
    data: Record<string, any>;
    parent_uuid: string | null;
  }[],
  typedRows: { submission_feature_id: number; name: string; value: any }[],
  properties: CsvPropertyDefinition[]
): ParquetFeatureData[] {
  const JSONB_FALLBACK_TYPES = new Set(['array', 'object', 'artifact_key']);

  const propertyMap = new Map<number, Record<string, any>>();
  for (const row of typedRows) {
    if (!propertyMap.has(row.submission_feature_id)) {
      propertyMap.set(row.submission_feature_id, {});
    }
    propertyMap.get(row.submission_feature_id)![row.name] = row.value;
  }

  return baseBatch.map((baseRow) => {
    const typedProps = propertyMap.get(baseRow.submission_feature_id) ?? {};
    const data: Record<string, any> = {};

    for (const prop of properties) {
      const propName = prop.feature_property_name;
      if (JSONB_FALLBACK_TYPES.has(prop.feature_property_type_name)) {
        data[propName] = baseRow.data?.properties?.[propName] ?? null;
      } else if (prop.feature_property_type_name === 'datetime') {
        // Mirror production hydrator: datetime properties are projected as two
        // synthetic rows (`<prop>_date`, `<prop>_time`); write both keys.
        const dateKey = `${propName}${DATETIME_DATE_SUFFIX}`;
        const timeKey = `${propName}${DATETIME_TIME_SUFFIX}`;
        data[dateKey] = typedProps[dateKey] ?? null;
        data[timeKey] = typedProps[timeKey] ?? null;
      } else if (propName in typedProps) {
        data[propName] = typedProps[propName];
      } else {
        data[propName] = null;
      }
    }

    return {
      submission_feature_id: baseRow.submission_feature_id,
      uuid: baseRow.uuid,
      feature_type_name: baseRow.feature_type_name,
      data,
      parent_uuid: baseRow.parent_uuid
    };
  });
}

/**
 * Helper: stub @dsnp/parquetjs ParquetWriter.openStream and ObjectStorageService.uploadStream.
 *
 * The Parquet writer is replaced with a no-op that never writes to the stream,
 * so the PassThrough receives zero bytes (hash = SHA-256 of empty input, byteCount = 0).
 * The upload is stubbed to resolve without consuming the stream. The real SQL paths
 * for ArtifactService.insertArtifact and DownloadVersionRepository.createDownloadVersionArtifact
 * remain unstubbed — those are exactly the idempotency contracts we verify.
 */
function stubParquetAndUpload(): { uploadStub: sinon.SinonStub } {
  const mockWriter = { appendRow: sinon.stub().resolves(), close: sinon.stub().resolves(), setMetadata: sinon.stub() };
  sinon.stub(parquetjs.ParquetWriter, 'openStream').resolves(mockWriter as any);
  const uploadStub = sinon.stub(ObjectStorageService.prototype, 'uploadStream').resolves();
  return { uploadStub };
}

describe('Download Parquet pipeline (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let downloadRepo: DownloadRepository;
  let downloadVersionRepo: DownloadVersionRepository;
  let pipelineService: DownloadPipelineService;
  let downloadService: DownloadService;
  let policyService: DownloadPolicyService;
  let scopeRepo: SecurityScopeRepository;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    downloadRepo = new DownloadRepository(connection);
    downloadVersionRepo = new DownloadVersionRepository(connection);
    pipelineService = new DownloadPipelineService(connection);
    downloadService = new DownloadService(connection);
    policyService = new DownloadPolicyService(connection);
    scopeRepo = new SecurityScopeRepository(connection);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * Helper: create a download policy + download row in one shot, returning the
   * download id. The returned download is the standard broad-path policy used
   * by the writeFeatureTypeParquet tests below.
   */
  async function createPolicyDownload(): Promise<string> {
    const { policy_id } = await policyService.createDownloadPolicy({
      name: `pq-pipeline-test-${Date.now()}-${randomUUID().slice(0, 8)}`,
      description: null,
      expressionId: null
    });
    const { download_id } = await downloadService.createDownload({
      policyId: policy_id,
      format: 'parquet',
      requestedBy: connection.systemUserId()
    });
    return download_id;
  }

  /**
   * Helper: materialize a download_version for the given download, returning the
   * version id. The Parquet pipeline links each produced artifact to this version
   * via download_version_artifact, so the writeFeatureTypeParquet tests below need
   * a real version row (FK target). Reads resolve the most-recent active version —
   * there is no stored current-version pointer to set.
   */
  async function createDownloadVersionFor(downloadId: string): Promise<string> {
    const version = await downloadVersionRepo.createDownloadVersion(downloadId, null, 'approved');
    return version.download_version_id;
  }

  /**
   * Insert ONE submission_feature bound to a SPECIFIC upload, resolving feature_type_id by name.
   *
   * The export security filter resolves "is this feature secured" via the precomputed closure
   * (isEffectivelySecured), which needs the feature's closure SELF-LOOP. That self-loop only
   * exists after computeClosureForUpload runs for the feature's upload. createTestFeature mints a NEW
   * upload per call and never rebuilds the closure, so a feature secured that way reads as unsecured and
   * is NOT stripped. The security tests therefore seed features directly under a SHARED upload via
   * createTestUpload + this helper, then rebuild the closure AFTER securing and BEFORE the subquery.
   *
   * @returns The new submission_feature_id.
   */
  async function insertFeatureRow(params: {
    submissionId: number;
    submissionUploadId: string;
    featureTypeName: string;
    parentFeatureId?: number;
  }): Promise<number> {
    const result = await connection.sql(SQL`
      INSERT INTO submission_feature (
        submission_id,
        submission_upload_id,
        feature_type_id,
        parent_submission_feature_id,
        data,
        data_byte_size,
        record_effective_date
      )
      VALUES (
        ${params.submissionId},
        ${params.submissionUploadId}::uuid,
        (SELECT feature_type_id FROM feature_type WHERE name = ${params.featureTypeName} LIMIT 1),
        ${params.parentFeatureId ?? null},
        '{}'::jsonb,
        500,
        now()
      )
      RETURNING submission_feature_id;
    `);

    return result.rows[0].submission_feature_id;
  }

  /**
   * Helper: insert a typed property row into the appropriate submission_feature_property_* table.
   *
   * The assignment is given by id, or by property name to resolve the feature's own assignment of it.
   * For string/number/boolean/timestamp/geometry: inserts (submission_feature_id, blueprint_feature_type_property_id, value).
   * For code: value is the contributor_codeset_code_id.
   * For taxon: value is the taxon_id.
   * For geometry: value is a GeoJSON string passed through ST_GeomFromGeoJSON.
   */
  async function insertTypedPropertyRow(
    tableName: string,
    submissionFeatureId: number,
    assignment: number | string,
    value: unknown
  ): Promise<void> {
    // A property name resolves to the feature's assignment of it in its upload's Blueprint.
    const blueprintFeatureTypePropertyId =
      typeof assignment === 'string'
        ? await getBlueprintFeatureTypePropertyId(connection, submissionFeatureId, assignment)
        : assignment;

    if (tableName === 'submission_feature_property_code') {
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_code (submission_feature_id, blueprint_feature_type_property_id, contributor_codeset_code_id)
        VALUES (${submissionFeatureId}, ${blueprintFeatureTypePropertyId}, ${value as number});
      `);
    } else if (tableName === 'submission_feature_property_taxon') {
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_taxon (submission_feature_id, blueprint_feature_type_property_id, taxon_id)
        VALUES (${submissionFeatureId}, ${blueprintFeatureTypePropertyId}, ${value as number});
      `);
    } else if (tableName === 'submission_feature_property_geometry') {
      await connection.query(
        `INSERT INTO submission_feature_property_geometry (submission_feature_id, blueprint_feature_type_property_id, value)
         VALUES ($1, $2, ST_GeomFromGeoJSON($3))`,
        [submissionFeatureId, blueprintFeatureTypePropertyId, value as string]
      );
    } else if (tableName === 'submission_feature_property_timestamp') {
      const ts = value as { date_value: string | null; time_value: string | null };
      await connection.query(
        `INSERT INTO submission_feature_property_timestamp
           (submission_feature_id, blueprint_feature_type_property_id, date_value, time_value)
         VALUES ($1, $2, $3, $4)`,
        [submissionFeatureId, blueprintFeatureTypePropertyId, ts.date_value, ts.time_value]
      );
    } else {
      // string, number, boolean — all use a `value` column
      await connection.query(
        `INSERT INTO ${tableName} (submission_feature_id, blueprint_feature_type_property_id, value)
         VALUES ($1, $2, $3)`,
        [submissionFeatureId, blueprintFeatureTypePropertyId, value]
      );
    }
  }

  /**
   * Assign a feature property to a feature type in the active default Blueprint (idempotent), so
   * directly-created code/taxon properties have the assignment their typed rows are stored under.
   */
  async function assignPropertyToDefaultBlueprint(featureTypeName: string, featurePropertyId: number): Promise<number> {
    const systemUserId = connection.systemUserId();
    const bftResult = await connection.sql(SQL`
      WITH inserted AS (
        INSERT INTO blueprint_feature_type (blueprint_id, feature_type_id, create_user)
        VALUES (
          (SELECT blueprint_id FROM blueprint WHERE is_default = true AND record_end_date IS NULL LIMIT 1),
          (SELECT feature_type_id FROM feature_type WHERE name = ${featureTypeName} LIMIT 1),
          ${systemUserId}
        )
        ON CONFLICT (blueprint_id, feature_type_id) WHERE record_end_date IS NULL
        DO NOTHING
        RETURNING blueprint_feature_type_id
      )
      SELECT blueprint_feature_type_id FROM inserted
      UNION ALL
      SELECT bft.blueprint_feature_type_id
      FROM blueprint_feature_type bft
      JOIN blueprint b USING (blueprint_id)
      JOIN feature_type ft USING (feature_type_id)
      WHERE b.is_default = true AND b.record_end_date IS NULL AND bft.record_end_date IS NULL AND ft.name = ${featureTypeName}
      LIMIT 1;
    `);
    const blueprintFeatureTypeId = bftResult.rows[0].blueprint_feature_type_id;

    const assignment = await connection.sql(SQL`
      WITH inserted AS (
        INSERT INTO blueprint_feature_type_property (blueprint_feature_type_id, feature_property_id, create_user)
        VALUES (${blueprintFeatureTypeId}, ${featurePropertyId}, ${systemUserId})
        ON CONFLICT (blueprint_feature_type_id, feature_property_id) WHERE record_end_date IS NULL
        DO NOTHING
        RETURNING blueprint_feature_type_property_id
      )
      SELECT blueprint_feature_type_property_id FROM inserted
      UNION ALL
      SELECT blueprint_feature_type_property_id
      FROM blueprint_feature_type_property
      WHERE blueprint_feature_type_id = ${blueprintFeatureTypeId}
        AND feature_property_id = ${featurePropertyId}
        AND record_end_date IS NULL
      LIMIT 1;
    `);
    return assignment.rows[0].blueprint_feature_type_property_id;
  }

  /**
   * Helper: insert a code-type feature property and return the IDs needed for typed row insertion.
   *
   * Inserts: feature_property_type 'code' (if absent), feature_property, its default-Blueprint assignment,
   * contributor_codeset, and contributor_codeset_code. Mirrors the SIMS tarball submission flow.
   *
   * @param featureTypeName - The feature type to attach the property to (e.g. 'capture').
   * @param propertyName - The feature property name (e.g. 'sex_code') — the Parquet column header.
   * @param contributorCodesetKey - Codeset key (e.g. 'sex') — maps to `contributor_codeset.key`.
   * @param contributorCodesetCodeKey - Code key within the codeset (e.g. 'male') — maps to `contributor_codeset_code.key`.
   * @param codeLabel - The human-readable label (e.g. 'male') — what the Parquet pipeline outputs.
   * @returns { blueprintFeatureTypePropertyId, contributorCodesetCodeId }
   */
  async function insertCodeFeatureProperty(
    featureTypeName: string,
    propertyName: string,
    contributorCodesetKey: string,
    contributorCodesetCodeKey: string,
    codeLabel: string
  ): Promise<{ blueprintFeatureTypePropertyId: number; contributorCodesetCodeId: number }> {
    const systemUserId = connection.systemUserId();

    await connection.sql(SQL`
      INSERT INTO feature_property_type (name, record_effective_date, create_user)
      SELECT 'code', now(), ${systemUserId}
      WHERE NOT EXISTS (SELECT 1 FROM feature_property_type WHERE name = 'code');
    `);

    const codeTypeResult = await connection.sql(SQL`
      SELECT feature_property_type_id FROM feature_property_type WHERE name = 'code';
    `);
    const codeTypeId = codeTypeResult.rows[0].feature_property_type_id;

    const fpResult = await connection.sql(SQL`
      INSERT INTO feature_property (feature_property_type_id, name, display_name, record_effective_date, create_user)
      VALUES (${codeTypeId}, ${propertyName}, ${propertyName}, now(), ${systemUserId})
      RETURNING feature_property_id;
    `);
    const featurePropertyId = fpResult.rows[0].feature_property_id;

    const codesetResult = await connection.sql(SQL`
      INSERT INTO contributor_codeset (contributor_id, key, label, create_user)
      VALUES (
        (SELECT contributor_id FROM contributor WHERE client_id = 'SIMS' AND record_end_date IS NULL LIMIT 1),
        ${contributorCodesetKey},
        ${contributorCodesetKey},
        ${systemUserId}
      )
      RETURNING contributor_codeset_id;
    `);
    const codesetId = codesetResult.rows[0].contributor_codeset_id;

    const codeResult = await connection.sql(SQL`
      INSERT INTO contributor_codeset_code (contributor_codeset_id, key, label, create_user)
      VALUES (${codesetId}, ${contributorCodesetCodeKey}, ${codeLabel}, ${systemUserId})
      RETURNING contributor_codeset_code_id;
    `);
    const contributorCodesetCodeId = codeResult.rows[0].contributor_codeset_code_id;

    const blueprintFeatureTypePropertyId = await assignPropertyToDefaultBlueprint(featureTypeName, featurePropertyId);

    return { blueprintFeatureTypePropertyId, contributorCodesetCodeId };
  }

  /**
   * Helper: insert a taxon-type feature property and return the IDs needed for typed row insertion.
   */
  async function insertTaxonFeatureProperty(
    featureTypeName: string,
    propertyName: string,
    scientificName: string
  ): Promise<{ blueprintFeatureTypePropertyId: number; taxonId: number }> {
    const systemUserId = connection.systemUserId();

    const taxonTypeResult = await connection.sql(SQL`
      SELECT feature_property_type_id FROM feature_property_type WHERE name = 'taxon';
    `);
    const taxonTypeId = taxonTypeResult.rows[0].feature_property_type_id;

    const fpResult = await connection.sql(SQL`
      INSERT INTO feature_property (feature_property_type_id, name, display_name, record_effective_date, create_user)
      VALUES (${taxonTypeId}, ${propertyName}, ${propertyName}, now(), ${systemUserId})
      RETURNING feature_property_id;
    `);
    const featurePropertyId = fpResult.rows[0].feature_property_id;

    const tsn = randomInt(100000, 1000000);
    const uniqueName = `${scientificName} [test-${tsn}]`;
    const taxonResult = await connection.sql(SQL`
      INSERT INTO taxon (itis_tsn, itis_scientific_name, itis_data, itis_update_date, record_effective_date, create_user)
      VALUES (${tsn}, ${uniqueName}, '{}'::jsonb, now(), now(), ${systemUserId})
      RETURNING taxon_id;
    `);
    const taxonId = taxonResult.rows[0].taxon_id;

    const blueprintFeatureTypePropertyId = await assignPropertyToDefaultBlueprint(featureTypeName, featurePropertyId);

    return { blueprintFeatureTypePropertyId, taxonId };
  }

  /**
   * Helper: stream base feature rows from a download version's stored feature set
   * (the features of one submission), then hydrate with typed property values.
   *
   * Every file is written from the version's stored set. For these tests we store a
   * simple "all features for this submission" set on a fresh version, as the build
   * stores the policy's set, so each test's fixture set is the unit under hydration;
   * the typed-table joins are what we actually verify.
   */
  async function streamAndHydrateBySubmission(
    submissionId: number,
    featureTypeName: string,
    properties: CsvPropertyDefinition[],
    cursorScopeId: string
  ): Promise<ParquetFeatureData[]> {
    const featureIdsSql = 'SELECT submission_feature_id FROM submission_feature WHERE submission_id = ?';
    const downloadVersionId = await createDownloadVersionFor(await createPolicyDownload());
    await downloadVersionRepo.updateDownloadVersionFeatureIds(downloadVersionId, featureIdsSql, [submissionId]);

    return hydrateFromStream(
      downloadRepo.streamFeatureBaseByFeatureIds(
        cursorScopeId,
        featureTypeName,
        await featureIdsOfType(downloadVersionId, featureTypeName),
        100
      ),
      properties
    );
  }

  /**
   * Helper: the part of a download version's stored feature set that holds one feature type, with
   * its feature count, as the job reads it before writing that type's file. Fails the test when the
   * version has no feature of the type, since such a type gets no file.
   */
  async function fileFeatureSetOfType(
    downloadVersionId: string,
    featureTypeName: string
  ): Promise<{ featureIds: Buffer; featureCount: number }> {
    const fileFeatureSets = await pipelineService.listDownloadVersionFileFeatureSets(downloadVersionId);
    const fileFeatureSet = fileFeatureSets.find((set) => set.featureTypeName === featureTypeName);

    if (!fileFeatureSet) {
      expect.fail(`precondition: the stored set holds a ${featureTypeName} feature`);
    }

    return { featureIds: fileFeatureSet.featureIds, featureCount: fileFeatureSet.featureCount };
  }

  /**
   * Helper: the ids alone of `fileFeatureSetOfType`.
   */
  async function featureIdsOfType(downloadVersionId: string, featureTypeName: string): Promise<Buffer> {
    return (await fileFeatureSetOfType(downloadVersionId, featureTypeName)).featureIds;
  }

  /**
   * Helper: consume a base-feature-row stream and hydrate each batch with typed property values.
   * Collects the result into a flat array — fine for test-sized data sets.
   */
  async function hydrateFromStream(
    stream: AsyncGenerator<BaseFeatureRow[]>,
    properties: CsvPropertyDefinition[]
  ): Promise<ParquetFeatureData[]> {
    const JSONB_FALLBACK_TYPES = new Set(['array', 'object', 'artifact_key']);
    const typedPropertyTypes = [
      ...new Set(properties.map((p) => p.feature_property_type_name).filter((t) => !JSONB_FALLBACK_TYPES.has(t)))
    ];
    const allRows: ParquetFeatureData[] = [];

    for await (const baseBatch of stream) {
      const ids = baseBatch.map((r) => r.submission_feature_id);
      const typedRows =
        typedPropertyTypes.length > 0 ? await downloadRepo.fetchTypedPropertyRows(ids, typedPropertyTypes) : [];
      allRows.push(...assembleFeatureData(baseBatch, typedRows, properties));
    }

    return allRows;
  }

  /** End-date one Blueprint assignment. */
  async function retireAssignment(blueprintFeatureTypePropertyId: number): Promise<void> {
    await connection.sql(SQL`
      UPDATE blueprint_feature_type_property
      SET record_end_date = now()
      WHERE blueprint_feature_type_property_id = ${blueprintFeatureTypePropertyId};
    `);
  }

  // ── Tests ────────────────────────────────────────────────────────────

  describe('cursor + hydration', () => {
    it('hydrates string and number properties from typed tables', async () => {
      const submissionId = await createTestSubmission(connection);

      // capture.comment (string)
      const captureFeatureId = await createTestFeature(connection, submissionId, 'capture', {
        comment: 'test capture'
      });

      await insertTypedPropertyRow(
        'submission_feature_property_string',
        captureFeatureId,
        'comment',
        'Test comment value'
      );
      await insertTypedPropertyRow('submission_feature_property_timestamp', captureFeatureId, 'timestamp', {
        date_value: '2024-06-15',
        time_value: '10:30:00'
      });

      const captureProperties: CsvPropertyDefinition[] = [
        { feature_property_name: 'comment', feature_property_type_name: 'string' },
        { feature_property_name: 'timestamp', feature_property_type_name: 'datetime' }
      ];

      const captureRows = await streamAndHydrateBySubmission(
        submissionId,
        'capture',
        captureProperties,
        'pq-cursor-string'
      );
      expect(captureRows).to.have.length(1);
      expect(captureRows[0].data.comment).to.equal('Test comment value');
      expect(captureRows[0].data.timestamp_date).to.equal('2024-06-15');
      expect(captureRows[0].data.timestamp_time).to.equal('10:30:00');

      // measurement.measurement_value (number)
      const submissionMeasurement = await createTestSubmission(connection);
      const measurementFeatureId = await createTestFeature(connection, submissionMeasurement, 'measurement', {
        measurement_value: 42.5
      });
      await insertTypedPropertyRow(
        'submission_feature_property_number',
        measurementFeatureId,
        'measurement_value',
        42.5
      );

      const measurementProperties: CsvPropertyDefinition[] = [
        { feature_property_name: 'measurement_value', feature_property_type_name: 'number' }
      ];

      const measurementRows = await streamAndHydrateBySubmission(
        submissionMeasurement,
        'measurement',
        measurementProperties,
        'pq-cursor-num'
      );
      expect(measurementRows).to.have.length(1);
      expect(Number(measurementRows[0].data.measurement_value)).to.equal(42.5);
    });

    it('hydrates a date-only timestamp into <prop>_date with <prop>_time null', async () => {
      const submissionId = await createTestSubmission(connection);
      const captureFeatureId = await createTestFeature(connection, submissionId, 'capture', { comment: 'date-only' });
      await insertTypedPropertyRow('submission_feature_property_timestamp', captureFeatureId, 'timestamp', {
        date_value: '2024-06-15',
        time_value: null
      });

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'timestamp', feature_property_type_name: 'datetime' }
      ];
      const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-cursor-date-only');

      expect(rows).to.have.length(1);
      expect(rows[0].data.timestamp_date).to.equal('2024-06-15');
      // timestamp_time may be null (set by hydrator) or undefined (key never written) — accept both
      expect(rows[0].data.timestamp_time ?? null).to.be.null;
      expect(captureFeatureId).to.be.a('number');
    });

    it('hydrates a time-only timestamp into <prop>_time with <prop>_date null', async () => {
      const submissionId = await createTestSubmission(connection);
      const captureFeatureId = await createTestFeature(connection, submissionId, 'capture', { comment: 'time-only' });
      await insertTypedPropertyRow('submission_feature_property_timestamp', captureFeatureId, 'timestamp', {
        date_value: null,
        time_value: '10:30:00'
      });

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'timestamp', feature_property_type_name: 'datetime' }
      ];
      const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-cursor-time-only');

      expect(rows).to.have.length(1);
      expect(rows[0].data.timestamp_date ?? null).to.be.null;
      expect(rows[0].data.timestamp_time).to.equal('10:30:00');
      expect(captureFeatureId).to.be.a('number');
    });

    it('resolves code property to contributor_codeset_code.label', async () => {
      const submissionId = await createTestSubmission(connection);
      const captureFeatureId = await createTestFeature(connection, submissionId, 'capture', {
        sex_code: 'code::sex::male'
      });

      const { blueprintFeatureTypePropertyId, contributorCodesetCodeId } = await insertCodeFeatureProperty(
        'capture',
        'sex_code',
        'sex',
        'male',
        'male'
      );

      await insertTypedPropertyRow(
        'submission_feature_property_code',
        captureFeatureId,
        blueprintFeatureTypePropertyId,
        contributorCodesetCodeId
      );

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'sex_code', feature_property_type_name: 'code' }
      ];

      const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-code');
      expect(rows).to.have.length(1);
      expect(rows[0].data.sex_code).to.equal('male');
    });

    it('resolves taxon property to taxon.itis_scientific_name', async () => {
      const submissionId = await createTestSubmission(connection);
      const captureFeatureId = await createTestFeature(connection, submissionId, 'capture', {
        species: 'Ursus arctos'
      });

      const { blueprintFeatureTypePropertyId, taxonId } = await insertTaxonFeatureProperty(
        'capture',
        'species',
        'Ursus arctos'
      );

      await insertTypedPropertyRow(
        'submission_feature_property_taxon',
        captureFeatureId,
        blueprintFeatureTypePropertyId,
        taxonId
      );

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'species', feature_property_type_name: 'taxon' }
      ];

      const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-taxon');
      expect(rows).to.have.length(1);
      expect(rows[0].data.species).to.be.a('string');
      expect(rows[0].data.species).to.include('Ursus arctos');
    });

    describe('feature properties', () => {
      it('hydrates a single feature reference into a length-1 URN array', async () => {
        const submissionId = await createTestSubmission(connection);
        const sourceFeatureId = await createTestFeature(connection, submissionId, 'capture', { comment: 'src' });
        const referencedFeatureId = await createTestFeature(connection, submissionId, 'observation_subcount', {
          name: 'ref-1'
        });

        const { blueprintFeatureTypePropertyId, propertyName } = await createBlueprintFeatureTypeProperty(
          connection,
          'capture',
          'observation_subcount',
          true
        );

        await insertSubmissionFeaturePropertyFeature(
          connection,
          sourceFeatureId,
          blueprintFeatureTypePropertyId,
          referencedFeatureId
        );

        const refRow = await connection.sql(SQL`
          SELECT urn FROM submission_feature WHERE submission_feature_id = ${referencedFeatureId};
        `);
        const urnR1 = refRow.rows[0].urn;

        const properties: CsvPropertyDefinition[] = [
          { feature_property_name: propertyName, feature_property_type_name: 'feature' }
        ];

        const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-feature-single');
        const sourceRow = rows.find((r) => r.submission_feature_id === sourceFeatureId);
        expect(sourceRow).to.exist;
        expect(sourceRow!.data[propertyName]).to.deep.equal([urnR1]);
      });

      it('orders multiple feature references ASC by referenced_submission_feature_id', async () => {
        const submissionId = await createTestSubmission(connection);
        const sourceFeatureId = await createTestFeature(connection, submissionId, 'capture', { comment: 'src' });
        const referencedFeatureId1 = await createTestFeature(connection, submissionId, 'observation_subcount', {
          name: 'ref-1'
        });
        const referencedFeatureId2 = await createTestFeature(connection, submissionId, 'observation_subcount', {
          name: 'ref-2'
        });
        // Sanity: ids are inserted in ascending order
        expect(referencedFeatureId1).to.be.lessThan(referencedFeatureId2);

        const { blueprintFeatureTypePropertyId, propertyName } = await createBlueprintFeatureTypeProperty(
          connection,
          'capture',
          'observation_subcount',
          true
        );

        // Insert link rows in REVERSE order to prove the SQL's ORDER BY does the work
        await insertSubmissionFeaturePropertyFeature(
          connection,
          sourceFeatureId,
          blueprintFeatureTypePropertyId,
          referencedFeatureId2
        );
        await insertSubmissionFeaturePropertyFeature(
          connection,
          sourceFeatureId,
          blueprintFeatureTypePropertyId,
          referencedFeatureId1
        );

        const refRows = await connection.sql(SQL`
          SELECT submission_feature_id, urn FROM submission_feature
          WHERE submission_feature_id = ANY(${[referencedFeatureId1, referencedFeatureId2]})
          ORDER BY submission_feature_id ASC;
        `);
        const urnR1 = refRows.rows[0].urn;
        const urnR2 = refRows.rows[1].urn;

        const properties: CsvPropertyDefinition[] = [
          { feature_property_name: propertyName, feature_property_type_name: 'feature' }
        ];

        const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-feature-multi');
        const sourceRow = rows.find((r) => r.submission_feature_id === sourceFeatureId);
        expect(sourceRow).to.exist;
        expect(sourceRow!.data[propertyName]).to.deep.equal([urnR1, urnR2]);
      });

      it('returns null when a feature property is requested but no link rows exist', async () => {
        const submissionId = await createTestSubmission(connection);
        const sourceFeatureId = await createTestFeature(connection, submissionId, 'capture', { comment: 'src' });

        const { propertyName } = await createBlueprintFeatureTypeProperty(
          connection,
          'capture',
          'observation_subcount',
          true
        );

        const properties: CsvPropertyDefinition[] = [
          { feature_property_name: propertyName, feature_property_type_name: 'feature' }
        ];

        const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-feature-none');
        const sourceRow = rows.find((r) => r.submission_feature_id === sourceFeatureId);
        expect(sourceRow).to.exist;
        expect(sourceRow!.data[propertyName]).to.be.null;
      });

      it('excludes soft-deleted referenced features from the URN array', async () => {
        const submissionId = await createTestSubmission(connection);
        const sourceFeatureId = await createTestFeature(connection, submissionId, 'capture', { comment: 'src' });
        const referencedFeatureLiveId = await createTestFeature(connection, submissionId, 'observation_subcount', {
          name: 'live'
        });
        const referencedFeatureDeletedId = await createTestFeature(connection, submissionId, 'observation_subcount', {
          name: 'soft-deleted'
        });

        const { blueprintFeatureTypePropertyId, propertyName } = await createBlueprintFeatureTypeProperty(
          connection,
          'capture',
          'observation_subcount',
          true
        );

        await insertSubmissionFeaturePropertyFeature(
          connection,
          sourceFeatureId,
          blueprintFeatureTypePropertyId,
          referencedFeatureLiveId
        );
        await insertSubmissionFeaturePropertyFeature(
          connection,
          sourceFeatureId,
          blueprintFeatureTypePropertyId,
          referencedFeatureDeletedId
        );

        // Soft-delete one referenced feature
        await connection.sql(SQL`
          UPDATE submission_feature
          SET record_end_date = now()
          WHERE submission_feature_id = ${referencedFeatureDeletedId};
        `);

        const liveRow = await connection.sql(SQL`
          SELECT urn FROM submission_feature WHERE submission_feature_id = ${referencedFeatureLiveId};
        `);
        const urnLive = liveRow.rows[0].urn;

        const properties: CsvPropertyDefinition[] = [
          { feature_property_name: propertyName, feature_property_type_name: 'feature' }
        ];

        const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-feature-soft-deleted');
        const sourceRow = rows.find((r) => r.submission_feature_id === sourceFeatureId);
        expect(sourceRow).to.exist;
        expect(sourceRow!.data[propertyName]).to.deep.equal([urnLive]);
      });
    });

    it('returns geometry as GeoJSON object', async () => {
      const submissionId = await createTestSubmission(connection);
      const sampleSiteFeatureId = await createTestFeature(connection, submissionId, 'sample_site', {
        name: 'Geo Site'
      });

      const geoJson = JSON.stringify({
        type: 'Point',
        coordinates: [-123.3656, 48.4284]
      });

      await insertTypedPropertyRow('submission_feature_property_geometry', sampleSiteFeatureId, 'geometry', geoJson);

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'geometry', feature_property_type_name: 'spatial' }
      ];

      const rows = await streamAndHydrateBySubmission(submissionId, 'sample_site', properties, 'pq-geo');
      expect(rows).to.have.length(1);

      const geom = rows[0].data.geometry;
      expect(geom).to.not.be.null;
      expect(geom.type).to.equal('Point');
      expect(geom.coordinates).to.be.an('array');
      expect(geom.coordinates).to.have.length(2);
    });

    it('populates parent_uuid for child features', async () => {
      const submissionId = await createTestSubmission(connection);
      const parentFeatureId = await createTestFeature(connection, submissionId, 'survey', { name: 'Parent DS' });
      // Returned id intentionally discarded — the test asserts on the parent_uuid
      // field of the hydrated capture row, not on its own id.
      await createTestFeature(connection, submissionId, 'capture', { comment: 'child' }, parentFeatureId);

      const parentRow = await connection.sql(SQL`
        SELECT uuid FROM submission_feature WHERE submission_feature_id = ${parentFeatureId};
      `);
      const parentUuid = parentRow.rows[0].uuid;

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'comment', feature_property_type_name: 'string' }
      ];

      const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-parent-uuid');
      expect(rows).to.have.length(1);
      expect(rows[0].parent_uuid).to.equal(parentUuid);
    });

    it('returns null for properties missing from typed tables', async () => {
      const submissionId = await createTestSubmission(connection);
      const captureFeatureId = await createTestFeature(connection, submissionId, 'capture', { comment: 'partial' });

      // Only insert a string typed row for 'comment' — no boolean row.
      // Mixing types in the requested-properties list exercises the
      // "missing typed row → null" branch without leaning on datetime
      // (whose hydration query is broken upstream — see follow-up JIRA).
      await insertTypedPropertyRow('submission_feature_property_string', captureFeatureId, 'comment', 'Partial data');

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'comment', feature_property_type_name: 'string' },
        // Use a boolean property name with no matching row — picks the boolean
        // typed-table query, which has no rows to return.
        { feature_property_name: 'imaginary_bool', feature_property_type_name: 'boolean' }
      ];

      const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-missing');
      expect(rows).to.have.length(1);
      expect(rows[0].data.comment).to.equal('Partial data');
      expect(rows[0].data.imaginary_bool).to.be.null;
    });

    it('emits null for unsupported array properties (does not read submission_feature.data)', async () => {
      // The hydrator reads only the typed submission_feature_property_* tables; it must NOT fall
      // back to submission_feature.data (pre-indexing JSONB that can diverge from indexed values).
      // 'array' (and 'object') are unsupported property types, so they are emitted as null even
      // when the raw JSONB holds a value.
      const submissionId = await createTestSubmission(connection);
      const surveyFeatureId = await createTestFeature(connection, submissionId, 'survey', {
        name: 'Array Test',
        properties: { focal_species: ['bear', 'elk'] }
      });

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'focal_species', feature_property_type_name: 'array' }
      ];

      const rows = await streamAndHydrateBySubmission(submissionId, 'survey', properties, 'pq-array');
      expect(rows).to.have.length(1);
      expect(rows[0].data.focal_species).to.be.null;
      // Suppress unused-variable warning — the feature id keeps the helper output traceable in failures.
      expect(surveyFeatureId).to.be.a('number');
    });

    it('hydrates multiple features in same batch without cross-contamination', async () => {
      const submissionId = await createTestSubmission(connection);

      // Two capture features with different string values for the same property
      const feature1 = await createTestFeature(connection, submissionId, 'capture', { comment: 'first' });
      const feature2 = await createTestFeature(connection, submissionId, 'capture', { comment: 'second' });

      await insertTypedPropertyRow('submission_feature_property_string', feature1, 'comment', 'Alpha');
      await insertTypedPropertyRow('submission_feature_property_string', feature2, 'comment', 'Beta');

      const properties: CsvPropertyDefinition[] = [
        { feature_property_name: 'comment', feature_property_type_name: 'string' }
      ];

      const rows = await streamAndHydrateBySubmission(submissionId, 'capture', properties, 'pq-multi');
      expect(rows).to.have.length(2);

      // Verify properties are assigned to the correct feature (not swapped)
      rows.sort((a, b) => a.submission_feature_id - b.submission_feature_id);
      expect(rows[0].data.comment).to.equal('Alpha');
      expect(rows[1].data.comment).to.equal('Beta');
    });
  });

  describe('status transitions', () => {
    it('transitions download status from pending to processing to ready, and rejects an illegal third transition', async () => {
      const downloadId = await createPolicyDownload();
      // Status lives on the version, so the download needs one to be findable, and
      // the transition keys off the version id.
      const downloadVersionId = await createDownloadVersionFor(downloadId);

      // Verify initial state
      const initial = await downloadService.findDownloadById(downloadId);
      expect(initial!.download_status).to.equal(DownloadStatusEnum.PENDING);
      expect(initial!.started_at).to.be.null;
      expect(initial!.completed_at).to.be.null;

      // pending → processing: started_at populated, completed_at still null
      await pipelineService.transitionDownloadVersionStatus(downloadVersionId, DownloadStatusEnum.PROCESSING, [
        DownloadStatusEnum.PENDING
      ]);
      const processing = await downloadService.findDownloadById(downloadId);
      expect(processing!.download_status).to.equal(DownloadStatusEnum.PROCESSING);
      expect(processing!.started_at).to.not.be.null;
      expect(processing!.completed_at).to.be.null;

      const firstStartedAt = processing!.started_at;

      // processing → ready: completed_at populated, started_at unchanged
      await pipelineService.transitionDownloadVersionStatus(downloadVersionId, DownloadStatusEnum.READY, [
        DownloadStatusEnum.PROCESSING
      ]);
      const ready = await downloadService.findDownloadById(downloadId);
      expect(ready!.download_status).to.equal(DownloadStatusEnum.READY);
      expect(ready!.started_at).to.equal(firstStartedAt);
      expect(ready!.completed_at).to.not.be.null;

      // Illegal transition: retrying processing → ready on a READY version throws ApiConflictError
      try {
        await pipelineService.transitionDownloadVersionStatus(downloadVersionId, DownloadStatusEnum.READY, [
          DownloadStatusEnum.PROCESSING
        ]);
        expect.fail('Expected ApiConflictError for illegal transition from READY');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
      }
    });
  });

  describe('writeFeatureTypeParquet — artifact + download_version_artifact rows', () => {
    // ParquetWriter is stubbed — no properties are resolved against typed tables, so
    // an empty property list is safe and minimizes test surface area.
    const emptyProperties: CsvPropertyDefinition[] = [];

    /**
     * Build an `ActivePolicyStatementWithExpression` row shape for the broad path —
     * `expression_id: null` makes `storeDownloadVersionFeatureSet` use
     * `buildBroadFeatureTypeSubquery`, which selects every feature of the type.
     * The stub policy_statement_id never lands in the database, so its value is
     * arbitrary as long as the type-checker accepts it.
     */
    const broadStatement = (urn_feature_type: string): ActivePolicyStatementWithExpression => ({
      policy_statement_id: '00000000-0000-0000-0000-000000000001',
      effect: PolicyEffect.ALLOW,
      urn_submission_id: '*',
      urn_feature_type,
      urn_feature_id: '*',
      expression_id: null
    });

    it('inserts one artifact + one download_version_artifact row for a single feature type', async () => {
      stubParquetAndUpload();

      const submissionId = await createTestSubmission(connection);
      await createTestFeature(connection, submissionId, 'survey', { name: 'Happy path survey' });
      const downloadId = await createPolicyDownload();
      const downloadVersionId = await createDownloadVersionFor(downloadId);
      const source = await downloadRepo.getDownloadSource(downloadId);

      // Store the version's feature set first, as the job does: the file is written from it.
      await pipelineService.storeDownloadVersionFeatureSet({
        downloadVersionId,
        source,
        statements: [broadStatement('survey')]
      });
      await pipelineService.writeFeatureTypeParquet({
        downloadId,
        downloadVersionId,
        properties: emptyProperties,
        featureTypeName: 'survey',
        ...(await fileFeatureSetOfType(downloadVersionId, 'survey'))
      });

      const artifactRows = await connection.sql(SQL`
        SELECT artifact.artifact_id, artifact.bucket, artifact.object_key, artifact.byte_size,
               artifact.checksum_sha256, artifact.artifact_status, artifact.format, artifact.uploaded_at
        FROM artifact
        INNER JOIN download_version_artifact ON download_version_artifact.artifact_id = artifact.artifact_id
        WHERE download_version_artifact.download_version_id = ${downloadVersionId}
          AND download_version_artifact.record_end_date IS NULL;
      `);
      expect(artifactRows.rowCount).to.equal(1);

      const artifact = artifactRows.rows[0];
      expect(artifact.format).to.equal('parquet');
      expect(artifact.artifact_status).to.equal('uploaded');
      expect(artifact.object_key).to.equal(`downloads/${downloadId}/versions/${downloadVersionId}/survey/data.parquet`);
      expect(artifact.bucket).to.be.a('string').and.have.length.greaterThan(0);
      expect(artifact.checksum_sha256).to.match(/^[0-9a-f]{64}$/);
      expect(Number(artifact.byte_size)).to.be.at.least(0);
      expect(artifact.uploaded_at).to.not.be.null;

      // Explicit FK linkage: download_version_artifact.artifact_id matches artifact.artifact_id,
      // carries the feature type name, and is keyed to the materialized version.
      const linkRows = await connection.sql(SQL`
        SELECT artifact_id, download_version_id, feature_type_name
        FROM download_version_artifact
        WHERE download_version_id = ${downloadVersionId}
          AND record_end_date IS NULL;
      `);
      expect(linkRows.rowCount).to.equal(1);
      expect(linkRows.rows[0].artifact_id).to.equal(artifact.artifact_id);
      expect(linkRows.rows[0].download_version_id).to.equal(downloadVersionId);
      expect(linkRows.rows[0].feature_type_name).to.equal('survey');

      // download status untouched — writeFeatureTypeParquet does not transition status
      const download = await downloadService.findDownloadById(downloadId);
      expect(download!.download_status).to.equal(DownloadStatusEnum.PENDING);
    });

    it('is idempotent on retry — second call does not create a duplicate artifact or download_version_artifact row', async () => {
      stubParquetAndUpload();

      const submissionId = await createTestSubmission(connection);
      await createTestFeature(connection, submissionId, 'survey', { name: 'Retry survey' });
      const downloadId = await createPolicyDownload();
      const downloadVersionId = await createDownloadVersionFor(downloadId);
      const source = await downloadRepo.getDownloadSource(downloadId);

      // Store the version's feature set first, as the job does: both calls write from it.
      await pipelineService.storeDownloadVersionFeatureSet({
        downloadVersionId,
        source,
        statements: [broadStatement('survey')]
      });

      // Call 1
      await pipelineService.writeFeatureTypeParquet({
        downloadId,
        downloadVersionId,
        properties: emptyProperties,
        featureTypeName: 'survey',
        ...(await fileFeatureSetOfType(downloadVersionId, 'survey'))
      });

      const afterFirst = await connection.sql(SQL`
        SELECT artifact.artifact_id, artifact.checksum_sha256, artifact.byte_size
        FROM artifact
        INNER JOIN download_version_artifact ON download_version_artifact.artifact_id = artifact.artifact_id
        WHERE download_version_artifact.download_version_id = ${downloadVersionId}
          AND download_version_artifact.record_end_date IS NULL;
      `);
      expect(afterFirst.rowCount).to.equal(1);
      const firstArtifactId = afterFirst.rows[0].artifact_id;
      const firstChecksum = afterFirst.rows[0].checksum_sha256;
      const firstByteSize = afterFirst.rows[0].byte_size;

      // Call 2 — same download, same feature type
      await pipelineService.writeFeatureTypeParquet({
        downloadId,
        downloadVersionId,
        properties: emptyProperties,
        featureTypeName: 'survey',
        ...(await fileFeatureSetOfType(downloadVersionId, 'survey'))
      });

      const afterSecond = await connection.sql(SQL`
        SELECT artifact.artifact_id, artifact.checksum_sha256, artifact.byte_size
        FROM artifact
        INNER JOIN download_version_artifact ON download_version_artifact.artifact_id = artifact.artifact_id
        WHERE download_version_artifact.download_version_id = ${downloadVersionId}
          AND download_version_artifact.record_end_date IS NULL;
      `);
      // Idempotency: same row count, same artifact_id, unchanged checksum + byte_size
      expect(afterSecond.rowCount).to.equal(1);
      expect(afterSecond.rows[0].artifact_id).to.equal(firstArtifactId);
      expect(afterSecond.rows[0].checksum_sha256).to.equal(firstChecksum);
      expect(String(afterSecond.rows[0].byte_size)).to.equal(String(firstByteSize));
    });

    it('inserts one artifact + one download_version_artifact row per feature type when the download has multiple types', async () => {
      stubParquetAndUpload();

      const submissionId = await createTestSubmission(connection);
      await createTestFeature(connection, submissionId, 'survey', { name: 'Multi DS' });
      await createTestFeature(connection, submissionId, 'capture', { comment: 'Multi cap' });
      const downloadId = await createPolicyDownload();
      const downloadVersionId = await createDownloadVersionFor(downloadId);
      const source = await downloadRepo.getDownloadSource(downloadId);

      // Store the version's feature set first, as the job does: both files are written from it.
      await pipelineService.storeDownloadVersionFeatureSet({
        downloadVersionId,
        source,
        statements: [broadStatement('survey'), broadStatement('capture')]
      });
      await pipelineService.writeFeatureTypeParquet({
        downloadId,
        downloadVersionId,
        properties: emptyProperties,
        featureTypeName: 'survey',
        ...(await fileFeatureSetOfType(downloadVersionId, 'survey'))
      });
      await pipelineService.writeFeatureTypeParquet({
        downloadId,
        downloadVersionId,
        properties: emptyProperties,
        featureTypeName: 'capture',
        ...(await fileFeatureSetOfType(downloadVersionId, 'capture'))
      });

      const artifactRows = await connection.sql(SQL`
        SELECT artifact.artifact_id, artifact.object_key, download_version_artifact.download_version_id
        FROM artifact
        INNER JOIN download_version_artifact ON download_version_artifact.artifact_id = artifact.artifact_id
        WHERE download_version_artifact.download_version_id = ${downloadVersionId}
          AND download_version_artifact.record_end_date IS NULL
        ORDER BY artifact.object_key;
      `);
      expect(artifactRows.rowCount).to.equal(2);
      const objectKeys = artifactRows.rows.map((r: any) => r.object_key);
      expect(objectKeys).to.deep.equal([
        `downloads/${downloadId}/versions/${downloadVersionId}/capture/data.parquet`,
        `downloads/${downloadId}/versions/${downloadVersionId}/survey/data.parquet`
      ]);
      // Both rows link to the same materialized version
      for (const row of artifactRows.rows) {
        expect(row.download_version_id).to.equal(downloadVersionId);
      }
      // The two artifact_ids are distinct
      expect(artifactRows.rows[0].artifact_id).to.not.equal(artifactRows.rows[1].artifact_id);
    });

    it("stores on each artifact link the number of features of its type in the version's stored set", async () => {
      stubParquetAndUpload();

      const submissionId = await createTestSubmission(connection);
      await createTestFeature(connection, submissionId, 'survey', { name: 'Count survey 1' });
      await createTestFeature(connection, submissionId, 'survey', { name: 'Count survey 2' });
      await createTestFeature(connection, submissionId, 'survey', { name: 'Count survey 3' });
      await createTestFeature(connection, submissionId, 'capture', { comment: 'Count capture 1' });
      await createTestFeature(connection, submissionId, 'capture', { comment: 'Count capture 2' });
      const downloadId = await createPolicyDownload();
      const downloadVersionId = await createDownloadVersionFor(downloadId);
      const source = await downloadRepo.getDownloadSource(downloadId);

      // No feature of this type exists, so its statement selects nothing and the type gets no file.
      const emptyFeatureType = 'observation_subcount_measurement';
      const emptyTypeFeatures = await connection.sql(SQL`
        SELECT count(*)::integer AS feature_count
        FROM submission_feature sf
        INNER JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
        WHERE ft.name = ${emptyFeatureType};
      `);
      expect(emptyTypeFeatures.rows[0].feature_count, 'precondition: no feature of the empty type').to.equal(0);

      // Build the version's files as the job does: store the set, split it once, write each file
      // with the count the split gave it.
      const statements = [broadStatement('survey'), broadStatement('capture'), broadStatement(emptyFeatureType)];
      await pipelineService.storeDownloadVersionFeatureSet({
        downloadVersionId,
        source,
        statements
      });
      const fileFeatureSets = await pipelineService.listDownloadVersionFileFeatureSets(downloadVersionId);
      for (const { featureTypeName, featureIds, featureCount } of fileFeatureSets) {
        await pipelineService.writeFeatureTypeParquet({
          downloadId,
          downloadVersionId,
          properties: emptyProperties,
          featureTypeName,
          featureIds,
          featureCount
        });
      }

      // The features of each type in the stored set, counted by membership rather than by the
      // build's own split.
      const storedSetCounts = await connection.sql(SQL`
        SELECT ft.name, count(*)::integer AS feature_count
        FROM submission_feature sf
        INNER JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
        WHERE rb_contains(
          (SELECT feature_ids FROM download_version WHERE download_version_id = ${downloadVersionId}),
          sf.submission_feature_id
        )
        GROUP BY ft.name;
      `);
      const expectedCountByType = new Map<string, number>(
        storedSetCounts.rows.map((row: { name: string; feature_count: number }) => [row.name, row.feature_count])
      );
      // The set holds at least the features created above, and nothing of the empty type.
      expect(expectedCountByType.get('survey'), 'surveys in the stored set').to.be.at.least(3);
      expect(expectedCountByType.get('capture'), 'captures in the stored set').to.be.at.least(2);
      expect(expectedCountByType.has(emptyFeatureType)).to.equal(false);

      const linkRows = await connection.sql(SQL`
        SELECT feature_type_name, feature_count
        FROM download_version_artifact
        WHERE download_version_id = ${downloadVersionId}
          AND record_end_date IS NULL
        ORDER BY feature_type_name;
      `);
      expect(linkRows.rows).to.deep.equal([
        { feature_type_name: 'capture', feature_count: expectedCountByType.get('capture') },
        { feature_type_name: 'survey', feature_count: expectedCountByType.get('survey') }
      ]);

      // No artifact is written under the empty type's key.
      const emptyTypeArtifacts = await connection.sql(SQL`
        SELECT count(*)::integer AS artifact_count
        FROM artifact
        WHERE object_key = ${buildParquetKey(downloadId, downloadVersionId, emptyFeatureType)};
      `);
      expect(emptyTypeArtifacts.rows[0].artifact_count).to.equal(0);

      // Together the files hold every feature in the set.
      const setSize = await connection.sql(SQL`
        SELECT rb_cardinality(feature_ids)::integer AS set_size
        FROM download_version
        WHERE download_version_id = ${downloadVersionId};
      `);
      const storedCountTotal = linkRows.rows.reduce(
        (total: number, row: { feature_count: number }) => total + row.feature_count,
        0
      );
      expect(storedCountTotal).to.equal(setSize.rows[0].set_size);
    });

    /**
     * Build a version of a submission download as the job does: resolve the policy's statements, store the
     * version's feature set, write one file per feature type the set holds, then mark the version ready with
     * the set's size. The caller stubs the job publish, so the helper can run more than once in a test.
     *
     * @param {number} submissionId - Submission the download is for.
     * @return {Promise<string>} The built version's id.
     */
    async function buildSubmissionDownloadVersion(submissionId: number): Promise<string> {
      const { download_id: downloadId } = await downloadService.createSubmissionDownloadRequest({
        submissionId,
        requestedBy: connection.systemUserId()
      });
      const downloadVersionId = await createDownloadVersionFor(downloadId);
      const source = await downloadRepo.getDownloadSource(downloadId);
      const { schemaLookup, statements } = await pipelineService.resolveParquetSchema(source);

      await pipelineService.transitionDownloadVersionStatus(downloadVersionId, DownloadStatusEnum.PROCESSING, [
        DownloadStatusEnum.PENDING
      ]);
      const featureCount = await pipelineService.storeDownloadVersionFeatureSet({
        downloadVersionId,
        source,
        statements
      });
      const fileFeatureSets = await pipelineService.listDownloadVersionFileFeatureSets(downloadVersionId);
      for (const { featureTypeName, featureIds, featureCount: fileFeatureCount } of fileFeatureSets) {
        await pipelineService.writeFeatureTypeParquet({
          downloadId,
          downloadVersionId,
          properties: schemaLookup.get(featureTypeName) ?? [],
          featureTypeName,
          featureIds,
          featureCount: fileFeatureCount
        });
      }
      await pipelineService.transitionDownloadVersionStatus(
        downloadVersionId,
        DownloadStatusEnum.READY,
        [DownloadStatusEnum.PROCESSING],
        { featureCount }
      );

      return downloadVersionId;
    }

    /**
     * The artifact links of a version, by feature type name.
     *
     * @param {string} downloadVersionId - The version whose links are read.
     * @return {Promise<{ feature_type_name: string; feature_count: number }[]>} One row per file, by name.
     */
    async function listArtifactLinks(
      downloadVersionId: string
    ): Promise<{ feature_type_name: string; feature_count: number }[]> {
      const linkRows = await connection.sql<{ feature_type_name: string; feature_count: number }>(SQL`
        SELECT feature_type_name, feature_count
        FROM download_version_artifact
        WHERE download_version_id = ${downloadVersionId}
          AND record_end_date IS NULL
        ORDER BY feature_type_name;
      `);
      return linkRows.rows;
    }

    it('writes a submission download a file only for each feature type present in the submission', async () => {
      stubParquetAndUpload();
      sinon
        .stub(DownloadService.dependencies, 'publishProcessDownloadJob')
        .resolves({ status: 'published', jobId: 'job-1' });

      // The submission holds surveys and a capture; its statement is expanded over every catalogue type. The
      // closure is built for the upload so the features read as current.
      const submissionId = await createTestSubmission(connection);
      const submissionUploadId = await createTestUpload(connection, submissionId);
      for (const featureTypeName of ['survey', 'survey', 'capture']) {
        await insertFeatureRow({ submissionId, submissionUploadId, featureTypeName });
      }
      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(submissionUploadId);

      const downloadVersionId = await buildSubmissionDownloadVersion(submissionId);

      expect(await listArtifactLinks(downloadVersionId)).to.deep.equal([
        { feature_type_name: 'capture', feature_count: 1 },
        { feature_type_name: 'survey', feature_count: 2 }
      ]);
    });

    it('builds a download that selects no feature to ready, with a feature count of 0 and no artifact', async () => {
      const { uploadStub } = stubParquetAndUpload();
      sinon
        .stub(DownloadService.dependencies, 'publishProcessDownloadJob')
        .resolves({ status: 'published', jobId: 'job-1' });

      // A submission with no features: every catalogue type the statement is expanded over selects nothing.
      const submissionId = await createTestSubmission(connection);

      const downloadVersionId = await buildSubmissionDownloadVersion(submissionId);

      expect(await listArtifactLinks(downloadVersionId)).to.be.empty;
      expect(uploadStub).to.not.have.been.called;
      const version = await downloadVersionRepo.getDownloadVersion(downloadVersionId);
      expect(version.status).to.equal(DownloadStatusEnum.READY);
      expect(version.feature_count).to.equal(0);
    });
  });

  describe('export security filter — requested_by drives feature visibility', () => {
    /**
     * Run the feature-selection subquery the broad (no-expression) parquet path
     * uses, and return the produced submission_feature_id set.
     *
     * The build stores `buildBroadFeatureTypeSubquery(featureTypeName, source.requested_by)`
     * as the version's feature set and streams that set into the Parquet file. Driving the
     * same builder with `source.requested_by` is the load-bearing assertion: whatever
     * this set excludes never reaches the file. Asserting the id set directly avoids
     * stubbing the Parquet writer + S3 just to peek at what was streamed.
     */
    async function selectedFeatureIds(featureTypeName: string, requestedBy: number | null): Promise<Set<number>> {
      const subquery = buildBroadFeatureTypeSubquery(featureTypeName, requestedBy);
      const { sql, bindings } = subquery.toSQL().toNative();
      const result = await connection.query<{ submission_feature_id: number }>(sql, bindings as any[]);
      return new Set(result.rows.map((r) => r.submission_feature_id));
    }

    it('anonymous export (requested_by NULL) excludes a secured feature, includes its unsecured sibling', async () => {
      // AC #4 — an anonymous download must never package secured data. Two same-type
      // features in one submission; one is secured. The anonymous identity used to
      // build the export must strip the secured id while keeping the unsecured one.
      //
      // The export security filter (isEffectivelySecured) reads the precomputed closure, so
      // the secured feature is only recognised as secured once its closure self-loop exists. Seed both
      // siblings under a SHARED upload and rebuild the closure AFTER securing — without the rebuild the
      // empty closure reads securedId as unsecured and it would leak into the anonymous export.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const unsecuredId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const securedId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedId);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const { policy_id } = await policyService.createDownloadPolicy({
        name: `pq-sec-anon-${Date.now()}-${randomUUID().slice(0, 8)}`,
        description: null,
        expressionId: null
      });
      const { download_id } = await downloadService.createDownload({
        policyId: policy_id,
        format: 'parquet',
        requestedBy: null
      });
      const source = await downloadRepo.getDownloadSource(download_id);
      expect(source.requested_by).to.be.null;

      const ids = await selectedFeatureIds('survey', source.requested_by);
      expect(ids.has(unsecuredId)).to.equal(true);
      expect(ids.has(securedId)).to.equal(false);
    });

    it("AC5 — only a data request's release holds what the requester cannot see: a ticket alone keeps the access filter", async () => {
      // Same fixture as the anonymous case above: two same-type features under a shared upload, one
      // secured, the closure rebuilt after securing, and a source whose requested_by has no grant.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const unsecuredId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const securedId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedId);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      // Two downloads over the same selection, each with its own policy (a policy has one download).
      const createSourceDownload = async () => {
        const { policy_id } = await policyService.createDownloadPolicy({
          name: `pq-sec-release-${Date.now()}-${randomUUID().slice(0, 8)}`,
          description: null,
          expressionId: null
        });
        const { download_id } = await downloadService.createDownload({
          policyId: policy_id,
          format: 'parquet',
          requestedBy: null
        });
        return download_id;
      };
      const download_id = await createSourceDownload();
      const requestDownloadId = await createSourceDownload();
      const source = await downloadRepo.getDownloadSource(download_id);
      expect(source.requested_by).to.be.null;

      // Broad path: every survey, subject only to the access filter.
      const statements: ActivePolicyStatementWithExpression[] = [
        {
          policy_statement_id: '00000000-0000-0000-0000-000000000001',
          effect: PolicyEffect.ALLOW,
          urn_submission_id: '*',
          urn_feature_type: 'survey',
          urn_feature_id: '*',
          expression_id: null
        }
      ];

      // A data request owns the second download, on its own ticket.
      const ticket = await new TicketService(connection).createTicket({
        subject: `pq-sec-release ${randomUUID().slice(0, 8)}`,
        description: null,
        priority: 'medium'
      });
      await connection.sql(SQL`
        INSERT INTO data_request (reason, team_id, requested_by, ticket_id, download_id, create_user)
        VALUES (
          'Parquet release test',
          ${ticket.team_id},
          ${connection.systemUserId()},
          ${ticket.ticket_id},
          ${requestDownloadId},
          ${connection.systemUserId()}
        );
      `);

      // A self-serve version, a ticketed version of the download no request owns (a scheduled run
      // put up for review), and the request's release. Each is stored from the same source and statements.
      const selfServeVersionId = await createDownloadVersionFor(download_id);
      const ticketedVersionId = (
        await downloadVersionRepo.createDownloadVersion(download_id, ticket.ticket_id, 'pending')
      ).download_version_id;
      const releaseVersionId = (
        await downloadVersionRepo.createDownloadVersion(requestDownloadId, ticket.ticket_id, 'pending')
      ).download_version_id;

      for (const downloadVersionId of [selfServeVersionId, ticketedVersionId, releaseVersionId]) {
        await pipelineService.storeDownloadVersionFeatureSet({ downloadVersionId, source, statements });
      }

      // Membership of the two fixture features in each version's stored set.
      const storedMembership = async (downloadVersionId: string) => {
        const result = await connection.sql(SQL`
          SELECT
            rb_contains(feature_ids, ${unsecuredId}::integer) AS has_unsecured,
            rb_contains(feature_ids, ${securedId}::integer) AS has_secured
          FROM download_version
          WHERE download_version_id = ${downloadVersionId};
        `);
        return result.rows[0];
      };

      expect(await storedMembership(selfServeVersionId), 'self-serve version').to.deep.equal({
        has_unsecured: true,
        has_secured: false
      });
      expect(await storedMembership(ticketedVersionId), 'ticketed version with no data request').to.deep.equal({
        has_unsecured: true,
        has_secured: false
      });
      expect(await storedMembership(releaseVersionId), "the data request's release").to.deep.equal({
        has_unsecured: true,
        has_secured: true
      });
    });

    it('authenticated export with grants includes the secured feature (authenticated path unchanged)', async () => {
      // AC #5 — a user with a scope grant to the secured feature still gets it in
      // their export. Same fixture as the anon case, but the export is built with the
      // granted user's id as requested_by.
      //
      // The closure rebuild is load-bearing here too: it makes isEffectivelySecured recognise
      // securedId as secured (Branch 1 fails), so visibility now hinges on the scope grant (Branch 2's
      // scope bitmap check). WITHOUT the rebuild this test would pass spuriously — an empty closure
      // reads securedId as unsecured, so it would be "visible" regardless of any grant.
      const submissionId = await createTestSubmission(connection);
      const uploadId = await createTestUpload(connection, submissionId);
      const unsecuredId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      const securedId = await insertFeatureRow({
        submissionId,
        submissionUploadId: uploadId,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedId);

      await new SubmissionFeatureClosureService(connection).computeClosureForUpload(uploadId);

      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, `urn:${submissionId}:*:*`, userId, 'pq-export-access-team');

      const { policy_id } = await policyService.createDownloadPolicy({
        name: `pq-sec-auth-${Date.now()}-${randomUUID().slice(0, 8)}`,
        description: null,
        expressionId: null
      });
      const { download_id } = await downloadService.createDownload({
        policyId: policy_id,
        format: 'parquet',
        requestedBy: userId
      });
      const source = await downloadRepo.getDownloadSource(download_id);
      expect(source.requested_by).to.equal(userId);

      const ids = await selectedFeatureIds('survey', source.requested_by);
      expect(ids.has(unsecuredId)).to.equal(true);
      expect(ids.has(securedId)).to.equal(true);
    });
  });

  describe('submission download — features limited to one submission', () => {
    /** Features of the two-submission fixture. */
    interface SubmissionDownloadFixture {
      submissionA: number;
      unsecuredA: number;
      securedA: number;
    }

    /**
     * Seed two submissions sharing the `survey` feature type: submission A holds one unsecured and one secured
     * survey, submission B holds one survey. Closures are rebuilt after securing, so the secured survey reads as
     * secured.
     *
     * @return {Promise<SubmissionDownloadFixture>} Submission A and its two surveys.
     */
    async function seedTwoSubmissions(): Promise<SubmissionDownloadFixture> {
      const submissionA = await createTestSubmission(connection);
      const uploadA = await createTestUpload(connection, submissionA);
      const unsecuredA = await insertFeatureRow({
        submissionId: submissionA,
        submissionUploadId: uploadA,
        featureTypeName: 'survey'
      });
      const securedA = await insertFeatureRow({
        submissionId: submissionA,
        submissionUploadId: uploadA,
        featureTypeName: 'survey'
      });
      await secureFeature(connection, securedA);
      const submissionB = await createTestSubmission(connection);
      const uploadB = await createTestUpload(connection, submissionB);
      await insertFeatureRow({ submissionId: submissionB, submissionUploadId: uploadB, featureTypeName: 'survey' });
      const closureService = new SubmissionFeatureClosureService(connection);
      await closureService.computeClosureForUpload(uploadA);
      await closureService.computeClosureForUpload(uploadB);

      return { submissionA, unsecuredA, securedA };
    }

    /**
     * Create a submission download through the service, store the feature set its `survey` statement selects on a
     * version, as the job does, and return the ids of the surveys in that set.
     *
     * @param {number} submissionId - Submission to download.
     * @param {number | null} requestedBy - Requester the export is filtered for (null = anonymous).
     * @return {Promise<number[]>} Exported survey ids, ascending.
     */
    async function exportedSurveyIds(submissionId: number, requestedBy: number | null): Promise<number[]> {
      sinon
        .stub(DownloadService.dependencies, 'publishProcessDownloadJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      const { download_id } = await downloadService.createSubmissionDownloadRequest({ submissionId, requestedBy });
      const source = await downloadRepo.getDownloadSource(download_id);
      const { statements } = await pipelineService.resolveParquetSchema(source);
      const surveyStatement = statements.find((statement) => statement.urn_feature_type === 'survey');

      expect(surveyStatement).to.include({ urn_submission_id: String(submissionId), expression_id: null });

      const downloadVersionId = await createDownloadVersionFor(download_id);
      await pipelineService.storeDownloadVersionFeatureSet({
        downloadVersionId,
        source,
        statements: [surveyStatement!]
      });
      const selected = await connection.sql<{ submission_feature_id: number }>(SQL`
        SELECT unnest(rb_to_array(feature_ids)) AS submission_feature_id
        FROM download_version
        WHERE download_version_id = ${downloadVersionId};
      `);

      return selected.rows.map((row) => row.submission_feature_id).sort((a, b) => a - b);
    }

    it("exports only the submission's unsecured features to an anonymous requester", async () => {
      const { submissionA, unsecuredA } = await seedTwoSubmissions();

      expect(await exportedSurveyIds(submissionA, null)).to.deep.equal([unsecuredA]);
    });

    it("exports the submission's secured features to a requester granted access to them", async () => {
      const { submissionA, unsecuredA, securedA } = await seedTwoSubmissions();
      const userId = connection.systemUserId();
      await setupFullAccess(connection, scopeRepo, `urn:${submissionA}:*:*`, userId, 'pq-submission-download-team');

      expect(await exportedSurveyIds(submissionA, userId)).to.deep.equal([unsecuredA, securedA].sort((a, b) => a - b));
    });
  });

  describe('release — a statement selects what its whole URN selects (SIMSBIOHUB-1247)', () => {
    /** One allow statement to put on the policy: its URN and, optionally, an expression of the policy. */
    interface StatementInput {
      urn: string;
      policyExpressionId?: string;
    }

    /** The two-submission fixture. */
    interface UrnFixture {
      submissionA: number;
      submissionB: number;
      /** Survey of A that satisfies the fixture's expression. */
      surveyA1: number;
      /** Survey of A that does not satisfy it. */
      surveyA2: number;
      /** A feature of A of another type. */
      captureA: number;
      /** Survey of B that satisfies the fixture's expression. */
      surveyB1: number;
      /** Survey of B that does not satisfy it. */
      surveyB2: number;
      /** String property assigned to `survey`; `surveyA1` and `surveyB1` hold `matchingValue` under it. */
      featurePropertyId: number;
      matchingValue: string;
    }

    /**
     * Seed two submissions: A holds two surveys and one capture, B holds two surveys. One survey of each submission
     * holds a value, unique to the test, that the fixture's expression matches. Closures are rebuilt, as the
     * release's selection reads them.
     *
     * @return {Promise<UrnFixture>} The submissions, their features and the property the expression reads.
     */
    async function seedUrnFixture(): Promise<UrnFixture> {
      const submissionA = await createTestSubmission(connection);
      const uploadA = await createTestUpload(connection, submissionA);
      const surveyA1 = await insertFeatureRow({
        submissionId: submissionA,
        submissionUploadId: uploadA,
        featureTypeName: 'survey'
      });
      const surveyA2 = await insertFeatureRow({
        submissionId: submissionA,
        submissionUploadId: uploadA,
        featureTypeName: 'survey'
      });
      const captureA = await insertFeatureRow({
        submissionId: submissionA,
        submissionUploadId: uploadA,
        featureTypeName: 'capture'
      });

      const submissionB = await createTestSubmission(connection);
      const uploadB = await createTestUpload(connection, submissionB);
      const surveyB1 = await insertFeatureRow({
        submissionId: submissionB,
        submissionUploadId: uploadB,
        featureTypeName: 'survey'
      });
      const surveyB2 = await insertFeatureRow({
        submissionId: submissionB,
        submissionUploadId: uploadB,
        featureTypeName: 'survey'
      });

      const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'string', ['survey']);
      const matchingValue = `urn-release-match-${randomUUID()}`;
      const otherValue = `urn-release-other-${randomUUID()}`;
      await addPropertyValue(connection, 'string', surveyA1, assignments.survey, matchingValue);
      await addPropertyValue(connection, 'string', surveyB1, assignments.survey, matchingValue);
      await addPropertyValue(connection, 'string', surveyA2, assignments.survey, otherValue);
      await addPropertyValue(connection, 'string', surveyB2, assignments.survey, otherValue);

      const closureService = new SubmissionFeatureClosureService(connection);
      await closureService.computeClosureForUpload(uploadA);
      await closureService.computeClosureForUpload(uploadB);

      return {
        submissionA,
        submissionB,
        surveyA1,
        surveyA2,
        captureA,
        surveyB1,
        surveyB2,
        featurePropertyId,
        matchingValue
      };
    }

    /**
     * Create an approved policy with no statement.
     *
     * @return {Promise<string>} The policy id.
     */
    async function createEmptyPolicy(): Promise<string> {
      const policy = await new PolicyService(connection).createPolicyWithStatements(
        { name: `pq-urn-release-${Date.now()}-${randomUUID().slice(0, 8)}`, status: 'approved' },
        []
      );
      return policy.policy_id;
    }

    /**
     * Save on the policy the expression that matches `surveyA1` and `surveyB1` of the fixture.
     *
     * @param {string} policyId - Policy to hold the expression.
     * @param {UrnFixture} fixture - The fixture whose matching value the expression reads.
     * @return {Promise<string>} The policy expression id, for a statement to reference.
     */
    async function createMatchingPolicyExpression(policyId: string, fixture: UrnFixture): Promise<string> {
      const policyExpression = await new PolicyService(connection).createPolicyExpression(policyId, {
        name: `urn-release-expression-${randomUUID().slice(0, 8)}`,
        description: null,
        expression: allOf(predicate(fixture.featurePropertyId, 'Equals', fixture.matchingValue))
      });
      return policyExpression.policy_expression_id;
    }

    /**
     * Save allow statements on the policy, in order, through the statement service.
     *
     * @param {string} policyId - Policy to hold the statements.
     * @param {StatementInput[]} statements - The statements to save.
     * @return {Promise<void>}
     */
    async function addAllowStatements(policyId: string, statements: StatementInput[]): Promise<void> {
      const statementService = new PolicyStatementService(connection);
      for (const statement of statements) {
        await statementService.createPolicyStatement({
          policy_id: policyId,
          effect: PolicyEffect.ALLOW,
          submission_feature_urn: statement.urn,
          policy_expression_id: statement.policyExpressionId ?? null
        });
      }
    }

    /**
     * Build a release's feature set for the policy, as the job does: resolve the policy's statements, store the set
     * every one of them selects on a new release of a data request (stored with no requester filter), and read the
     * stored set back with the files the release gets.
     *
     * @param {string} policyId - Policy the download is created for.
     * @return {Promise<{ storedIds: number[]; storedSize: number; fileFeatureTypes: string[] }>} The stored set's
     *   ids, ascending and as stored (not de-duplicated here); the size the build reported; and the feature types
     *   `listDownloadVersionFileFeatureSets` gives a file, in order.
     */
    async function buildRelease(
      policyId: string
    ): Promise<{ storedIds: number[]; storedSize: number; fileFeatureTypes: string[] }> {
      const { download_id } = await downloadService.createDownload({
        policyId,
        format: 'parquet',
        requestedBy: null
      });
      const source = await downloadRepo.getDownloadSource(download_id);
      const { statements } = await pipelineService.resolveParquetSchema(source);

      // A data request owns the download, on its own ticket, so the store builds its release unfiltered.
      const ticket = await new TicketService(connection).createTicket({
        subject: `pq-urn-release ${randomUUID().slice(0, 8)}`,
        description: null,
        priority: 'medium'
      });
      await connection.sql(SQL`
        INSERT INTO data_request (reason, team_id, requested_by, ticket_id, download_id, create_user)
        VALUES (
          'Parquet URN release test',
          ${ticket.team_id},
          ${connection.systemUserId()},
          ${ticket.ticket_id},
          ${download_id},
          ${connection.systemUserId()}
        );
      `);
      const { download_version_id: downloadVersionId } = await downloadVersionRepo.createDownloadVersion(
        download_id,
        ticket.ticket_id,
        'pending'
      );
      const storedSize = await pipelineService.storeDownloadVersionFeatureSet({
        downloadVersionId,
        source,
        statements
      });

      const stored = await connection.sql<{ submission_feature_id: number }>(SQL`
        SELECT unnest(rb_to_array(feature_ids)) AS submission_feature_id
        FROM download_version
        WHERE download_version_id = ${downloadVersionId};
      `);

      const fileFeatureSets = await pipelineService.listDownloadVersionFileFeatureSets(downloadVersionId);

      return {
        storedIds: stored.rows.map((row) => row.submission_feature_id).sort((a, b) => a - b),
        storedSize,
        fileFeatureTypes: fileFeatureSets.map((fileFeatureSet) => fileFeatureSet.featureTypeName)
      };
    }

    /** Ascending copy of the ids, to compare with a stored set. */
    function ascending(ids: number[]): number[] {
      return [...ids].sort((a, b) => a - b);
    }

    it('AC2 — urn:<A>:*:* releases every feature of submission A, of any type, and nothing of B', async () => {
      const fixture = await seedUrnFixture();
      const policyId = await createEmptyPolicy();
      await addAllowStatements(policyId, [{ urn: `urn:${fixture.submissionA}:*:*` }]);

      const { storedIds, fileFeatureTypes } = await buildRelease(policyId);

      expect(storedIds).to.deep.equal(ascending([fixture.surveyA1, fixture.surveyA2, fixture.captureA]));
      expect(fileFeatureTypes, 'files only for the feature types in submission A').to.deep.equal(['capture', 'survey']);
    });

    it('AC2 — urn:*:survey:<featureA1> releases that one feature only', async () => {
      const fixture = await seedUrnFixture();
      const policyId = await createEmptyPolicy();
      await addAllowStatements(policyId, [{ urn: `urn:*:survey:${fixture.surveyA1}` }]);

      const { storedIds } = await buildRelease(policyId);

      expect(storedIds).to.deep.equal([fixture.surveyA1]);
    });

    it("AC2 — urn:*:*:<featureA1> releases that one feature only, in its own type's file only", async () => {
      const fixture = await seedUrnFixture();
      const policyId = await createEmptyPolicy();
      await addAllowStatements(policyId, [{ urn: `urn:*:*:${fixture.surveyA1}` }]);

      const { storedIds, fileFeatureTypes } = await buildRelease(policyId);

      expect(storedIds).to.deep.equal([fixture.surveyA1]);
      expect(fileFeatureTypes, 'one file, for the feature type of the one feature').to.deep.equal(['survey']);
    });

    it("AC2 — urn:<A>:survey:* releases submission A's surveys only", async () => {
      const fixture = await seedUrnFixture();
      const policyId = await createEmptyPolicy();
      await addAllowStatements(policyId, [{ urn: `urn:${fixture.submissionA}:survey:*` }]);

      const { storedIds } = await buildRelease(policyId);

      expect(storedIds).to.deep.equal(ascending([fixture.surveyA1, fixture.surveyA2]));
    });

    it("AC2 — urn:<A>:survey:* with an expression releases only submission A's survey that satisfies it", async () => {
      const fixture = await seedUrnFixture();
      const policyId = await createEmptyPolicy();
      const policyExpressionId = await createMatchingPolicyExpression(policyId, fixture);
      await addAllowStatements(policyId, [{ urn: `urn:${fixture.submissionA}:survey:*`, policyExpressionId }]);

      const { storedIds } = await buildRelease(policyId);

      // surveyB1 satisfies the expression too, but is outside the URN; surveyA2 is in the URN but does not satisfy it.
      expect(storedIds).to.deep.equal([fixture.surveyA1]);
    });

    it('AC3 — overlapping statements release the union of what each selects, each feature once, in one survey file', async () => {
      const fixture = await seedUrnFixture();
      const policyId = await createEmptyPolicy();
      const policyExpressionId = await createMatchingPolicyExpression(policyId, fixture);
      await addAllowStatements(policyId, [
        { urn: `urn:${fixture.submissionA}:survey:*` },
        { urn: 'urn:*:survey:*', policyExpressionId }
      ]);

      const { storedIds, storedSize, fileFeatureTypes } = await buildRelease(policyId);

      // surveyA1 is selected by both statements.
      expect(storedIds).to.deep.equal(ascending([fixture.surveyA1, fixture.surveyA2, fixture.surveyB1]));
      expect(storedIds, 'stored ids hold no feature twice').to.have.lengthOf(new Set(storedIds).size);
      expect(storedSize, 'size of the stored set').to.equal(new Set(storedIds).size);
      expect(fileFeatureTypes, 'one survey file').to.deep.equal(['survey']);
    });

    it('AC2 — urn:<A>:survey:<featureA1> releases that one feature only', async () => {
      const fixture = await seedUrnFixture();
      const policyId = await createEmptyPolicy();
      await addAllowStatements(policyId, [{ urn: `urn:${fixture.submissionA}:survey:${fixture.surveyA1}` }]);

      const { storedIds } = await buildRelease(policyId);

      expect(storedIds).to.deep.equal([fixture.surveyA1]);
    });

    // The security_scope URN validation trigger refuses these when the statement's scope is stored, on any policy.
    const refusedUrns: {
      title: string;
      urn: (fixture: UrnFixture) => string;
      reason: (fixture: UrnFixture) => string;
    }[] = [
      {
        title: 'a submission that does not exist (urn:999999999:survey:*)',
        urn: () => 'urn:999999999:survey:*',
        reason: () => 'submission_id 999999999 does not exist'
      },
      {
        title: 'a submission part that is not a number (urn:abc:survey:*)',
        urn: () => 'urn:abc:survey:*',
        reason: () =>
          'its submission and feature parts must each be * or a number from 1 to 2147483647 with no leading zero'
      },
      {
        title: 'a submission written with a leading zero (urn:0<A>:survey:*)',
        urn: (fixture) => `urn:0${fixture.submissionA}:survey:*`,
        reason: () =>
          'its submission and feature parts must each be * or a number from 1 to 2147483647 with no leading zero'
      },
      {
        title: 'a feature that does not exist (urn:*:survey:999999999)',
        urn: () => 'urn:*:survey:999999999',
        reason: () => 'submission_feature_id 999999999 does not exist'
      },
      {
        title: 'a feature that is not in the named submission (urn:<B>:survey:<featureA1>)',
        urn: (fixture) => `urn:${fixture.submissionB}:survey:${fixture.surveyA1}`,
        reason: (fixture) =>
          `submission_feature_id ${fixture.surveyA1} does not belong to submission_id ${fixture.submissionB} or feature_type survey`
      }
    ];

    for (const refused of refusedUrns) {
      it(`an allow statement naming ${refused.title} is refused on save with the reason`, async () => {
        const fixture = await seedUrnFixture();
        const policyId = await createEmptyPolicy();
        const urn = refused.urn(fixture);

        let error: unknown;
        try {
          await addAllowStatements(policyId, [{ urn }]);
        } catch (caught) {
          error = caught;
        }

        expect(error, 'the save should be refused').to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal(
          `The URN ${urn} cannot be saved: ${refused.reason(fixture)}.`
        );
      });
    }
  });

  describe('schema and values are independent of Blueprint configuration', () => {
    it('describes a feature type with every property ever assigned to it, retired or not, under any Blueprint', async () => {
      const featureTypeName = 'capture';
      const downloadId = await createPolicyDownload();
      const source = await downloadRepo.getDownloadSource(downloadId);

      // capture.comment retired in the default Blueprint; a new property assigned only in a draft version.
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, featureTypeName, {});
      await retireAssignment(await getBlueprintFeatureTypePropertyId(connection, featureId, 'comment'));

      const newPropertyName = `pq_only_draft_${Date.now()}`;
      const newProperty = await connection.sql(SQL`
        INSERT INTO feature_property (feature_property_type_id, name, display_name, record_effective_date, create_user)
        SELECT fpt.feature_property_type_id, ${newPropertyName}, ${newPropertyName}, now(), ${connection.systemUserId()}
        FROM feature_property_type fpt
        WHERE fpt.name = 'number'
        RETURNING feature_property_id;
      `);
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
      const draftFeatureType = featureTypes.types.find((featureType) => featureType.name === featureTypeName);
      await blueprintCompositionService.createBlueprintFeatureTypeProperty(draft.blueprint_id, {
        blueprintFeatureTypeId: draftFeatureType!.blueprint_feature_type_id,
        featurePropertyId: newProperty.rows[0].feature_property_id
      });

      const { schemaLookup } = await pipelineService.resolveParquetSchema(source);
      const names = (schemaLookup.get(featureTypeName) ?? []).map((property) => property.feature_property_name);

      expect(names).to.include('comment');
      expect(names).to.include(newPropertyName);
      expect(names.filter((name) => name === 'comment')).to.have.lengthOf(1);
    });

    it('hydrates an artifact after its assignment is retired', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, 'file', {});
      const objectKey = `uploads/pq-pipeline/${randomUUID()}.bin`;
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
      await retireAssignment(await getBlueprintFeatureTypePropertyId(connection, featureId, 'artifact_key'));

      const rows = await downloadRepo.fetchTypedPropertyRows([featureId], ['artifact_key']);

      expect(rows).to.deep.include({ submission_feature_id: featureId, name: 'artifact_key', value: [objectKey] });
    });
  });
});
