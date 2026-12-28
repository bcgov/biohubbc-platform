// System integration tests for the download pipeline. Requires local S3 (RustFS) to be running.
// Worker test: publish job → worker picks up → per-feature-type .parquet files → S3 → download_status = ready.
//
// Run: make test-sys
// Requires: make web (database + RustFS must be running)

import { ParquetReader } from '@dsnp/parquetjs';
import { expect } from 'chai';
import { Knex, knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { initPgBoss, stopPgBoss } from '../../queue/pg-boss-service';
import { BucketType, ObjectStorageService } from '../../services/object-storage/object-storage-service';
import { getOrCreateTestTicketId } from '../helpers/test-ticket-helpers';

const TEST_PREFIX = 'dev-artifacts';
const SYSTEM_USER_ID = 1;

/** Download a Parquet file from S3 and return its raw bytes. */
async function downloadParquetFromS3(storageService: ObjectStorageService, s3Key: string): Promise<Buffer> {
  const fileStream = await storageService.getFileStream(BucketType.MAIN, s3Key);
  const chunks: Buffer[] = [];
  for await (const chunk of fileStream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Poll the download table until the status matches the target or times out.
 */
async function waitForDownloadStatus(
  db: Knex,
  downloadId: number,
  targetStatus: string,
  timeoutMs = 45000
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // Status lives on the version; there is no stored pointer, so resolve the
    // most-recent active version (create_date DESC) via a LATERAL.
    const [row] = await db('biohub.download as d')
      .joinRaw(
        `INNER JOIN LATERAL (
          SELECT status, error_message, completed_at, started_at
          FROM biohub.download_version
          WHERE download_id = d.download_id AND record_end_date IS NULL
          ORDER BY create_date DESC, download_version_id DESC
          LIMIT 1
        ) dv ON true`
      )
      .where('d.download_id', downloadId)
      .select('dv.status as download_status', 'dv.error_message');

    if (row?.download_status === targetStatus) {
      return;
    }

    if (row?.download_status === 'failed') {
      throw new Error(`Download ${downloadId} failed: ${row?.error_message}`);
    }

    await new Promise((r) => setTimeout(r, 500));
  }

  throw new Error(`Timeout waiting for download ${downloadId} to reach status '${targetStatus}'`);
}

describe('Download Worker', function () {
  this.timeout(60000);

  let db: Knex;
  let storageService: ObjectStorageService;
  const createdDownloadIds: number[] = [];
  const createdPolicyIds: string[] = [];
  const createdPolicyStatementIds: string[] = [];
  const createdSubmissionFeatureIds: number[] = [];
  const createdSubmissionUploadIds: string[] = [];
  const createdSubmissionIds: number[] = [];
  const createdUploadIds: string[] = [];
  const createdTicketIds: string[] = [];
  const createdTeamIds: string[] = [];
  const createdS3Keys: string[] = [];
  const createdArtifactIds: string[] = [];

  before(async () => {
    db = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        database: process.env.DB_DATABASE,
        user: process.env.DB_USER_API,
        password: process.env.DB_USER_API_PASS
      },
      searchPath: ['biohub', 'public']
    });

    storageService = new ObjectStorageService();
    await initPgBoss();
  });

  after(async () => {
    // Cleanup in reverse dependency order
    try {
      // 1. Worker-produced download artifacts (reachable only via the version chain) then the
      //    downloads themselves — must run before any other delete so the chain still resolves.
      await deleteDownloadsAndArtifacts();

      // 1b. Policy statements, then the owning policies.
      await deleteByIds('biohub.policy_statement', 'policy_statement_id', createdPolicyStatementIds);
      await deleteByIds('biohub.policy', 'policy_id', createdPolicyIds);

      // 2. Submission features — closure rows FK to submission_feature on both ends, so drop them first.
      if (createdSubmissionFeatureIds.length > 0) {
        // submission_feature_artifact FKs to both submission_feature and artifact — drop it before either.
        await db('biohub.submission_feature_artifact')
          .whereIn('submission_feature_id', createdSubmissionFeatureIds)
          .del();
        await db('biohub.submission_feature_closure')
          .whereIn('source_submission_feature_id', createdSubmissionFeatureIds)
          .orWhereIn('target_submission_feature_id', createdSubmissionFeatureIds)
          .del();
        await db('biohub.submission_feature').whereIn('submission_feature_id', createdSubmissionFeatureIds).del();
      }

      // 2b. Submission upload bridge rows, then uploads.
      await deleteByIds('biohub.submission_upload_status', 'submission_upload_id', createdSubmissionUploadIds);
      await deleteByIds('biohub.submission_upload', 'submission_upload_id', createdSubmissionUploadIds);
      await deleteByIds('biohub.upload', 'upload_id', createdUploadIds);

      // 2c. Artifact records tracked directly by this suite.
      await deleteByIds('biohub.artifact', 'artifact_id', createdArtifactIds);

      // 3. Submissions.
      await deleteByIds('biohub.submission', 'submission_id', createdSubmissionIds);

      // Ticket status rows, then tickets.
      if (createdTicketIds.length > 0) {
        await db('biohub.ticket_status').whereIn('ticket_id', createdTicketIds).del();
        await db('biohub.ticket').whereIn('ticket_id', createdTicketIds).del();
      }
      if (createdTeamIds.length > 0) {
        await db('biohub.team_member').whereIn('team_id', createdTeamIds).del();
        await db('biohub.team').whereIn('team_id', createdTeamIds).del();
      }

      // 4. S3 objects.
      await deleteCreatedS3Objects();
    } catch (error_) {
      console.warn('Cleanup failed:', error_);
    }

    await stopPgBoss();
    await db.destroy();
  });

  /**
   * Delete rows from a biohub table whose `column` value is in `ids`, skipping the query entirely
   * when there is nothing to delete. Centralizes the "guard then bulk-delete by id list" teardown
   * step so the after() hook stays a flat, readable sequence of FK-ordered deletes.
   */
  async function deleteByIds(table: string, column: string, ids: Array<number | string>): Promise<void> {
    if (ids.length > 0) {
      await db(table).whereIn(column, ids).del();
    }
  }

  /**
   * Delete the downloads this suite created together with the artifacts the worker produced for them.
   * Worker artifacts are reachable only through the download → download_version →
   * download_version_artifact chain (they are not tracked in createdArtifactIds), so this must run
   * before the download rows are removed or the chain can no longer be resolved.
   */
  async function deleteDownloadsAndArtifacts(): Promise<void> {
    if (createdDownloadIds.length === 0) {
      return;
    }
    const versionIds = await db('biohub.download_version')
      .whereIn('download_id', createdDownloadIds)
      .pluck('download_version_id');
    if (versionIds.length > 0) {
      // First, while the Parquet files the exports read are still there.
      await deleteVersionExports(versionIds);
      const workerArtifactIds = await db('biohub.download_version_artifact')
        .whereIn('download_version_id', versionIds)
        .pluck('artifact_id');
      await db('biohub.download_version_artifact').whereIn('download_version_id', versionIds).del();
      await deleteByIds('biohub.artifact', 'artifact_id', workerArtifactIds);
    }
    await db('biohub.download_version').whereIn('download_id', createdDownloadIds).del();
    await db('biohub.download_team').whereIn('download_id', createdDownloadIds).del();
    await db('biohub.download').whereIn('download_id', createdDownloadIds).del();
  }

  /**
   * Delete the CSV exports of the given versions. The worker queues one when a version becomes ready, so this waits
   * for them to finish first: an export still running would write rows and a zip after the cleanup.
   */
  async function deleteVersionExports(versionIds: string[]): Promise<void> {
    const groups = () => db('biohub.download_version_export_artifact_group').whereIn('download_version_id', versionIds);

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && (await groups().whereNotIn('status', ['ready', 'failed'])).length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const groupIds = await groups().pluck('download_version_export_artifact_group_id');
    const artifacts: { artifact_id: string; object_key: string }[] = await db(
      'biohub.download_version_export_artifact as dvea'
    )
      .join('biohub.artifact as a', 'a.artifact_id', 'dvea.artifact_id')
      .whereIn('dvea.download_version_export_artifact_group_id', groupIds)
      .select('a.artifact_id', 'a.object_key');
    createdS3Keys.push(...artifacts.map((artifact) => artifact.object_key));

    await deleteByIds('biohub.download_version_export_artifact', 'download_version_export_artifact_group_id', groupIds);
    await db('biohub.download_version_export').whereIn('download_version_id', versionIds).del();
    await groups().del();
    await deleteByIds(
      'biohub.artifact',
      'artifact_id',
      artifacts.map((artifact) => artifact.artifact_id)
    );
  }

  /**
   * Best-effort delete of every S3 object this suite created. A key that no longer exists is not an
   * error — the worker may already have removed it — so per-key failures are swallowed.
   */
  async function deleteCreatedS3Objects(): Promise<void> {
    for (const key of createdS3Keys) {
      try {
        await storageService.deleteFile(BucketType.MAIN, key);
      } catch {
        /* may not exist */
      }
    }
  }

  /**
   * Insert a test submission, owned by a dedicated access team, and return its ID. Both are tracked
   * for cleanup.
   *
   * @return {Promise<number>} The new submission's ID.
   */
  async function createTestSubmission(): Promise<number> {
    const [submissionTeam] = await db('biohub.team')
      .insert({
        name: `${TEST_PREFIX} submission team ${randomUUID()}`,
        description: 'Dedicated submission access team for download integration testing.',
        create_user: SYSTEM_USER_ID
      })
      .returning('team_id');
    createdTeamIds.push(submissionTeam.team_id);
    await db('biohub.team_member').insert({
      system_user_id: SYSTEM_USER_ID,
      team_id: submissionTeam.team_id,
      create_user: SYSTEM_USER_ID
    });

    const [row] = await db('biohub.submission')
      .insert({
        uuid: db.raw('gen_random_uuid()'),
        system_user_id: SYSTEM_USER_ID,
        team_id: submissionTeam.team_id,
        contributor_id: 1,
        name: `${TEST_PREFIX} Download Integration Test`,
        description: 'Test submission for download worker integration test',
        comment: 'Integration test',
        create_user: SYSTEM_USER_ID
      })
      .returning('submission_id');

    createdSubmissionIds.push(row.submission_id);
    return row.submission_id;
  }

  /**
   * Insert a test submission_feature and return its ID. Tracked for cleanup.
   */
  async function createTestFeature(
    submissionId: number,
    featureTypeName: string,
    data: Record<string, unknown>,
    parentFeatureId?: number
  ): Promise<number> {
    const featureType = await db('biohub.feature_type').where('name', featureTypeName).first();
    if (!featureType) {
      throw new Error(`Feature type '${featureTypeName}' not found in seed data`);
    }

    const dataJson = JSON.stringify(data);

    const [upload] = await db('biohub.upload')
      .insert({
        upload_status: 'completed',
        record_end_date: db.fn.now(),
        create_user: SYSTEM_USER_ID
      })
      .returning('upload_id');
    createdUploadIds.push(upload.upload_id);

    const ticketId = await getOrCreateTestTicketId(db, submissionId, upload.upload_id, SYSTEM_USER_ID);
    const [uploadTeam] = await db('biohub.team')
      .insert({
        name: `${TEST_PREFIX} upload team ${upload.upload_id}`,
        description: 'Dedicated upload access team for download integration testing.',
        create_user: SYSTEM_USER_ID
      })
      .returning('team_id');
    createdTeamIds.push(uploadTeam.team_id);
    await db('biohub.team_member').insert({
      system_user_id: SYSTEM_USER_ID,
      team_id: uploadTeam.team_id,
      create_user: SYSTEM_USER_ID
    });

    // submission_upload.blueprint_id is NOT NULL; bind the seeded default blueprint.
    const blueprint = await db('biohub.blueprint')
      .where({ is_default: true })
      .whereNull('record_end_date')
      .first('blueprint_id');

    const [bridge] = await db('biohub.submission_upload')
      .insert({
        submission_id: submissionId,
        upload_id: upload.upload_id,
        team_id: uploadTeam.team_id,
        ticket_id: ticketId,
        blueprint_id: blueprint.blueprint_id,
        create_user: SYSTEM_USER_ID
      })
      .returning('submission_upload_id');
    createdSubmissionUploadIds.push(bridge.submission_upload_id);

    const [row] = await db('biohub.submission_feature')
      .insert({
        submission_id: submissionId,
        feature_type_id: featureType.feature_type_id,
        parent_submission_feature_id: parentFeatureId ?? null,
        data: dataJson,
        data_byte_size: db.raw(`octet_length(?::jsonb::text) + 500`, [dataJson]),
        submission_upload_id: bridge.submission_upload_id,
        // The download broad-path only projects effective (published) features
        // (isSubmissionFeatureCurrent: record_effective_date <= now(), not end-dated, no successor); without this the feature
        // is treated as an unpublished draft and never appears in the export.
        record_effective_date: db.fn.now()
      })
      .returning('submission_feature_id');

    createdSubmissionFeatureIds.push(row.submission_feature_id);

    // The read-path security filter (isEffectivelySecured) fails closed on a feature with no closure
    // rows. createTestFeature skips the indexing pipeline that builds the closure, so write the reflexive
    // self-loop the recompute would produce (each feature is alone in its upload, so the self-loop IS its
    // full closure) — without it the feature reads as secured and is dropped from the download/export.
    await db('biohub.submission_feature_closure')
      .insert({
        source_submission_feature_id: row.submission_feature_id,
        target_submission_feature_id: row.submission_feature_id,
        is_ancestor: true
      })
      .onConflict(['source_submission_feature_id', 'target_submission_feature_id'])
      .ignore();

    return row.submission_feature_id;
  }

  /**
   * Create a policy-backed download, publish the job to pg-boss, and wait for completion.
   *
   * Features are resolved at pipeline time by evaluating each `policy_statement` against
   * the database. With `expression_id IS NULL` the broad path picks every current feature
   * of the named type — same selection model as the route handler.
   *
   * The worker is the single owner of artifact writes — for parquet it creates one
   * `artifact` + `download_version_artifact` pair per feature type at write-time with the
   * real checksum + byte size. No request-time stub artifacts are created here.
   */
  async function createDownloadAndProcess(
    featureTypeNames: string[],
    downloadOverrides?: Record<string, unknown>
  ): Promise<{ downloadId: number; downloadVersionId: string }> {
    // Create the owning policy (status='approved' so the row is treated as live).
    const [policy] = await db('biohub.policy')
      .insert({
        name: `${TEST_PREFIX} download policy ${Date.now()}-${randomUUID().slice(0, 8)}`,
        description: 'Integration test policy',
        status: 'approved',
        create_user: SYSTEM_USER_ID
      })
      .returning('policy_id');
    createdPolicyIds.push(policy.policy_id);

    // One ALLOW statement per feature type — the broad-path projection at write-time
    // picks every current submission_feature of the type for the policy creator's
    // visibility scope. A statement's URN is normalized into a reusable security_scope
    // (deduped by hash), which the statement references by security_scope_id — mirroring
    // the API write path (see 07_access_policy seed's ensureSecurityScope).
    for (const featureTypeName of featureTypeNames) {
      const urn = `urn:*:${featureTypeName}:*`;
      const { rows } = await db.raw(`SELECT encode(sha256(?::BYTEA), 'hex') AS hash`, [urn]);
      const scopeHash = rows[0].hash;

      let scope = await db('biohub.security_scope').where({ scope_hash: scopeHash }).first();
      if (!scope) {
        [scope] = await db('biohub.security_scope')
          .insert({
            scope_hash: scopeHash,
            urn_submission_id: '*',
            urn_feature_type: featureTypeName,
            urn_feature_id: '*'
          })
          .returning('*');
      }

      const [statement] = await db('biohub.policy_statement')
        .insert({
          policy_id: policy.policy_id,
          effect: 'allow',
          security_scope_id: scope.security_scope_id,
          create_user: SYSTEM_USER_ID
        })
        .returning('policy_statement_id');
      createdPolicyStatementIds.push(statement.policy_statement_id);
    }

    const format = (downloadOverrides?.format as string) ?? 'csv';

    const [download] = await db('biohub.download')
      .insert({
        policy_id: policy.policy_id,
        format,
        create_user: SYSTEM_USER_ID,
        ...downloadOverrides
      })
      .returning('download_id');
    createdDownloadIds.push(download.download_id);

    // The worker requires a materialized version (created at request time in production by
    // createDownloadRequest); this test bypasses the request path, so seed the version directly
    // — without it the worker throws "no materialized version". Reads resolve the most-recent
    // active version, so no stored pointer is set.
    const [version] = await db('biohub.download_version')
      .insert({ download_id: download.download_id, decision: 'approved', create_user: SYSTEM_USER_ID })
      .returning('download_version_id');

    const boss = await initPgBoss();
    await boss.createQueue('process-download');
    const jobId = await boss.send('process-download', {
      downloadVersionId: version.download_version_id
    });
    expect(jobId).to.be.a('string');

    await waitForDownloadStatus(db, download.download_id, 'ready');

    return { downloadId: download.download_id, downloadVersionId: version.download_version_id };
  }

  /**
   * Upload a buffer to S3, insert the matching artifact row, and create a `file` feature
   * whose `artifact_key` points at the uploaded object. Tracks s3 key + artifact id for cleanup.
   */
  async function seedFileFeatureWithArtifact(
    submissionId: number,
    surveyFeatureId: number,
    opts: { keyPrefix: string; bufferContent: string; filename: string }
  ): Promise<{ fileFeatureId: number; artifactSourceKey: string }> {
    const artifactSourceKey = `${TEST_PREFIX}/${opts.keyPrefix}-${Date.now()}.bin`;
    const artifactSourceBytes = Buffer.from(opts.bufferContent);
    await storageService.uploadBuffer(
      BucketType.MAIN,
      artifactSourceBytes,
      'application/octet-stream',
      artifactSourceKey
    );
    createdS3Keys.push(artifactSourceKey);

    const bucketName = process.env.OBJECT_STORE_BUCKET_NAME!;
    const [sourceArtifact] = await db('biohub.artifact')
      .insert({
        bucket: bucketName,
        object_key: artifactSourceKey,
        byte_size: artifactSourceBytes.length,
        artifact_status: 'uploaded',
        uploaded_at: new Date().toISOString(),
        format: 'tar',
        create_user: SYSTEM_USER_ID
      })
      .returning('artifact_id');
    createdArtifactIds.push(sourceArtifact.artifact_id);

    // The download hydrator resolves artifact_key from the submission_feature_artifact link
    // (joined to artifact.object_key), not from submission_feature.data — so the feature must be
    // linked to the uploaded artifact. The data.properties are kept for completeness but not read.
    const fileFeatureId = await createTestFeature(
      submissionId,
      'file',
      { properties: { artifact_key: artifactSourceKey, filename: opts.filename } },
      surveyFeatureId
    );

    await db('biohub.submission_feature_artifact').insert({
      submission_feature_id: fileFeatureId,
      artifact_id: sourceArtifact.artifact_id,
      create_user: SYSTEM_USER_ID
    });

    return { fileFeatureId, artifactSourceKey };
  }

  it('should process a parquet download job and upload per-type files to S3', async () => {
    // 1. Create test data covering all three axes:
    //    - survey: spatial (has geometry)
    //    - sample_site: spatial (has geometry)
    //    - file: non-spatial, artifact_key-bearing
    const submissionId = await createTestSubmission();

    const surveyFeatureId = await createTestFeature(submissionId, 'survey', {
      name: 'Parquet Integration Test Survey',
      start_date: '2024-01-01T00:00:00.000Z',
      end_date: '2024-12-31T00:00:00.000Z',
      geometry: { type: 'Point', coordinates: [-124.856, 54.321] }
    });

    const sampleSiteFeatureId = await createTestFeature(
      submissionId,
      'sample_site',
      {
        name: 'Parquet Test Site',
        description: 'Integration test sample site',
        geometry: { type: 'Point', coordinates: [-130.849, 56.207] }
      },
      surveyFeatureId
    );

    // Seed an S3-backed artifact + `file` feature so the Parquet file includes an
    // artifact_key column with a real round-trippable value.
    const { fileFeatureId, artifactSourceKey } = await seedFileFeatureWithArtifact(submissionId, surveyFeatureId, {
      keyPrefix: 'parquet-test-file',
      bufferContent: 'source-file-content-for-parquet-round-trip',
      filename: 'parquet-test.bin'
    });

    // Fetch the uuid for each feature for row-level assertions below
    const featureUuidRows = await db('biohub.submission_feature')
      .whereIn('submission_feature_id', [surveyFeatureId, sampleSiteFeatureId, fileFeatureId])
      .select('submission_feature_id', 'uuid');
    const uuidBySubmissionFeatureId = new Map<number, string>(
      featureUuidRows.map((r: any) => [r.submission_feature_id, r.uuid])
    );
    const surveyUuid = uuidBySubmissionFeatureId.get(surveyFeatureId)!;
    const sampleSiteUuid = uuidBySubmissionFeatureId.get(sampleSiteFeatureId)!;
    const fileUuid = uuidBySubmissionFeatureId.get(fileFeatureId)!;

    // 2. Create parquet download, publish job, and wait for completion
    // The policy projects every current feature of the named types — a single test
    // submission owns the only matching rows, so the broad path returns exactly the
    // features seeded above.
    const { downloadId, downloadVersionId } = await createDownloadAndProcess(['survey', 'sample_site', 'file'], {
      format: 'parquet'
    });
    // featureIds remain useful breadcrumbs in failure messages.
    expect(surveyFeatureId).to.be.a('number');
    expect(sampleSiteFeatureId).to.be.a('number');
    expect(fileFeatureId).to.be.a('number');

    // 3. Verify download status transitions completed (status/timing live on the
    // most-recent active version; resolved via LATERAL — no stored pointer).
    const [finalDownload] = await db('biohub.download as d')
      .joinRaw(
        `INNER JOIN LATERAL (
          SELECT status, error_message, completed_at, started_at
          FROM biohub.download_version
          WHERE download_id = d.download_id AND record_end_date IS NULL
          ORDER BY create_date DESC, download_version_id DESC
          LIMIT 1
        ) dv ON true`
      )
      .where('d.download_id', downloadId)
      .select('dv.status as download_status', 'd.format', 'dv.completed_at');
    expect(finalDownload.download_status).to.equal('ready');
    expect(finalDownload.format).to.equal('parquet');
    expect(finalDownload.completed_at).to.not.be.null;

    // 4. List S3 keys under downloads/{downloadId}/ and assert the exact key set
    const surveyKey = `downloads/${downloadId}/versions/${downloadVersionId}/survey/data.parquet`;
    const sampleSiteKey = `downloads/${downloadId}/versions/${downloadVersionId}/sample_site/data.parquet`;
    const fileKey = `downloads/${downloadId}/versions/${downloadVersionId}/file/data.parquet`;
    // Track all per-type parquet keys for cleanup (belt + suspenders alongside
    // the download_id-JOIN cleanup path in after()).
    createdS3Keys.push(surveyKey, sampleSiteKey, fileKey);

    const s3List = await storageService.listFiles(BucketType.MAIN, `downloads/${downloadId}/`);
    const s3Keys = new Set((s3List.Contents ?? []).map((o) => o.Key!));
    expect(s3Keys).to.deep.equal(new Set([surveyKey, sampleSiteKey, fileKey]));

    // 5. Row counts: exactly 3 artifact + 3 download_version_artifact rows for this download's version
    const artifactRows = await db('biohub.artifact')
      .join(
        'biohub.download_version_artifact',
        'biohub.download_version_artifact.artifact_id',
        'biohub.artifact.artifact_id'
      )
      .join(
        'biohub.download_version',
        'biohub.download_version.download_version_id',
        'biohub.download_version_artifact.download_version_id'
      )
      .where('download_version.download_id', downloadId)
      .whereNull('download_version_artifact.record_end_date')
      .select(
        'biohub.artifact.artifact_id',
        'biohub.artifact.object_key',
        'biohub.artifact.byte_size',
        'biohub.artifact.uploaded_at',
        'biohub.artifact.artifact_status',
        'biohub.artifact.checksum_sha256'
      )
      .orderBy('biohub.artifact.object_key');
    expect(artifactRows).to.have.lengthOf(3);

    const downloadArtifactRows = await db('biohub.download_version_artifact')
      .join(
        'biohub.download_version',
        'biohub.download_version.download_version_id',
        'biohub.download_version_artifact.download_version_id'
      )
      .where('download_version.download_id', downloadId)
      .whereNull('download_version_artifact.record_end_date')
      .select('download_version_artifact.*');
    expect(downloadArtifactRows).to.have.lengthOf(3);

    const artifactByKey = new Map<string, (typeof artifactRows)[number]>(
      artifactRows.map((r: any) => [r.object_key, r])
    );

    // 6. Per-file round-trip: byte_size + checksum + ParquetReader schema + rows + geo metadata
    for (const s3Key of [surveyKey, sampleSiteKey, fileKey]) {
      const row = artifactByKey.get(s3Key);
      expect(row, `artifact row for ${s3Key}`).to.not.be.undefined;

      const buffer = await downloadParquetFromS3(storageService, s3Key);

      // byte_size == downloaded length
      expect(Number(row!.byte_size)).to.equal(buffer.length);
      // uploaded metadata set
      expect(row!.uploaded_at).to.not.be.null;
      expect(row!.artifact_status).to.equal('uploaded');
      // Stored checksum matches a re-hash of the bytes we just downloaded
      const rehash = createHash('sha256').update(buffer).digest('hex');
      expect(rehash).to.equal(row!.checksum_sha256);

      // ParquetReader schema + rows
      const reader = await ParquetReader.openBuffer(buffer);
      try {
        const schema = reader.getSchema();
        const fields = schema.fields as Record<string, any>;
        expect(fields).to.have.property('uuid');
        expect(fields).to.have.property('parent_uuid');
        // uuid is required (REPEATED/OPTIONAL excluded), parent_uuid is optional.
        // @dsnp/parquetjs exposes this as `repetitionType`, not a boolean `optional`.
        expect(fields.uuid.repetitionType).to.equal('REQUIRED');
        expect(fields.parent_uuid.repetitionType).to.equal('OPTIONAL');
        expect(fields.uuid.originalType).to.equal('UTF8');
        expect(fields.parent_uuid.originalType).to.equal('UTF8');

        // Collect rows. The broad-path policy projects every current feature of
        // the type, so the file may also contain features from seed data —
        // assert this submission's feature is present rather than asserting
        // exclusivity.
        const cursor = reader.getCursor();
        const rows: any[] = [];
        let next: any;
        while ((next = await cursor.next())) {
          rows.push(next);
        }
        expect(rows.length, 'expected at least the test feature row').to.be.greaterThan(0);

        // GeoParquet metadata + row assertions per feature type. Spatial types carry
        // a `geo` key in the Parquet footer per GeoParquet 1.0; non-spatial types must not.
        const kvMetadata = (reader.metadata as any)?.key_value_metadata ?? [];
        const geoEntry = kvMetadata.find((kv: any) => kv.key === 'geo');

        const expectGeoShape = () => {
          expect(geoEntry, 'spatial type must carry geo metadata').to.exist;
          const geo = JSON.parse(geoEntry.value);
          expect(geo.version).to.equal('1.0.0');
          expect(geo.primary_column).to.equal('geometry');
          expect(geo.columns.geometry.encoding).to.equal('WKB');
          expect(geo.columns.geometry.crs.id.code).to.equal(4326);
        };

        const findRow = (expectedUuid: string): Record<string, unknown> => {
          const match = rows.find((r) => r.uuid === expectedUuid);
          expect(match, `expected a row for uuid ${expectedUuid}`).to.not.be.undefined;
          return match as Record<string, unknown>;
        };

        // Per seed data: sample_site.geometry is feature_property_type_name='spatial',
        // survey has no spatial-typed property. The `geo` footer key follows the producer's
        // spatial-column detection, so only sample_site carries it.
        if (s3Key === sampleSiteKey) {
          findRow(sampleSiteUuid);
          expectGeoShape();
        } else if (s3Key === surveyKey) {
          findRow(surveyUuid);
          expect(geoEntry, 'survey has no spatial-typed property, must NOT carry geo metadata').to.be.undefined;
        } else {
          // file (non-spatial + artifact_key) — must NOT carry geo metadata.
          const fileRow = findRow(fileUuid);
          expect(geoEntry, 'file should NOT have geo metadata').to.be.undefined;
          // artifact_key column round-trip — parquet UTF8 strings come back as Buffers
          const rawArtifactKey = fileRow.artifact_key;
          const stringified = Buffer.isBuffer(rawArtifactKey) ? rawArtifactKey.toString('utf-8') : rawArtifactKey;
          expect(stringified).to.equal(artifactSourceKey);
        }
      } finally {
        await reader.close();
      }
    }
  });

  it('should be idempotent on retry — re-running the pipeline does not create duplicate rows or S3 objects', async () => {
    // Same fixture shape as the extended parquet test: survey + sample_site + file (artifact_key).
    const submissionId = await createTestSubmission();

    const surveyFeatureId = await createTestFeature(submissionId, 'survey', {
      name: 'Parquet Retry Test Survey',
      start_date: '2024-01-01T00:00:00.000Z',
      end_date: '2024-12-31T00:00:00.000Z',
      geometry: { type: 'Point', coordinates: [-124.856, 54.321] }
    });
    const sampleSiteFeatureId = await createTestFeature(
      submissionId,
      'sample_site',
      {
        name: 'Parquet Retry Test Site',
        description: 'Retry test sample site',
        geometry: { type: 'Point', coordinates: [-130.849, 56.207] }
      },
      surveyFeatureId
    );

    const { fileFeatureId } = await seedFileFeatureWithArtifact(submissionId, surveyFeatureId, {
      keyPrefix: 'parquet-retry-file',
      bufferContent: 'retry-test-source-file-content',
      filename: 'retry.bin'
    });

    // Run 1
    // The policy projects every current feature of the named types — a single test
    // submission owns the only matching rows, so the broad path returns exactly the
    // features seeded above.
    const { downloadId, downloadVersionId } = await createDownloadAndProcess(['survey', 'sample_site', 'file'], {
      format: 'parquet'
    });
    // featureIds remain useful breadcrumbs in failure messages.
    expect(surveyFeatureId).to.be.a('number');
    expect(sampleSiteFeatureId).to.be.a('number');
    expect(fileFeatureId).to.be.a('number');

    // Track per-type S3 keys for cleanup (same set expected after both runs)
    const run1SurveyKey = `downloads/${downloadId}/versions/${downloadVersionId}/survey/data.parquet`;
    const run1SampleSiteKey = `downloads/${downloadId}/versions/${downloadVersionId}/sample_site/data.parquet`;
    const run1FileKey = `downloads/${downloadId}/versions/${downloadVersionId}/file/data.parquet`;
    createdS3Keys.push(run1SurveyKey, run1SampleSiteKey, run1FileKey);

    // Capture state after run 1
    const afterRun1 = await db('biohub.artifact')
      .join(
        'biohub.download_version_artifact',
        'biohub.download_version_artifact.artifact_id',
        'biohub.artifact.artifact_id'
      )
      .join(
        'biohub.download_version',
        'biohub.download_version.download_version_id',
        'biohub.download_version_artifact.download_version_id'
      )
      .where('download_version.download_id', downloadId)
      .whereNull('download_version_artifact.record_end_date')
      .select(
        'biohub.artifact.artifact_id',
        'biohub.artifact.object_key',
        'biohub.artifact.checksum_sha256',
        'biohub.artifact.byte_size'
      )
      .orderBy('biohub.artifact.object_key');
    expect(afterRun1).to.have.lengthOf(3);
    const run1Keys = new Set(afterRun1.map((r: any) => r.object_key));

    // Re-process the SAME version: reset it to pending (status lives on the version)
    // so the handler can legally transition pending → processing again, then re-publish
    // keyed by that version id. Resolving the most-recent version returns the one
    // created above.
    const [{ download_version_id: resetVersionId }] = await db('biohub.download_version')
      .where('download_id', downloadId)
      .orderBy('create_date', 'desc')
      .select('download_version_id');
    await db('biohub.download_version').where('download_version_id', resetVersionId).update({
      status: 'pending',
      started_at: null,
      completed_at: null,
      materialized_at: null
    });

    // Re-publish and wait
    const boss = await initPgBoss();
    await boss.send('process-download', { downloadVersionId: resetVersionId });
    await waitForDownloadStatus(db, downloadId, 'ready');

    // Capture state after run 2
    const afterRun2 = await db('biohub.artifact')
      .join(
        'biohub.download_version_artifact',
        'biohub.download_version_artifact.artifact_id',
        'biohub.artifact.artifact_id'
      )
      .join(
        'biohub.download_version',
        'biohub.download_version.download_version_id',
        'biohub.download_version_artifact.download_version_id'
      )
      .where('download_version.download_id', downloadId)
      .whereNull('download_version_artifact.record_end_date')
      .select(
        'biohub.artifact.artifact_id',
        'biohub.artifact.object_key',
        'biohub.artifact.checksum_sha256',
        'biohub.artifact.byte_size'
      )
      .orderBy('biohub.artifact.object_key');

    // Row count unchanged
    expect(afterRun2).to.have.lengthOf(3);

    // Same artifact_ids, object_keys, checksums, byte_sizes (ON CONFLICT DO NOTHING
    // + deterministic Parquet writer = identical state on retry).
    for (let i = 0; i < afterRun1.length; i++) {
      expect(afterRun2[i].artifact_id).to.equal(afterRun1[i].artifact_id);
      expect(afterRun2[i].object_key).to.equal(afterRun1[i].object_key);
      expect(afterRun2[i].checksum_sha256).to.equal(afterRun1[i].checksum_sha256);
      expect(String(afterRun2[i].byte_size)).to.equal(String(afterRun1[i].byte_size));
    }

    // S3 key set unchanged (same deterministic per-type keys, S3 overwrites). The version's CSV export is built by
    // another job and may or may not be stored yet, so it is left out.
    const s3List = await storageService.listFiles(BucketType.MAIN, `downloads/${downloadId}/`);
    const s3Keys = new Set((s3List.Contents ?? []).map((o) => o.Key!).filter((key) => !key.includes('/exports/')));
    expect(s3Keys).to.deep.equal(run1Keys);

    // Stored checksum still matches current S3 bytes
    for (const row of afterRun2) {
      const buf = await downloadParquetFromS3(storageService, row.object_key);
      const hash = createHash('sha256').update(buf).digest('hex');
      expect(hash).to.equal(row.checksum_sha256);
    }
  });

  // The version's stored feature set (download_version.feature_ids) against the files the job wrote.
  describe('download version feature set', () => {
    interface VersionFile {
      featureTypeName: string;
      featureIds: number[];
    }

    let createdFeatureIds: number[];
    let storedFeatureIds: number[] | null;
    let storedCardinality: number | null;
    let featureCount: number | null;
    let files: VersionFile[];
    let featureTypeNameByFeatureId: Map<number, string>;

    /**
     * Read every row of a Parquet file and return the feature each row is for. A row names its
     * feature by `submission_feature_id` when the file carries that column, and otherwise by `uuid`,
     * which is mapped through submission_feature.
     */
    async function readFeatureIdsFromParquet(s3Key: string): Promise<number[]> {
      const buffer = await downloadParquetFromS3(storageService, s3Key);
      const reader = await ParquetReader.openBuffer(buffer);
      const rows: Record<string, unknown>[] = [];
      try {
        const cursor = reader.getCursor();
        let next = (await cursor.next()) as Record<string, unknown> | null;
        while (next) {
          rows.push(next);
          next = (await cursor.next()) as Record<string, unknown> | null;
        }
      } finally {
        await reader.close();
      }

      if (rows.every((row) => row.submission_feature_id !== undefined && row.submission_feature_id !== null)) {
        return rows.map((row) => Number(row.submission_feature_id));
      }

      const uuids = rows.map((row) => (Buffer.isBuffer(row.uuid) ? row.uuid.toString('utf-8') : String(row.uuid)));
      const features: { submission_feature_id: number; uuid: string }[] = await db('biohub.submission_feature')
        .whereIn('uuid', uuids)
        .select('submission_feature_id', 'uuid');
      expect(features, `one feature per uuid in ${s3Key}`).to.have.lengthOf(uuids.length);

      return features.map((feature) => feature.submission_feature_id);
    }

    before(async () => {
      // A policy over two feature types, with features of both in one submission.
      const submissionId = await createTestSubmission();
      const surveyFeatureId = await createTestFeature(submissionId, 'survey', {
        name: 'Feature Set Test Survey',
        start_date: '2024-01-01T00:00:00.000Z',
        end_date: '2024-12-31T00:00:00.000Z'
      });
      const firstSampleSiteFeatureId = await createTestFeature(
        submissionId,
        'sample_site',
        { name: 'Feature Set Test Site 1', geometry: { type: 'Point', coordinates: [-124.856, 54.321] } },
        surveyFeatureId
      );
      const secondSampleSiteFeatureId = await createTestFeature(
        submissionId,
        'sample_site',
        { name: 'Feature Set Test Site 2', geometry: { type: 'Point', coordinates: [-130.849, 56.207] } },
        surveyFeatureId
      );
      createdFeatureIds = [surveyFeatureId, firstSampleSiteFeatureId, secondSampleSiteFeatureId];

      const { downloadVersionId } = await createDownloadAndProcess(['survey', 'sample_site'], { format: 'parquet' });

      const stored = await db.raw(
        `SELECT
           rb_to_array(feature_ids) AS ids,
           rb_cardinality(feature_ids)::integer AS cardinality,
           feature_count
         FROM biohub.download_version
         WHERE download_version_id = ?`,
        [downloadVersionId]
      );
      expect(stored.rows, 'download_version row').to.have.lengthOf(1);
      storedFeatureIds = stored.rows[0].ids;
      storedCardinality = stored.rows[0].cardinality;
      featureCount = stored.rows[0].feature_count;

      const artifacts: { feature_type_name: string; object_key: string }[] = await db(
        'biohub.download_version_artifact as dva'
      )
        .join('biohub.artifact as a', 'a.artifact_id', 'dva.artifact_id')
        .where('dva.download_version_id', downloadVersionId)
        .whereNull('dva.record_end_date')
        .select('dva.feature_type_name', 'a.object_key')
        .orderBy('dva.feature_type_name');
      createdS3Keys.push(...artifacts.map((artifact) => artifact.object_key));

      files = [];
      for (const artifact of artifacts) {
        files.push({
          featureTypeName: artifact.feature_type_name,
          featureIds: await readFeatureIdsFromParquet(artifact.object_key)
        });
      }

      const featureTypes: { submission_feature_id: number; name: string }[] = await db(
        'biohub.submission_feature as sf'
      )
        .join('biohub.feature_type as ft', 'ft.feature_type_id', 'sf.feature_type_id')
        .whereIn(
          'sf.submission_feature_id',
          files.flatMap((file) => file.featureIds)
        )
        .select('sf.submission_feature_id', 'ft.name');
      featureTypeNameByFeatureId = new Map(featureTypes.map((row) => [row.submission_feature_id, row.name]));

      // Fixture checks: one file per feature type of the policy, holding the features created above.
      expect(files.map((file) => file.featureTypeName)).to.deep.equal(['sample_site', 'survey']);
      expect(files[0].featureIds, 'sample_site file').to.include.members([
        firstSampleSiteFeatureId,
        secondSampleSiteFeatureId
      ]);
      expect(files[1].featureIds, 'survey file').to.include(surveyFeatureId);
    });

    const sortedAscending = (ids: number[]): number[] => [...ids].sort((a, b) => a - b);

    it('AC1 the union of the features in the version files equals the stored feature set', async () => {
      const featureIdsInFiles = files.flatMap((file) => file.featureIds);

      expect(storedFeatureIds, 'rb_to_array(download_version.feature_ids)').to.not.be.null;
      expect(sortedAscending(storedFeatureIds ?? []), 'stored set against the files').to.deep.equal(
        sortedAscending(featureIdsInFiles)
      );
      // No feature is in two files, so the union is as large as the sum of the files' rows.
      expect(new Set(featureIdsInFiles).size, 'distinct features in the files').to.equal(featureIdsInFiles.length);
      expect(storedFeatureIds, 'stored set').to.include.members(createdFeatureIds);
    });

    it('AC1 every file holds only features of its own feature type, and none outside the stored set', async () => {
      expect(storedFeatureIds, 'rb_to_array(download_version.feature_ids)').to.not.be.null;
      const storedSet = new Set(storedFeatureIds ?? []);

      for (const file of files) {
        expect(file.featureIds, `rows of the ${file.featureTypeName} file`).to.have.length.greaterThan(0);

        const outsideStoredSet = file.featureIds.filter((featureId) => !storedSet.has(featureId));
        expect(outsideStoredSet, `features of the ${file.featureTypeName} file outside the stored set`).to.deep.equal(
          []
        );

        const ofAnotherType = file.featureIds.filter(
          (featureId) => featureTypeNameByFeatureId.get(featureId) !== file.featureTypeName
        );
        expect(ofAnotherType, `features of the ${file.featureTypeName} file of another type`).to.deep.equal([]);
      }
    });

    it('AC3 feature_count equals rb_cardinality(feature_ids) and the number of features in the files', async () => {
      const featuresInFiles = files.reduce((total, file) => total + file.featureIds.length, 0);

      expect(storedCardinality, 'rb_cardinality(download_version.feature_ids)').to.not.be.null;
      expect(featureCount, 'download_version.feature_count').to.equal(storedCardinality);
      expect(featureCount, 'download_version.feature_count').to.equal(featuresInFiles);
    });
  });
});
