import { ParquetWriter } from '@dsnp/parquetjs';
import { Knex } from 'knex';
import { PassThrough } from 'node:stream';
import { getKnex, IDBConnection } from '../../database/db';
import { ApiConflictError, ApiGeneralError } from '../../errors/api-error';
import { ArtifactStatusEnum } from '../../models/artifact';
import { DATETIME_DATE_SUFFIX, DATETIME_TIME_SUFFIX } from '../../models/datetime-column';
import { DownloadSource, ParquetFeatureData } from '../../models/download';
import { DownloadStatusEnum } from '../../models/download-status';
import { DataRequestReleaseGrantRecord } from '../../models/download-version';
import { PolicyEffect } from '../../models/policy-statement';
import { ActivePolicyStatementWithExpression } from '../../repositories/authorization/policy-statement-repository';
import { BaseFeatureRow, DownloadRepository } from '../../repositories/download/download-repository';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { dependencies as expressionEvaluation } from '../../repositories/expression-evaluation';
import { SubmissionFeatureRepository } from '../../repositories/submission-feature-repository';
import { CsvPropertyDefinition } from '../../utils/csv-utils';
import { buildParquetKey } from '../../utils/export-utils';
import { optimizeExpression } from '../../utils/expression-optimization';
import { getObjectStoreBucketName } from '../../utils/file-utils';
import { createHashCountStream } from '../../utils/hash-stream';
import {
  buildGeoParquetMetadata,
  buildParquetPropertiesMetadata,
  buildParquetSchema,
  featureToRow,
  PARQUET_PROPERTIES_METADATA_KEY
} from '../../utils/parquet-utils';
import { PolicyStatementService } from '../access-policy/policy-statement-service';
import { CodeService } from '../code-service';
import { DBService } from '../db-service';
import { ExpressionTreeNormalizationService } from '../expression-tree-normalization-service';
import { ExpressionTreeService } from '../expression-tree-service';
import { BucketType, ObjectStorageService } from '../object-storage/object-storage-service';
import { ArtifactService } from '../upload/artifact-service';
import {
  DownloadVersionFileFeatureSet,
  StoreDownloadVersionFeatureSetPayload,
  WriteFeatureTypeParquetPayload
} from './download-pipeline-service.interface';

/**
 * Background processing pipeline for downloads.
 *
 * Called exclusively by the pg-boss job handler (processDownloadJobHandler).
 * Handles Parquet generation, S3 upload, and status transitions during async
 * processing.
 *
 * Request-time operations (CRUD, auth, team linking) live in DownloadService.
 *
 * @export
 * @class DownloadPipelineService
 * @extends {DBService}
 */
export class DownloadPipelineService extends DBService {
  downloadRepository: DownloadRepository;
  downloadVersionRepository: DownloadVersionRepository;
  submissionFeatureRepository: SubmissionFeatureRepository;
  expressionTreeService: ExpressionTreeService;
  expressionTreeNormalizationService: ExpressionTreeNormalizationService;
  policyStatementService: PolicyStatementService;
  artifactService: ArtifactService;

  constructor(connection: IDBConnection) {
    super(connection);
    this.downloadRepository = new DownloadRepository(connection);
    this.downloadVersionRepository = new DownloadVersionRepository(connection);
    this.submissionFeatureRepository = new SubmissionFeatureRepository(connection);
    this.expressionTreeService = new ExpressionTreeService(connection);
    this.expressionTreeNormalizationService = new ExpressionTreeNormalizationService(connection);
    this.policyStatementService = new PolicyStatementService(connection);
    this.artifactService = new ArtifactService(connection);
  }

  /**
   * Validate a download status transition against an allowed current-status set.
   *
   * Pure business-rule assertion; no I/O.
   *
   * @param {string} downloadVersionId - The download version ID (for error context).
   * @param {DownloadStatusEnum} currentStatus - The version's current status.
   * @param {DownloadStatusEnum} nextStatus - The status being transitioned to.
   * @param {DownloadStatusEnum[]} allowedCurrentStatuses - Statuses from which `nextStatus` is reachable.
   * @return {void}
   * @throws {ApiConflictError} if `currentStatus` is not in `allowedCurrentStatuses`.
   * @memberof DownloadPipelineService
   */
  private assertDownloadStatusTransition(
    downloadVersionId: string,
    currentStatus: DownloadStatusEnum,
    nextStatus: DownloadStatusEnum,
    allowedCurrentStatuses: DownloadStatusEnum[]
  ): void {
    if (!allowedCurrentStatuses.includes(currentStatus)) {
      throw new ApiConflictError('Invalid download status transition', [
        'DownloadPipelineService->transitionDownloadVersionStatus',
        { downloadVersionId, currentStatus, nextStatus, allowedCurrentStatuses }
      ]);
    }
  }

  /**
   * Transition a download version from one of `allowedCurrentStatuses` to `nextStatus`.
   *
   * The version IS the unit of materialization, and the materialization lifecycle
   * (status, timing, error) lives on `download_version` — so the transition reads the
   * version's current status and writes the new status back onto the version directly.
   * The state machine lives in the service; the repository stays a thin CRUD wrapper.
   * Illegal transitions (including retries of already-terminal jobs) throw
   * `ApiConflictError` and bubble up to the pg-boss DLQ.
   *
   * @param {string} downloadVersionId - The download version ID.
   * @param {DownloadStatusEnum} nextStatus - Target status.
   * @param {DownloadStatusEnum[]} allowedCurrentStatuses - Statuses from which `nextStatus` is reachable.
   * @param {{ error?: string; featureCount?: number }} [metadata] - Optional transition metadata: `error`
   *   is used for FAILED transitions; `featureCount` (the total features materialized into the version's
   *   artifacts) is only ever passed on the READY transition.
   * @return {Promise<void>}
   * @throws {ApiNotFoundError} if the download version does not exist.
   * @throws {ApiConflictError} if the current status is not in `allowedCurrentStatuses`.
   * @memberof DownloadPipelineService
   */
  async transitionDownloadVersionStatus(
    downloadVersionId: string,
    nextStatus: DownloadStatusEnum,
    allowedCurrentStatuses: DownloadStatusEnum[],
    metadata?: { error?: string; featureCount?: number }
  ): Promise<void> {
    const version = await this.downloadVersionRepository.getDownloadVersion(downloadVersionId);

    this.assertDownloadStatusTransition(
      downloadVersionId,
      version.status as DownloadStatusEnum,
      nextStatus,
      allowedCurrentStatuses
    );

    const now = new Date().toISOString();
    const updateFields: {
      started_at?: string;
      completed_at?: string;
      materialized_at?: string;
      error_message?: string;
      feature_count?: number;
    } = {};
    if (nextStatus === DownloadStatusEnum.PROCESSING) {
      updateFields.started_at = now;
    }
    if (nextStatus === DownloadStatusEnum.READY || nextStatus === DownloadStatusEnum.FAILED) {
      updateFields.completed_at = now;
    }
    // materialized_at is the data watermark — when this version's snapshot was captured.
    if (nextStatus === DownloadStatusEnum.READY) {
      updateFields.materialized_at = now;
    }
    if (metadata?.error !== undefined) {
      updateFields.error_message = metadata.error;
    }
    // Strict undefined check — a legitimate count of 0 (empty policy scope) must
    // still be persisted; a truthiness guard would silently drop it.
    if (metadata?.featureCount !== undefined) {
      updateFields.feature_count = metadata.featureCount;
    }

    await this.downloadVersionRepository.updateDownloadVersionStatus(downloadVersionId, nextStatus, updateFields);
  }

  /**
   * Resolve the per-feature-type schema and the active policy statements that drive
   * a Parquet download.
   *
   * The download's policy is the single source of truth for both the list of feature
   * types to export and which features of each type are selected: a statement selects
   * the features its URN covers, filtered by its expression tree when it has one.
   * Returning the effective statements alongside the schema lookup keeps the caller to a
   * single fetch — the statements are handed to `storeDownloadVersionFeatureSet`, which
   * resolves the version's feature set from them once.
   *
   * A statement over any feature type that names one feature (`urn:*:*:<id>`) is given that
   * feature's type first, so it is evaluated for that type only, not for every feature type.
   *
   * `featureTypes` is the distinct feature types of the effective statements, in
   * `urn_feature_type` ASC order, so the downstream loop produces a stable, alphabetic
   * sequence of Parquet files. A feature type can have several statements.
   *
   * @param {DownloadSource} source - The download source (policy_id + requested_by).
   * @return {Promise<{ schemaLookup: Map<string, CsvPropertyDefinition[]>; featureTypes: string[]; statements: ActivePolicyStatementWithExpression[] }>}
   * @memberof DownloadPipelineService
   */
  async resolveParquetSchema(source: DownloadSource): Promise<{
    schemaLookup: Map<string, CsvPropertyDefinition[]>;
    featureTypes: string[];
    statements: ActivePolicyStatementWithExpression[];
  }> {
    const schemaLookup = await this.buildSchemaLookup();
    const policyStatements = await this.policyStatementService.getActiveStatementsWithExpressionByPolicyId(
      source.policy_id
    );
    const statements = await this.resolveSingleFeatureTypes(policyStatements);
    const expandedStatements = resolveEffectiveDownloadStatements(statements, Array.from(schemaLookup.keys()));
    const featureTypes = Array.from(new Set(expandedStatements.map((statement) => statement.urn_feature_type)));
    return { schemaLookup, featureTypes, statements: expandedStatements };
  }

  /**
   * Build the query that selects every feature a download contains, across all of its
   * effective statements.
   *
   * Each statement selects the features of its feature type that its URN covers: every
   * submission's, or one submission's when `urn_submission_id` is an id; and every feature,
   * or the one feature when `urn_feature_id` is an id. When `expression_id` is set, the
   * expression tree narrows them; when null, all of them are selected. An id part is cast to an integer in
   * the query, as the `security_scope` URN validation trigger cast it when the statement was
   * saved. In every branch a feature is kept only when it is current and has a closure
   * self-loop.
   *
   * Without a grant, a feature must also pass the security filter for `source.requested_by` —
   * visibility is judged against the requesting user's authorization scope, not the audit
   * `create_user` or the worker's own connection grants. With a data request's release grant no
   * access filter is applied for `requested_by`: the query selects everything the policy selects.
   * The grant comes from `DownloadVersionRepository.findDataRequestReleaseGrant`; the store reads it
   * for the version it builds, so no caller decides the filter.
   *
   * The per-statement subqueries are combined with UNION ALL. Several statements can select
   * the same feature (two statements of one feature type, for example), so the query can
   * return an id more than once. The ids are aggregated into the version's stored bitmap
   * (`rb_build_agg` in `DownloadVersionRepository.updateDownloadVersionFeatureIds`), which
   * holds each feature once, so no de-duplication pass is made over the ids here.
   *
   * Returns the SQL and bindings, never the knex builder: a builder is thenable, so
   * returning one from an async method would execute it. The SQL is in knex's placeholder
   * form (`?`, with a literal question mark escaped as `\?`), so a repository can embed it
   * in a `knex.raw` statement and run it through the connection's validated `knex` path.
   *
   * @param {DownloadSource} source - The download source (policy_id + requested_by).
   * @param {ActivePolicyStatementWithExpression[]} statements - The effective statements, each with a
   *   concrete feature type.
   * @param {(DataRequestReleaseGrantRecord | null)} grant - The version's data request release grant, or
   *   null to filter for `source.requested_by`.
   * @return {Promise<{ sql: string; bindings: readonly Knex.Value[] } | null>} The feature-id query
   *   with `?` placeholders, or null when there are no statements.
   * @memberof DownloadPipelineService
   */
  async buildDownloadFeatureIdsQuery(
    source: DownloadSource,
    statements: ActivePolicyStatementWithExpression[],
    grant: DataRequestReleaseGrantRecord | null
  ): Promise<{ sql: string; bindings: readonly Knex.Value[] } | null> {
    // An undefined user means no access filter: the feature subqueries then select every current
    // feature the statement selects. Only a data request release grant gets it.
    const securityFilterUserId = grant === null ? source.requested_by : undefined;

    const statementSubqueries: Knex.QueryBuilder[] = [];
    for (const statement of statements) {
      const featureTypeName = statement.urn_feature_type;
      const submissionId = parseUrnIdPart(statement.urn_submission_id);
      const submissionFeatureId = parseUrnIdPart(statement.urn_feature_id);

      if (statement.expression_id === null) {
        statementSubqueries.push(
          expressionEvaluation.buildUrnFeatureTypeSubquery(
            featureTypeName,
            { submissionId, submissionFeatureId },
            securityFilterUserId
          )
        );
        continue;
      }

      // The expression evaluator consumes the optimized internal tree shape.
      // `readExpressionTree` returns the public API tree, so validate and optimize
      // through the same stages used by search before generating SQL.
      const expressionTree = await this.expressionTreeService.readExpressionTree(statement.expression_id);
      const normalizedExpression = await this.expressionTreeNormalizationService.normalize(expressionTree);
      const optimizedExpression = optimizeExpression(normalizedExpression);
      statementSubqueries.push(
        expressionEvaluation.buildUrnExpressionTreeFeatureIdsSubquery(
          featureTypeName,
          optimizedExpression,
          { submissionId, submissionFeatureId },
          securityFilterUserId
        )
      );
    }

    if (statementSubqueries.length === 0) {
      return null;
    }

    const query =
      statementSubqueries.length === 1 ? statementSubqueries[0] : getKnex().unionAll(statementSubqueries, true);
    const { sql, bindings } = query.toSQL();

    return { sql, bindings };
  }

  /**
   * Resolve a download version's feature set and store it on the version, once.
   *
   * The set is built and stored in one SQL statement, so no feature id crosses into
   * Node. It is written only while the version has no stored set: on a retry (or a second
   * worker on the same version) nothing is written and the size of the set stored by the
   * first attempt is returned, so every attempt writes its files from the same set.
   *
   * A data request's release (a version on a ticket, of a download an active data request owns) is
   * stored over everything its policy selects, with no access filter for `source.requested_by`: a
   * system admin reviews it on the ticket before anyone can download it, and can approve it only
   * once this build is ready. Every other version, ticketed or not, holds only what
   * `source.requested_by` may access.
   *
   * @param {StoreDownloadVersionFeatureSetPayload} payload
   * @param {string} payload.downloadVersionId - The download version to store the set on.
   * @param {DownloadSource} payload.source - The download source (policy_id + requested_by).
   * @param {ActivePolicyStatementWithExpression[]} payload.statements - The effective statements, each with a
   *   concrete feature type.
   * @return {Promise<number>} The number of features in the version's stored set.
   * @throws {ApiGeneralError} if the version has no stored set after the store.
   * @memberof DownloadPipelineService
   */
  async storeDownloadVersionFeatureSet(payload: StoreDownloadVersionFeatureSetPayload): Promise<number> {
    const { downloadVersionId, source, statements } = payload;

    const grant = await this.downloadVersionRepository.findDataRequestReleaseGrant(downloadVersionId);

    const featureIdsQuery = await this.buildDownloadFeatureIdsQuery(source, statements, grant);

    await this.downloadVersionRepository.updateDownloadVersionFeatureIds(
      downloadVersionId,
      featureIdsQuery?.sql ?? null,
      featureIdsQuery?.bindings ?? []
    );

    const featureSetSize = await this.downloadVersionRepository.findDownloadVersionFeatureSetSize(downloadVersionId);

    if (featureSetSize === null) {
      throw new ApiGeneralError('Download version has no stored feature set', [
        'DownloadPipelineService->storeDownloadVersionFeatureSet',
        { downloadVersionId }
      ]);
    }

    return featureSetSize;
  }

  /**
   * List the Parquet files a download version gets, each with the features it holds.
   *
   * One entry per feature type, ordered by name: the de-duplicated union of `featureTypeNames`
   * (the feature types of the statements resolved on this attempt) and the feature types present
   * in the version's stored set. Statements are re-read on every attempt, so a retry can resolve
   * fewer of them than the attempt that stored the set; every feature in the set must still land
   * in a file. A type with a statement and no features still gets its (empty) file, with null
   * `featureIds` and a `featureCount` of 0.
   *
   * The stored set is split by feature type here, in one pass, so no file's write has to walk the
   * whole set to find its own features. The same pass counts each type's features.
   *
   * @param {string} downloadVersionId - The download version whose stored feature set is read.
   * @param {string[]} featureTypeNames - The feature types of the resolved statements.
   * @return {Promise<DownloadVersionFileFeatureSet[]>} One entry per feature type, ordered by name.
   * @memberof DownloadPipelineService
   */
  async listDownloadVersionFileFeatureSets(
    downloadVersionId: string,
    featureTypeNames: string[]
  ): Promise<DownloadVersionFileFeatureSet[]> {
    const storedFeatureTypeSets = await this.downloadVersionRepository.listDownloadVersionFeatureIdsByType(
      downloadVersionId
    );

    const storedSetByFeatureTypeName = new Map(storedFeatureTypeSets.map((row) => [row.name, row]));

    return Array.from(new Set([...featureTypeNames, ...storedSetByFeatureTypeName.keys()]))
      .sort((a, b) => a.localeCompare(b))
      .map((featureTypeName) => {
        const storedSet = storedSetByFeatureTypeName.get(featureTypeName);

        return {
          featureTypeName,
          featureIds: storedSet?.feature_ids ?? null,
          featureCount: storedSet?.feature_count ?? 0
        };
      });
  }

  /**
   * Stream a single feature type to a Parquet file on S3, recording the artifact
   * with authoritative checksum and byte size.
   *
   * The S3 key is deterministic: `downloads/{downloadId}/versions/{downloadVersionId}/{featureTypeName}/data.parquet`.
   * Retries overwrite the same key — S3 is idempotent on overwrites, and the
   * artifact / download_artifact inserts are idempotent on unique keys. A retried
   * feature type converges to the same DB + S3 state as a first-time success.
   *
   * Pipeline: cursor → hydrateFeatureBatch → featureToRow → writer → passThrough →
   * hash-count transform → S3 multipart upload. The hash transform captures
   * sha256Hex + byteCount from the exact bytes uploaded; hashing after the fact
   * would require re-downloading the S3 object.
   *
   * Writes the artifact row (`format='parquet'`, `artifact_status='uploaded'`, real
   * checksum + byte_size + uploaded_at) and the download_version_artifact link inside
   * the caller's transaction — the worker wraps each feature type in its own
   * `withConnection`, so a mid-job retry replays the whole per-type transaction. The
   * artifact is linked to `downloadVersionId` (the download's materialized version),
   * not the download directly, so the export pipeline can rediscover the version's
   * Parquet files.
   *
   * Code and taxon properties arrive pre-resolved from the cursor JOIN. Parquet
   * files are standalone — GIS consumers have no database access.
   *
   * Zero disk usage: streams through PassThrough → hash → S3 multipart upload.
   *
   * The rows come from the version's stored feature set (`download_version.feature_ids`),
   * which `storeDownloadVersionFeatureSet` resolved once for the whole version and
   * `listDownloadVersionFileFeatureSets` split by feature type. Nothing is evaluated here:
   * the policy expression, the current and closure rules and the security filter for
   * `requested_by` were all applied when the set was stored, so every file of the version
   * is cut from the same set.
   *
   * @param {WriteFeatureTypeParquetPayload} payload
   * @param {string} payload.downloadId - The download ID.
   * @param {string} payload.downloadVersionId - The download's materialized version; the produced
   *   artifact is linked to it.
   * @param {CsvPropertyDefinition[]} payload.properties - Schema property definitions for this feature type.
   * @param {string} payload.featureTypeName - The feature type to stream.
   * @param {(Buffer | null)} payload.featureIds - The feature type's part of the version's stored feature
   *   set, the source of the rows; null writes an empty file.
   * @param {number} payload.featureCount - The number of features in that part (0 for an empty
   *   file), stored on the artifact link as the file's feature count.
   * @return {Promise<void>}
   * @memberof DownloadPipelineService
   */
  async writeFeatureTypeParquet(payload: WriteFeatureTypeParquetPayload): Promise<void> {
    const { downloadId, downloadVersionId, properties, featureTypeName, featureIds, featureCount } = payload;

    const spatialColumns = properties
      .filter((p) => p.feature_property_type_name === 'spatial')
      .map((p) => p.feature_property_name);
    const schema = buildParquetSchema(properties);
    const s3Key = buildParquetKey(downloadId, downloadVersionId, featureTypeName);

    // Set up the cursor BEFORE starting the S3 multipart upload. Building the cursor
    // descriptor is cheap and side-effect-free until the stream is iterated.
    const cursor = this.downloadRepository.streamFeatureBaseByFeatureIds(downloadId, featureTypeName, featureIds);

    // Pipeline: Parquet writer → passThrough → hash+count transform → S3 multipart upload.
    //
    // Wrapped so a partial failure does not leak the multipart upload or leave the
    // PassThrough → hashCountTransform pipe alive holding worker memory. On failure:
    // destroy the input stream (which cascades into an Upload abort), then await +
    // swallow the now-rejected uploadPromise so the original error surfaces
    // unobscured. Without this, a thrown `appendRow`/`hydrateFeatureBatch` (or any
    // earlier set-up failure inside this block) returns control to the caller before
    // S3 sees end-of-stream and the multipart upload either hangs until network
    // timeout or surfaces as an unhandled rejection.
    const passThrough = new PassThrough();
    const { transform: hashCountTransform, getResult } = createHashCountStream();
    passThrough.pipe(hashCountTransform);

    const objectStorageService = new ObjectStorageService();
    const uploadPromise = objectStorageService.uploadStream(
      BucketType.MAIN,
      hashCountTransform,
      'application/octet-stream',
      s3Key
    );

    let streamingSucceeded = false;
    try {
      // PassThrough implements write()/end() but @dsnp/parquetjs types expect
      // fs.WriteStream. The runtime only calls write() and end() — safe to cast.
      const writer = await ParquetWriter.openStream(schema, passThrough as any);

      // GeoParquet 1.0 metadata must be attached via setMetadata(), not the openStream
      // options bag: @dsnp/parquetjs silently discards `opts.metadata` — the writer
      // constructor initializes `userMetadata = {}` without reading the option (see
      // node_modules/@dsnp/parquetjs/dist/lib/writer.js:107). setMetadata() writes to
      // userMetadata, which is emitted to the footer on close(). Without this call,
      // GeoParquet-aware readers (DuckDB spatial, GeoPandas, ogr2ogr) cannot detect
      // the geometry column, CRS, or WKB encoding.
      if (spatialColumns.length > 0) {
        writer.setMetadata('geo', buildGeoParquetMetadata(spatialColumns));
      }

      // The file describes itself: the export reads column names and types from this entry, so
      // a later change to the property catalogue cannot alter how this file is exported.
      writer.setMetadata(PARQUET_PROPERTIES_METADATA_KEY, buildParquetPropertiesMetadata(properties));

      // Stream: cursor → hydrate typed properties → convert to Parquet row → write.
      for await (const baseBatch of cursor) {
        const hydrated = await this.hydrateFeatureBatch(baseBatch, properties);
        for (const feature of hydrated) {
          await writer.appendRow(featureToRow(feature, properties));
        }
      }

      await writer.close();
      await uploadPromise;
      streamingSucceeded = true;
    } finally {
      if (!streamingSucceeded) {
        // The upload consumer sees abort via the rejected uploadPromise. The
        // source PassThrough has no other consumer, so its `error` event would
        // otherwise go uncaught and crash the worker — register a no-op
        // listener before tearing down. Same for the upload promise itself: it
        // will eventually settle (reject) and we don't want an unhandled
        // rejection if we move on without awaiting.
        passThrough.on('error', () => undefined);
        uploadPromise.catch(() => undefined);
        passThrough.destroy(new Error(`writeFeatureTypeParquet aborted for ${downloadId}/${featureTypeName}`));

        // Bounded wait for the upload to abort cleanly — gives the AWS SDK a
        // chance to settle so the surrounding transaction can rollback against
        // a clean connection. Some implementations (real S3 multipart uploads
        // mid-buffer) do not promptly observe the source destroy; we cap the
        // wait so a sticky upload can't deadlock the worker. The original error
        // from the try block surfaces immediately when the race resolves.
        const abortDeadlineMs = 5000;
        await Promise.race([
          uploadPromise.then(
            () => undefined,
            () => undefined
          ),
          new Promise<void>((resolve) => setTimeout(resolve, abortDeadlineMs))
        ]);
      }
    }

    const { sha256Hex, byteCount } = getResult();

    // Record the artifact with the bytes we just uploaded. insertArtifact is
    // idempotent on (bucket, object_key) — on retry it returns the existing
    // artifact_id rather than inserting a duplicate.
    const { artifact_id } = await this.artifactService.insertArtifact({
      bucket: getObjectStoreBucketName(),
      object_key: s3Key,
      byte_size: byteCount,
      artifact_status: ArtifactStatusEnum.UPLOADED,
      checksum_sha256: sha256Hex,
      uploaded_at: new Date().toISOString(),
      format: 'parquet'
    });

    await this.downloadVersionRepository.createDownloadVersionArtifact(
      downloadVersionId,
      artifact_id,
      featureTypeName,
      featureCount
    );
  }

  /**
   * Hydrate a batch of base feature rows with typed property values.
   *
   * Fetches values from typed `submission_feature_property_*` tables via the
   * repository, then assembles them into `ParquetFeatureData` records.
   *
   * Properties without indexed storage are emitted as null. The hydrator must
   * not read `submission_feature.data`; that JSONB is pre-indexing input and
   * can differ from the canonical indexed values.
   *
   * @param {BaseFeatureRow[]} baseBatch - Base feature rows from a cursor stream.
   * @param {CsvPropertyDefinition[]} properties - Schema property definitions.
   * @return {Promise<ParquetFeatureData[]>}
   * @memberof DownloadPipelineService
   */
  async hydrateFeatureBatch(
    baseBatch: BaseFeatureRow[],
    properties: CsvPropertyDefinition[]
  ): Promise<ParquetFeatureData[]> {
    const unsupportedPropertyTypes = new Set(['array', 'object']);

    // Determine which typed tables need querying
    const typedPropertyTypes = [
      ...new Set(properties.map((p) => p.feature_property_type_name).filter((t) => !unsupportedPropertyTypes.has(t)))
    ];

    const submissionFeatureIds = baseBatch.map((row) => row.submission_feature_id);

    // Fetch raw typed rows from the repository
    const typedRows =
      typedPropertyTypes.length > 0
        ? await this.downloadRepository.fetchTypedPropertyRows(submissionFeatureIds, typedPropertyTypes)
        : [];

    // Build property map: submission_feature_id → { propName: value }
    const propertyMap = new Map<number, Record<string, any>>();
    for (const row of typedRows) {
      if (!propertyMap.has(row.submission_feature_id)) {
        propertyMap.set(row.submission_feature_id, {});
      }
      propertyMap.get(row.submission_feature_id)![row.name] = row.value;
    }

    // Assemble ParquetFeatureData for each base row
    return baseBatch.map((baseRow) => {
      const typedProps = propertyMap.get(baseRow.submission_feature_id) ?? {};
      const data: Record<string, any> = {};

      for (const prop of properties) {
        const propName = prop.feature_property_name;

        if (unsupportedPropertyTypes.has(prop.feature_property_type_name)) {
          data[propName] = null;
        } else if (prop.feature_property_type_name === 'datetime') {
          // `datetime` properties are projected as two synthetic rows by
          // `fetchTypedPropertyRows` with suffixed `name` values
          // (`<prop>_date`, `<prop>_time`). The hydrator mirrors that
          // expansion: each datetime property writes two `data` keys, one or
          // both of which may be null for partial-component rows. Suffix
          // constants live in `models/datetime-column.ts`; the SQL projection
          // uses the same constants — drift silently nulls cells.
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
   * Give each statement over any feature type that names one feature (`urn:*:*:<id>`) that
   * feature's type, so it is not expanded to every feature type. Every other statement is
   * returned as is.
   *
   * A feature's type never changes, so the statement selects what it selected before. A statement
   * whose feature no longer exists selects nothing and is dropped. One read per such statement,
   * which is expected to be uncommon.
   *
   * @private
   * @param {ActivePolicyStatementWithExpression[]} statements - Active policy statements.
   * @return {Promise<ActivePolicyStatementWithExpression[]>} The statements, in the order given.
   * @memberof DownloadPipelineService
   */
  private async resolveSingleFeatureTypes(
    statements: ActivePolicyStatementWithExpression[]
  ): Promise<ActivePolicyStatementWithExpression[]> {
    const resolved: ActivePolicyStatementWithExpression[] = [];

    for (const statement of statements) {
      if (statement.urn_feature_type !== '*' || statement.urn_feature_id === '*') {
        resolved.push(statement);
        continue;
      }

      const featureType = await this.submissionFeatureRepository.findSubmissionFeatureTypeName(
        statement.urn_feature_id
      );

      if (featureType) {
        resolved.push({ ...statement, urn_feature_type: featureType.feature_type_name });
      }
    }

    return resolved;
  }

  /**
   * Build a lookup map from feature type name to property definitions.
   *
   * The definitions are every property ever assigned to the feature type under any Blueprint, so the
   * Parquet schema describes every value a feature of the type can carry, whatever Blueprint it was
   * uploaded under and whether or not its assignment has since been retired.
   */
  private async buildSchemaLookup(): Promise<Map<string, CsvPropertyDefinition[]>> {
    const codeService = new CodeService(this.connection);
    const allFeatureTypeCodes = await codeService.getFeatureTypeProperties();

    const lookup = new Map<string, CsvPropertyDefinition[]>();
    for (const ftCode of allFeatureTypeCodes) {
      lookup.set(
        ftCode.feature_type.name,
        ftCode.properties.map((p) => ({
          feature_property_name: p.name,
          feature_property_type_name: p.type_name
        }))
      );
    }
    return lookup;
  }
}

/**
 * Read the submission or feature part of a policy statement's URN as the id it limits the statement to.
 *
 * A part other than `*` is the text of an existing submission or feature id: the `security_scope` URN
 * validation trigger refuses any other value when the statement's scope is stored. The text is passed on as
 * stored and cast to an integer in the query, as the trigger casts it.
 *
 * @param {string} urnIdPart - The URN part: `*`, or the text of an id.
 * @return {string | null} `null` for `*` (no limit), otherwise the id's text.
 */
function parseUrnIdPart(urnIdPart: string): string | null {
  return urnIdPart === '*' ? null : urnIdPart;
}

/**
 * Whether an ALLOW statement selects every feature of its feature type: its URN names no submission and no
 * feature, and it has no expression.
 *
 * @param {ActivePolicyStatementWithExpression} statement - An ALLOW statement.
 * @return {boolean} True when no other statement can add a feature of the same feature type.
 */
function isWholeFeatureTypeStatement(statement: ActivePolicyStatementWithExpression): boolean {
  return statement.urn_submission_id === '*' && statement.urn_feature_id === '*' && statement.expression_id === null;
}

/**
 * Resolve the effective download-driving statements for a policy.
 *
 * Download materialization only exports ALLOW scopes. An unfiltered ALLOW
 * statement over `urn:*:*:*` dominates every other ALLOW statement because it
 * already covers every materialized feature type. Any other wildcard ALLOW
 * does not dominate: for example, `*:*:* WHERE species = moose` must still be
 * combined with `*:telemetry:* WHERE description contains cow`, because the
 * two statements describe different result sets. Such a statement is expanded
 * to one statement per feature type, keeping its submission part, feature part
 * and expression.
 *
 * Statements are merged only when their whole URN and their expression match:
 * a repeat is returned once. Within one feature type, an unfiltered statement
 * over `urn:*:<type>:*` covers the whole type, so it is returned alone for
 * that type. Otherwise a feature type keeps every statement that selects part
 * of it, and the download holds the union of what they select.
 *
 * @param {ActivePolicyStatementWithExpression[]} statements - Active policy statements with optional expression ids.
 * @param {string[]} featureTypes - Materialized feature type names available for wildcard expansion.
 * @return {ActivePolicyStatementWithExpression[]} Effective statements, each with a concrete feature type, ordered
 *   by feature type name and then in the order given.
 */
export function resolveEffectiveDownloadStatements(
  statements: ActivePolicyStatementWithExpression[],
  featureTypes: string[]
): ActivePolicyStatementWithExpression[] {
  const allowStatements = statements.filter((statement) => statement.effect === PolicyEffect.ALLOW);
  const sortedFeatureTypes = [...featureTypes].sort((a, b) => a.localeCompare(b));
  const broadWildcardAllow = allowStatements.find(
    (statement) => statement.urn_feature_type === '*' && isWholeFeatureTypeStatement(statement)
  );

  // This is the only global short-circuit: an unfiltered ALLOW over `*:*:*`
  // already grants every materialized feature type in full, so no narrower
  // statement can add rows to the download.
  if (broadWildcardAllow !== undefined) {
    return sortedFeatureTypes.map((featureType) => ({
      ...broadWildcardAllow,
      urn_feature_type: featureType
    }));
  }

  const statementsByFeatureType = new Map<string, ActivePolicyStatementWithExpression[]>();
  const seenStatementKeys = new Set<string>();
  for (const statement of allowStatements) {
    // A wildcard ALLOW that is filtered, or limited to a submission or a
    // feature, is not a short-circuit. It must be evaluated for each
    // materialized feature type, beside any concrete statements for that
    // same feature type.
    const concreteStatements =
      statement.urn_feature_type === '*'
        ? sortedFeatureTypes.map((featureType) => ({ ...statement, urn_feature_type: featureType }))
        : [statement];

    for (const concreteStatement of concreteStatements) {
      // Two statements with the same URN and expression select the same
      // features: keep the first.
      const statementKey = [
        concreteStatement.urn_submission_id,
        concreteStatement.urn_feature_type,
        concreteStatement.urn_feature_id,
        concreteStatement.expression_id
      ].join(':');
      if (seenStatementKeys.has(statementKey)) {
        continue;
      }
      seenStatementKeys.add(statementKey);

      const featureStatements = statementsByFeatureType.get(concreteStatement.urn_feature_type) ?? [];
      featureStatements.push(concreteStatement);
      statementsByFeatureType.set(concreteStatement.urn_feature_type, featureStatements);
    }
  }

  return Array.from(statementsByFeatureType.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([, featureStatements]) => {
      // Within a single feature type, an unfiltered ALLOW over every
      // submission and feature covers all rows for that type, so the other
      // statements cannot add anything.
      const wholeFeatureTypeAllow = featureStatements.find(isWholeFeatureTypeStatement);

      return wholeFeatureTypeAllow === undefined ? featureStatements : [wholeFeatureTypeAllow];
    });
}
