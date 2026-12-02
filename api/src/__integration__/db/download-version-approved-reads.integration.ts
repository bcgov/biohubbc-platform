// Acceptance tests for SIMSBIOHUB-1214 — the reads under /download return only approved
// download versions to a non-admin, and every version to a system admin.
//
//   AC4 — a non-admin lists, opens, exports or reads feature types of a download that has
//         approved, pending and denied versions: only the approved ones come back, the others
//         answer 404, and "latest version" is the newest approved one. A system admin gets all.
//   AC5 — a system admin who is not on a download's team opens its pending version.
//
// The test connection is the API user, a non-admin. A test acts as a system admin by giving
// that user the `System Administrator` role inside its transaction.
//
// Versions are inserted with raw SQL and a create_date offset: versions created in one
// transaction share the frozen now(), so "newest" would otherwise fall to a UUID tie-break.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import * as parquetjs from '@dsnp/parquetjs';
import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { EXPORTER_VERSION } from '../../constants/download';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ensureHTTPError, HTTP403 } from '../../errors/http-error';
import { ExportConfig } from '../../models/download-export-config';
import { DownloadStatusEnum } from '../../models/download-status';
import { DownloadVersionDecision } from '../../models/download-version';
import { CreateDownloadVersionExportRequest } from '../../models/download-version-export';
import { DownloadVersionExportRepository } from '../../repositories/download/download-version-export-repository';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { DownloadExportService } from '../../services/download/download-export-service';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadService } from '../../services/download/download-service';
import { ArtifactService } from '../../services/upload/artifact-service';
import { CsvPropertyDefinition } from '../../utils/csv-utils';
import { canonicalizeExportConfig, computeConfigHash } from '../../utils/export-config-utils';
import { buildParquetPropertiesMetadata, PARQUET_PROPERTIES_METADATA_KEY } from '../../utils/parquet-utils';

/** The property list each seeded feature type's Parquet file describes itself with. */
const FAKE_PARQUET_PROPERTIES: Record<string, CsvPropertyDefinition[]> = {
  survey: [{ feature_property_name: 'name', feature_property_type_name: 'string' }],
  animal: [{ feature_property_name: 'animal_identifier', feature_property_type_name: 'string' }]
};

const MAX_PART = '524288000';

/** A valid per-type export recipe over one feature type, using only a structural column. */
function exportRequest(downloadVersionId: string, featureType: string): CreateDownloadVersionExportRequest {
  return {
    download_version_id: downloadVersionId,
    version: 1,
    export_type: 'csv',
    mode: 'per_feature_type',
    feature_types: [featureType],
    merge_steps: [],
    output_columns: [{ feature_type: featureType, column: 'uuid' }]
  };
}

interface SeededVersion {
  downloadVersionId: string;
  /** An export of this version, seeded below the service so no read rule applies to the seeding. */
  exportId: string;
  /** The one feature type this version's files hold. */
  featureType: string;
}

interface MixedDownload {
  downloadId: string;
  /** Oldest to newest. */
  olderApproved: SeededVersion;
  newerApproved: SeededVersion;
  pending: SeededVersion;
  denied: SeededVersion;
}

describe('Download version approved reads (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let downloadService: DownloadService;
  let exportService: DownloadExportService;
  let policyService: DownloadPolicyService;
  let versionRepo: DownloadVersionRepository;
  let exportRepo: DownloadVersionExportRepository;
  let artifactService: ArtifactService;
  let publishExportStub: sinon.SinonStub;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();

    // Feature types and export recipes are read from each version's Parquet files; answer from
    // an in-process reader that describes one property per seeded feature type.
    sinon.stub(parquetjs.ParquetReader, 'openS3').callsFake(async (_client: unknown, params: { Key: string }) => {
      const featureType = params.Key.split('/')[4];
      const properties = FAKE_PARQUET_PROPERTIES[featureType] ?? [];
      return {
        getMetadata: () => ({ [PARQUET_PROPERTIES_METADATA_KEY]: buildParquetPropertiesMetadata(properties) }),
        close: async () => undefined
      } as unknown as parquetjs.ParquetReader;
    });
    // There is no queue under make test-db, and the transaction is rolled back.
    publishExportStub = sinon
      .stub(DownloadExportService.dependencies, 'publishProcessDownloadVersionExportJob')
      .resolves();

    buildServices();
    policyService = new DownloadPolicyService(connection);
    versionRepo = new DownloadVersionRepository(connection);
    exportRepo = new DownloadVersionExportRepository(connection);
    artifactService = new ArtifactService(connection);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  function buildServices(): void {
    downloadService = new DownloadService(connection);
    exportService = new DownloadExportService(connection);
  }

  /** Give the test user the System Administrator role for the rest of the transaction. */
  async function becomeSystemAdmin(): Promise<void> {
    const result = await connection.sql(SQL`
      INSERT INTO system_user_role (system_user_id, system_role_id)
      SELECT ${connection.systemUserId()}, system_role_id
      FROM system_role
      WHERE name = 'System Administrator';
    `);
    expect(result.rowCount, 'System Administrator role row').to.equal(1);
    // Fresh services, so nothing the earlier ones may hold about the caller carries over.
    buildServices();
  }

  /** Insert a user with no role and no team. */
  async function createOtherUser(): Promise<number> {
    const guid = `approved-reads-test-${randomUUID()}`;
    const result = await connection.sql(SQL`
      INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, record_effective_date, create_user)
      SELECT user_identity_source_id, ${guid}, ${guid}, now(), ${connection.systemUserId()}
      FROM user_identity_source
      WHERE record_end_date IS NULL
      LIMIT 1
      RETURNING system_user_id;
    `);
    return result.rows[0].system_user_id;
  }

  /** Create a policy-backed download with no version, claimed by a one-member team of `teamUserId`. */
  async function createTeamDownload(teamUserId: number): Promise<string> {
    const { policy_id } = await policyService.createDownloadPolicy({
      name: `Approved reads ${randomUUID().slice(0, 8)}`,
      description: null,
      expressionId: null
    });
    const { download_id } = await downloadService.createDownload({
      policyId: policy_id,
      format: 'parquet',
      requestedBy: teamUserId
    });
    // Team names are unique, and a test may seed two downloads.
    const teamName = `Approved reads team ${randomUUID().slice(0, 8)}`;
    await downloadService.linkDownloadToNewTeam(download_id, teamUserId, teamName, teamName);
    return download_id;
  }

  /**
   * Insert a built (`ready`) version with the given decision and create_date offset, an empty
   * stored feature set, one Parquet artifact for `featureType`, and one export.
   */
  async function insertReadyVersion(
    downloadId: string,
    decision: DownloadVersionDecision,
    offset: string,
    featureType: string
  ): Promise<SeededVersion> {
    const inserted = await connection.sql(SQL`
      INSERT INTO download_version (download_id, status, decision, ticket_id, feature_count, feature_ids, create_date)
      VALUES (
        ${downloadId},
        ${DownloadStatusEnum.READY},
        ${decision},
        NULL,
        0,
        rb_build('{}'::integer[]),
        now() + ${offset}::interval
      )
      RETURNING download_version_id;
    `);
    const downloadVersionId: string = inserted.rows[0].download_version_id;

    const { artifact_id } = await artifactService.insertArtifact({
      bucket: 'test-bucket',
      object_key: `downloads/${downloadId}/versions/${downloadVersionId}/${featureType}/data.parquet`,
      byte_size: 1024,
      artifact_status: 'uploaded',
      checksum_sha256: 'a'.repeat(64),
      uploaded_at: new Date().toISOString(),
      format: 'parquet'
    });
    await versionRepo.createDownloadVersionArtifact(downloadVersionId, artifact_id, featureType, null);

    // Seed the export through the repository: the service's create is one of the reads under test.
    const config = canonicalizeExportConfig(
      ExportConfig.parse({
        version: 1,
        export_type: 'csv',
        mode: 'per_feature_type',
        feature_types: [featureType],
        merge_steps: [],
        output_columns: [{ feature_type: featureType, column: 'submission_feature_id' }]
      })
    );
    const configHash = computeConfigHash(config);
    await exportRepo.createExportArtifactGroup({
      downloadVersionId,
      config,
      configHash,
      format: 'csv',
      mode: config.mode,
      maxPartSizeBytes: MAX_PART,
      exporterVersion: EXPORTER_VERSION
    });
    const group = await exportRepo.findActiveExportArtifactGroup(
      downloadVersionId,
      configHash,
      MAX_PART,
      EXPORTER_VERSION
    );
    const exportRow = await exportRepo.createDownloadVersionExport({
      download_version_id: downloadVersionId,
      format: 'csv',
      mode: config.mode,
      max_part_size_bytes: MAX_PART,
      download_version_export_artifact_group_id: group!.download_version_export_artifact_group_id
    });

    return { downloadVersionId, exportId: exportRow.download_version_export_id, featureType };
  }

  /**
   * The AC4 download: owned by the test user, with versions oldest to newest
   * approved, approved, pending, denied — all built. The approved versions hold `survey`
   * files and the pending and denied ones hold `animal`, so a read that resolves "the latest
   * version" shows which one it picked.
   */
  async function seedMixedDownload(): Promise<MixedDownload> {
    const downloadId = await createTeamDownload(connection.systemUserId());
    const olderApproved = await insertReadyVersion(downloadId, 'approved', '1 second', 'survey');
    const newerApproved = await insertReadyVersion(downloadId, 'approved', '2 seconds', 'survey');
    const pending = await insertReadyVersion(downloadId, 'pending', '3 seconds', 'animal');
    const denied = await insertReadyVersion(downloadId, 'denied', '4 seconds', 'animal');
    return { downloadId, olderApproved, newerApproved, pending, denied };
  }

  /** The second AC4 download: owned by the test user, its only version pending. */
  async function seedPendingOnlyDownload(): Promise<{ downloadId: string; pending: SeededVersion }> {
    const downloadId = await createTeamDownload(connection.systemUserId());
    const pending = await insertReadyVersion(downloadId, 'pending', '1 second', 'survey');
    return { downloadId, pending };
  }

  /** Assert the call rejects with an error the API maps to HTTP 404. */
  async function expectNotFound(call: () => Promise<unknown>, label: string): Promise<void> {
    let error: unknown;
    let resolved = false;
    try {
      await call();
      resolved = true;
    } catch (caught) {
      error = caught;
    }
    expect(resolved, `${label} should reject, but it resolved`).to.equal(false);
    expect(ensureHTTPError(error).status, `${label} should answer 404`).to.equal(404);
  }

  // ── AC4, non-admin ───────────────────────────────────────────────────

  describe('AC4 — as a non-admin', () => {
    it('AC4 — non-admin: listDownloadVersions and listDownloadVersionsCount hold exactly the two approved versions', async () => {
      const mixed = await seedMixedDownload();

      const versions = await downloadService.listDownloadVersions(mixed.downloadId);
      expect(versions.map((version) => version.download_version_id)).to.have.members([
        mixed.olderApproved.downloadVersionId,
        mixed.newerApproved.downloadVersionId
      ]);
      for (const version of versions) {
        expect(version.decision).to.equal('approved');
      }

      expect(await downloadService.listDownloadVersionsCount(mixed.downloadId)).to.equal(2);
    });

    it('AC4 — non-admin: getDownloadVersion returns both approved versions and answers 404 for the pending and denied ones', async () => {
      const mixed = await seedMixedDownload();

      for (const approved of [mixed.olderApproved, mixed.newerApproved]) {
        const version = await downloadService.getDownloadVersion(mixed.downloadId, approved.downloadVersionId);
        expect(version.download_version_id).to.equal(approved.downloadVersionId);
        expect(version.decision).to.equal('approved');
      }

      await expectNotFound(
        () => downloadService.getDownloadVersion(mixed.downloadId, mixed.pending.downloadVersionId),
        'getDownloadVersion(pending)'
      );
      await expectNotFound(
        () => downloadService.getDownloadVersion(mixed.downloadId, mixed.denied.downloadVersionId),
        'getDownloadVersion(denied)'
      );
    });

    it('AC4 — non-admin: listDownloadVersionFeatures reads the approved versions and answers 404 for the pending and denied ones', async () => {
      const mixed = await seedMixedDownload();
      const page = { page: 1, limit: 10 };

      for (const approved of [mixed.olderApproved, mixed.newerApproved]) {
        const result = await downloadService.listDownloadVersionFeatures(
          mixed.downloadId,
          approved.downloadVersionId,
          page
        );
        expect(result).to.eql({ features: [], count: 0 });
      }

      await expectNotFound(
        () => downloadService.listDownloadVersionFeatures(mixed.downloadId, mixed.pending.downloadVersionId, page),
        'listDownloadVersionFeatures(pending)'
      );
      await expectNotFound(
        () => downloadService.listDownloadVersionFeatures(mixed.downloadId, mixed.denied.downloadVersionId, page),
        'listDownloadVersionFeatures(denied)'
      );
    });

    it('AC4 — non-admin: findDownloadById reports the newer approved version, and null for a download with no approved version', async () => {
      const mixed = await seedMixedDownload();
      const pendingOnly = await seedPendingOnlyDownload();

      const download = await downloadService.findDownloadById(mixed.downloadId);
      expect(download).to.not.be.null;
      expect(download!.download_version_id).to.equal(mixed.newerApproved.downloadVersionId);
      expect(download!.download_status).to.equal(DownloadStatusEnum.READY);

      expect(await downloadService.findDownloadById(pendingOnly.downloadId)).to.be.null;
    });

    it('AC4 — non-admin: getDownloadsByTeamMembership lists the download at its newer approved version with approved exports only, and omits a download with no approved version', async () => {
      const mixed = await seedMixedDownload();
      const pendingOnly = await seedPendingOnlyDownload();

      const { downloads } = await downloadService.getDownloadsByTeamMembership(connection.systemUserId());

      const listed = downloads.find((download) => download.download_id === mixed.downloadId);
      expect(listed, 'the download with approved versions should be listed').to.not.be.undefined;
      expect(listed!.download_version_id).to.equal(mixed.newerApproved.downloadVersionId);

      const listedExportIds = listed!.exports.map((row) => row.download_version_export_id);
      expect(listedExportIds).to.have.members([mixed.olderApproved.exportId, mixed.newerApproved.exportId]);

      expect(downloads.map((download) => download.download_id)).to.not.include(pendingOnly.downloadId);
    });

    it('AC4 — non-admin: createDownloadVersionExport exports an older approved version and answers 404 for the pending and denied ones', async () => {
      const mixed = await seedMixedDownload();
      const systemUserId = connection.systemUserId();

      const record = await exportService.createDownloadVersionExport(
        mixed.downloadId,
        systemUserId,
        exportRequest(mixed.olderApproved.downloadVersionId, mixed.olderApproved.featureType),
        connection
      );
      expect(record.download_id).to.equal(mixed.downloadId);
      expect(publishExportStub.calledOnce).to.equal(true);

      for (const hidden of [mixed.pending, mixed.denied]) {
        await expectNotFound(
          () =>
            exportService.createDownloadVersionExport(
              mixed.downloadId,
              systemUserId,
              exportRequest(hidden.downloadVersionId, hidden.featureType),
              connection
            ),
          `createDownloadVersionExport(${hidden === mixed.pending ? 'pending' : 'denied'})`
        );
      }

      // No export of a pending or denied version was written or queued.
      const written = await connection.sql(SQL`
        SELECT download_version_export_id
        FROM download_version_export
        WHERE download_version_id IN (${mixed.pending.downloadVersionId}, ${mixed.denied.downloadVersionId});
      `);
      expect(written.rows.map((row) => row.download_version_export_id)).to.have.members([
        mixed.pending.exportId,
        mixed.denied.exportId
      ]);
      expect(publishExportStub.calledOnce).to.equal(true);
    });

    it('AC4 — non-admin: listDownloadVersionExports holds the exports of approved versions only', async () => {
      const mixed = await seedMixedDownload();

      const exports = await exportService.listDownloadVersionExports(mixed.downloadId);
      expect(exports.map((row) => row.download_version_export_id)).to.have.members([
        mixed.olderApproved.exportId,
        mixed.newerApproved.exportId
      ]);

      const olderOnly = await exportService.listDownloadVersionExports(
        mixed.downloadId,
        undefined,
        mixed.olderApproved.downloadVersionId
      );
      expect(olderOnly.map((row) => row.download_version_export_id)).to.eql([mixed.olderApproved.exportId]);
    });

    it('AC4 — non-admin: getAuthorizedExport opens exports of approved versions and answers 404 for exports of the pending and denied ones', async () => {
      const mixed = await seedMixedDownload();
      const systemUserId = connection.systemUserId();

      for (const approved of [mixed.olderApproved, mixed.newerApproved]) {
        const record = await exportService.getAuthorizedExport(mixed.downloadId, approved.exportId, systemUserId);
        expect(record.download_version_export_id).to.equal(approved.exportId);
      }

      await expectNotFound(
        () => exportService.getAuthorizedExport(mixed.downloadId, mixed.pending.exportId, systemUserId),
        'getAuthorizedExport(export of pending)'
      );
      await expectNotFound(
        () => exportService.getAuthorizedExport(mixed.downloadId, mixed.denied.exportId, systemUserId),
        'getAuthorizedExport(export of denied)'
      );
    });

    it('AC4 — non-admin: getDownloadVersionExportFeatureTypes defaults to the newer approved version and answers 404 for the pending and denied ones', async () => {
      const mixed = await seedMixedDownload();
      const systemUserId = connection.systemUserId();

      // With no version named, the latest one is read: the approved versions hold `survey`,
      // the newer pending and denied ones hold `animal`.
      const latest = await exportService.getDownloadVersionExportFeatureTypes(mixed.downloadId, systemUserId);
      expect(latest.map((type) => type.feature_type)).to.eql(['survey']);

      const older = await exportService.getDownloadVersionExportFeatureTypes(
        mixed.downloadId,
        systemUserId,
        mixed.olderApproved.downloadVersionId
      );
      expect(older.map((type) => type.feature_type)).to.eql(['survey']);

      await expectNotFound(
        () =>
          exportService.getDownloadVersionExportFeatureTypes(
            mixed.downloadId,
            systemUserId,
            mixed.pending.downloadVersionId
          ),
        'getDownloadVersionExportFeatureTypes(pending)'
      );
      await expectNotFound(
        () =>
          exportService.getDownloadVersionExportFeatureTypes(
            mixed.downloadId,
            systemUserId,
            mixed.denied.downloadVersionId
          ),
        'getDownloadVersionExportFeatureTypes(denied)'
      );
    });
  });

  // ── AC4, system admin ────────────────────────────────────────────────

  describe('AC4 — as a system admin', () => {
    it('AC4 — admin: listDownloadVersions, listDownloadVersionsCount, getDownloadVersion and listDownloadVersionFeatures return all four versions', async () => {
      const mixed = await seedMixedDownload();
      await becomeSystemAdmin();

      const all = [mixed.olderApproved, mixed.newerApproved, mixed.pending, mixed.denied];
      const decisions = ['approved', 'approved', 'pending', 'denied'];

      const versions = await downloadService.listDownloadVersions(mixed.downloadId);
      expect(versions.map((version) => version.download_version_id)).to.have.members(
        all.map((version) => version.downloadVersionId)
      );
      expect(await downloadService.listDownloadVersionsCount(mixed.downloadId)).to.equal(4);

      for (const [index, seeded] of all.entries()) {
        const version = await downloadService.getDownloadVersion(mixed.downloadId, seeded.downloadVersionId);
        expect(version.download_version_id).to.equal(seeded.downloadVersionId);
        expect(version.decision).to.equal(decisions[index]);

        const features = await downloadService.listDownloadVersionFeatures(mixed.downloadId, seeded.downloadVersionId, {
          page: 1,
          limit: 10
        });
        expect(features).to.eql({ features: [], count: 0 });
      }
    });

    it('AC4 — admin: findDownloadById and getDownloadsByTeamMembership report the denied version as latest and find a download with no approved version', async () => {
      const mixed = await seedMixedDownload();
      const pendingOnly = await seedPendingOnlyDownload();
      await becomeSystemAdmin();

      const download = await downloadService.findDownloadById(mixed.downloadId);
      expect(download).to.not.be.null;
      expect(download!.download_version_id).to.equal(mixed.denied.downloadVersionId);

      const second = await downloadService.findDownloadById(pendingOnly.downloadId);
      expect(second).to.not.be.null;
      expect(second!.download_version_id).to.equal(pendingOnly.pending.downloadVersionId);

      const { downloads } = await downloadService.getDownloadsByTeamMembership(connection.systemUserId());
      const listed = downloads.find((row) => row.download_id === mixed.downloadId);
      expect(listed, 'the mixed download should be listed').to.not.be.undefined;
      expect(listed!.download_version_id).to.equal(mixed.denied.downloadVersionId);
      expect(listed!.exports.map((row) => row.download_version_export_id)).to.have.members([
        mixed.olderApproved.exportId,
        mixed.newerApproved.exportId,
        mixed.pending.exportId,
        mixed.denied.exportId
      ]);
      expect(downloads.map((row) => row.download_id)).to.include(pendingOnly.downloadId);
    });

    it('AC4 — admin: createDownloadVersionExport, listDownloadVersionExports, getAuthorizedExport and getDownloadVersionExportFeatureTypes reach every version', async () => {
      const mixed = await seedMixedDownload();
      await becomeSystemAdmin();
      const systemUserId = connection.systemUserId();

      const all = [mixed.olderApproved, mixed.newerApproved, mixed.pending, mixed.denied];

      const exports = await exportService.listDownloadVersionExports(mixed.downloadId);
      expect(exports.map((row) => row.download_version_export_id)).to.have.members(
        all.map((version) => version.exportId)
      );

      for (const seeded of all) {
        const opened = await exportService.getAuthorizedExport(mixed.downloadId, seeded.exportId, systemUserId);
        expect(opened.download_version_export_id).to.equal(seeded.exportId);

        const types = await exportService.getDownloadVersionExportFeatureTypes(
          mixed.downloadId,
          systemUserId,
          seeded.downloadVersionId
        );
        expect(types.map((type) => type.feature_type)).to.eql([seeded.featureType]);

        const created = await exportService.createDownloadVersionExport(
          mixed.downloadId,
          systemUserId,
          exportRequest(seeded.downloadVersionId, seeded.featureType),
          connection
        );
        expect(created.download_id).to.equal(mixed.downloadId);
      }

      // With no version named, an admin's latest version is the denied one, which holds `animal`.
      const latest = await exportService.getDownloadVersionExportFeatureTypes(mixed.downloadId, systemUserId);
      expect(latest.map((type) => type.feature_type)).to.eql(['animal']);
    });
  });

  // ── AC5 ──────────────────────────────────────────────────────────────

  describe('AC5 — a system admin opens a pending version of a download whose team they are not on', () => {
    /** A download claimed by another user's team, with one pending built version. */
    async function seedOtherTeamsPendingDownload(): Promise<{ downloadId: string; pending: SeededVersion }> {
      const downloadId = await createTeamDownload(await createOtherUser());
      const pending = await insertReadyVersion(downloadId, 'pending', '1 second', 'survey');
      return { downloadId, pending };
    }

    it('AC5 — non-admin, non-member: getAuthorizedDownload is refused with HTTP403', async () => {
      const { downloadId } = await seedOtherTeamsPendingDownload();

      let error: unknown;
      try {
        await downloadService.getAuthorizedDownload(downloadId, connection.systemUserId());
      } catch (caught) {
        error = caught;
      }
      expect(error).to.be.instanceOf(HTTP403);
    });

    it('AC5 — admin: getAuthorizedDownload returns the download, getDownloadVersion returns it as pending, and getDownloadVersionExportFeatureTypes resolves', async () => {
      const { downloadId, pending } = await seedOtherTeamsPendingDownload();
      await becomeSystemAdmin();
      const systemUserId = connection.systemUserId();

      const download = await downloadService.getAuthorizedDownload(downloadId, systemUserId);
      expect(download.download_id).to.equal(downloadId);
      expect(download.download_version_id).to.equal(pending.downloadVersionId);

      const version = await downloadService.getDownloadVersion(downloadId, pending.downloadVersionId);
      expect(version.download_version_id).to.equal(pending.downloadVersionId);
      expect(version.decision).to.equal('pending');

      const types = await exportService.getDownloadVersionExportFeatureTypes(
        downloadId,
        systemUserId,
        pending.downloadVersionId
      );
      expect(types.map((type) => type.feature_type)).to.eql(['survey']);
    });
  });
});
