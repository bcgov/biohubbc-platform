import { MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS } from '../constants/martin';
import { IDBConnection } from '../database/db';
import { ExpressionTree } from '../models/expression-tree';
import type { SearchFeatureSecurityContext } from '../models/search';
import { dependencies as expressionEvaluation } from '../repositories/expression-evaluation';
import { MartinContextRepository } from '../repositories/martin-context-repository';
import { SearchFeatureRepository } from '../repositories/search-feature-repository';
import { SubmissionRepository } from '../repositories/submission-repository';
import { optimizeExpression } from '../utils/expression-optimization';
import { getLogger } from '../utils/logger';
import { getMartinConfig } from '../utils/martin-config';
import { computeMartinContextHash } from '../utils/martin-context-hash';
import { DBService } from './db-service';
import { ExpressionTreeNormalizationService } from './expression-tree-normalization-service';
import { ExpressionTreeService } from './expression-tree-service';

const defaultLog = getLogger('services/martin-context-service');

export interface MartinContextResult {
  martinContextId: string;
  /** Remaining context lifetime, seconds. */
  expiresInSeconds: number;
  /** How long the context's feature set can still serve tiles, seconds. Caps the lifetime of its token. */
  featureIdsExpiresInSeconds: number;
  /** True when the search matched secured features this caller may not see. */
  hasInaccessibleSecuredFeatures: boolean;
}

/**
 * Service for creating the server-side authorization context behind a map Martin session.
 *
 * The browser never receives anything but an opaque id. A context references the persisted search
 * expression and the caller's identity, and holds the feature set those resolve to: a roaring bitmap
 * of the features the caller may see, built in the database by the subquery that drives the search
 * list (`buildSearchFeatureIdsSubquery`), so the map and the table cannot drift apart. The tile
 * function only tests geometry rows against that set.
 *
 * The set is a snapshot. It serves tiles for at most Martin's tile cache expiry after it was built,
 * a mint rebuilds it before then, and the token minted for it expires when it does.
 */
export class MartinContextService extends DBService {
  martinContextRepository: MartinContextRepository;
  searchFeatureRepository: SearchFeatureRepository;
  submissionRepository: SubmissionRepository;
  expressionTreeService: ExpressionTreeService;
  expressionTreeNormalizationService: ExpressionTreeNormalizationService;

  constructor(connection: IDBConnection) {
    super(connection);

    this.martinContextRepository = new MartinContextRepository(connection);
    this.searchFeatureRepository = new SearchFeatureRepository(connection);
    this.submissionRepository = new SubmissionRepository(connection);
    this.expressionTreeService = new ExpressionTreeService(connection);
    this.expressionTreeNormalizationService = new ExpressionTreeNormalizationService(connection);
  }

  /**
   * Create a tile context, or reuse a live one for an identical request.
   *
   * @param {string} featureTypeName
   * @param {(ExpressionTree | undefined)} expressionTree - Omitted for an unfiltered browse-all view.
   * @param {(number | null)} systemUserId - As resolved by the search paths: null when anonymous.
   * @return {Promise<MartinContextResult>}
   * @memberof MartinContextService
   */
  async createOrReuseMartinContext(
    featureTypeName: string,
    expressionTree: ExpressionTree | undefined,
    systemUserId: number | null,
    submissionIds?: number[]
  ): Promise<MartinContextResult> {
    const { contextTtlSeconds, tokenTtlSeconds, maxLiveContexts } = getMartinConfig();

    // Resolved exactly as feature search resolves it, so an unknown feature type fails identically.
    const { feature_type_id } = await this.submissionRepository.getFeatureTypeIdByName(featureTypeName);

    // Validate once. Persistence retains the canonical normalized tree, while expression-driven
    // SQL consumes its optimized representation.
    const normalizedExpression = expressionTree
      ? await this.expressionTreeNormalizationService.normalize(expressionTree)
      : undefined;

    // Persisting (with reuse by semantic hash) is what gives the search a stable id, which keys the
    // context so identical searches share one context and its cached tiles. NULL means browse-all: no
    // filtering beyond the feature type and the caller's authorization.
    const expressionId = normalizedExpression
      ? (await this.expressionTreeService.writeNormalizedExpressionTree(normalizedExpression)).expression_id
      : null;
    const optimizedExpression = normalizedExpression ? optimizeExpression(normalizedExpression) : undefined;

    const normalizedSubmissionIds = submissionIds ? [...new Set(submissionIds)].sort((a, b) => a - b) : null;
    const contextHash = computeMartinContextHash({
      expressionId,
      featureTypeId: feature_type_id,
      systemUserId: systemUserId ?? null,
      submissionIds: normalizedSubmissionIds
    });

    await this.martinContextRepository.deleteExpiredContextsByHash(contextHash);

    // Recomputed even for a reused context: features may have been secured since it was created, and
    // this drives the "some results are hidden" notice.
    const securityContext: SearchFeatureSecurityContext =
      systemUserId == null ? { type: 'anonymous' } : { type: 'user', systemUserId };
    const hasInaccessibleSecuredFeatures =
      await this.searchFeatureRepository.hasInaccessibleSecuredFeaturesByExpressionTree(
        featureTypeName,
        optimizedExpression ?? null,
        securityContext,
        { submissionIds: normalizedSubmissionIds ?? undefined }
      );

    // The features the search list would return this caller for the same search, as one subquery the database
    // aggregates into the context's feature set.
    const featureIds = expressionEvaluation
      .buildSearchFeatureIdsSubquery(featureTypeName, optimizedExpression ?? null, systemUserId ?? null, {
        submissionIds: normalizedSubmissionIds ?? undefined
      })
      .toSQL();

    // Reuse, rebuild and creation are one statement, serialized per context hash: two identical mints
    // racing here would otherwise both find nothing and both insert, and Martin would cache one
    // search's tiles twice.
    const context = await this.martinContextRepository.ensureLiveContext(
      {
        context_hash: contextHash,
        expression_id: expressionId,
        feature_type_id,
        system_user_id: systemUserId ?? null,
        submission_ids: normalizedSubmissionIds
      },
      featureIds.sql,
      featureIds.bindings,
      tokenTtlSeconds,
      contextTtlSeconds,
      MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS
    );

    if (context.inserted) {
      // Bound the context rows a caller can force by varying a search per mint. Only a genuine
      // insert grows the table, so reuse never reaches this. Enforced by eviction rather than
      // refusal, because a global refusal hands anyone a denial of service costing one request per
      // context. Evicting the context closest to expiry puts the cost on the least useful session
      // instead, and that caller re-mints on its next refresh. The new context is passed so it can
      // never be chosen as its own victim.
      const evicted = await this.martinContextRepository.enforceLiveContextCap(
        maxLiveContexts,
        context.martin_context_id
      );

      if (evicted) {
        defaultLog.warn({
          label: 'createOrReuseMartinContext',
          message: 'live tile context cap reached; evicted the contexts closest to expiry',
          evicted,
          max_live_contexts: maxLiveContexts
        });
      }
    }

    // NOTE: log the expression id, never the expression itself.
    let message = 'reused tile context';
    if (context.inserted) {
      message = 'created tile context';
    } else if (context.rebuilt) {
      message = 'reused tile context and rebuilt its feature set';
    }

    defaultLog.info({
      label: 'createOrReuseMartinContext',
      message,
      martin_context_id: context.martin_context_id,
      expression_id: expressionId
    });

    return {
      martinContextId: context.martin_context_id,
      expiresInSeconds: context.expires_in_seconds,
      featureIdsExpiresInSeconds: context.feature_ids_expires_in_seconds,
      hasInaccessibleSecuredFeatures
    };
  }

  /**
   * Delete every expired tile context.
   *
   * @return {Promise<number>} Contexts deleted.
   * @memberof MartinContextService
   */
  async deleteExpiredMartinContexts(): Promise<number> {
    const deleted = await this.martinContextRepository.deleteExpiredContexts();

    if (deleted) {
      defaultLog.info({ label: 'deleteExpiredMartinContexts', message: 'deleted expired tile contexts', deleted });
    }

    return deleted;
  }
}
