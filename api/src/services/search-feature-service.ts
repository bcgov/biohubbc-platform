import { ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT } from '../constants/security';
import { IDBConnection } from '../database/db';
import { ExpressionTree } from '../models/expression-tree';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { SearchFeatureProperty } from '../models/feature-property';
import {
  SearchFeatureFilters,
  SearchFeaturePage,
  SearchFeatureSecurityContext,
  SubmissionUploadFeatureSearchFilters
} from '../models/search';
import {
  SubmissionUploadFeatureTypeFilters,
  SubmissionUploadFeatureTypesResponse,
  SubmissionUploadScope
} from '../models/submission-upload';
import { SearchFeatureRepository } from '../repositories/search-feature-repository';
import { SubmissionRepository } from '../repositories/submission-repository';
import { optimizeExpression } from '../utils/expression-optimization';
import { getLogger } from '../utils/logger';
import {
  ensureCompleteCursorPaginationOptions,
  makePaginationResponse,
  makeSearchFeatureCursorPage
} from '../utils/pagination';
import { ApiCursorPaginationOptions, ApiCursorPaginationResults, ApiPaginationOptions } from '../zod-schema/pagination';
import { DBService } from './db-service';
import { ExpressionTreeNormalizationService } from './expression-tree-normalization-service';
import { FeaturePropertyService } from './feature-property-service';
import { SearchFeatureResultWithRelevancy } from './search-feature-service.interface';
import { SubmissionUploadService } from './upload/submission-upload-service';

const defaultLog = getLogger('services/search-feature-service');

/**
 * Service for searching features with multiple filter types.
 * Delegates to SearchFeatureRepository for all database operations.
 */
export class SearchFeatureService extends DBService {
  searchFeatureRepository: SearchFeatureRepository;
  submissionUploadService: SubmissionUploadService;
  featurePropertyService: FeaturePropertyService;
  expressionTreeNormalizationService: ExpressionTreeNormalizationService;

  /**
   * Initializes the SearchFeatureService with a database connection.
   *
   * @param {IDBConnection} connection - Database connection instance
   */
  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionUploadService = new SubmissionUploadService(connection);
    this.featurePropertyService = new FeaturePropertyService(connection);
    this.searchFeatureRepository = new SearchFeatureRepository(connection);
    this.expressionTreeNormalizationService = new ExpressionTreeNormalizationService(connection);
  }

  /**
   * Retrieve a bounded page of the feature types stored in an upload across its complete lifecycle, after checking
   * ownership.
   *
   * @param {SubmissionUploadScope} scope Submission and upload ownership boundary.
   * @param {SubmissionUploadFeatureTypeFilters} filters Reconciliation outcome to count.
   * @param {ApiPaginationOptions} pagination Validated pagination and sorting options.
   * @returns {Promise<SubmissionUploadFeatureTypesResponse>} Feature types and pagination totals, including empty
   * pages.
   * @throws {ApiNotFoundError} When the upload does not belong to the submission.
   */
  async listSubmissionUploadFeatureTypes(
    scope: SubmissionUploadScope,
    filters: SubmissionUploadFeatureTypeFilters,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionUploadFeatureTypesResponse> {
    await this.submissionUploadService.getSubmissionUploadBySubmissionId(scope.submissionId, scope.submissionUploadId);

    const featureTypes = await this.searchFeatureRepository.listSubmissionUploadFeatureTypes(
      scope,
      filters,
      pagination
    );
    const total = await this.searchFeatureRepository.countSubmissionUploadFeatureTypes(scope, filters);

    return { feature_types: featureTypes, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Search features that match an expression tree.
   *
   * @param {string | null} anchorFeatureType - Result feature type, or null to match all feature types
   * @param {ExpressionTree | null} expressionTree - Matching criteria, or null for all features in scope.
   * @param {ApiCursorPaginationOptions} [cursorPagination] - Optional cursor-pagination settings
   * @param {SearchFeatureSecurityContext} [securityContext] - Caller identity and access mode; defaults to anonymous
   * @param {SearchFeatureFilters} [filters] Submission/upload scope.
   * @return {Promise<SearchFeatureResultWithRelevancy[]>} Matching, accessible feature rows
   */
  async searchFeaturesByExpressionTree(
    anchorFeatureType: string | null,
    expressionTree: ExpressionTree | null,
    cursorPagination?: ApiCursorPaginationOptions,
    securityContext: SearchFeatureSecurityContext = ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT,
    filters?: SearchFeatureFilters
  ): Promise<SearchFeatureResultWithRelevancy[]> {
    defaultLog.debug({
      label: 'searchFeaturesByExpressionTree',
      anchorFeatureType,
      expressionTree,
      cursorPagination
    });
    const expression = await this.prepareSearchExpression(anchorFeatureType, expressionTree);
    return this.searchFeatureRepository.searchFeaturesByExpressionTree(
      anchorFeatureType,
      expression,
      cursorPagination,
      securityContext,
      filters
    );
  }

  /**
   * Search features and load result property metadata for a feature-type anchored expression search.
   *
   * @param {string} anchorFeatureType - Target feature type returned by the search
   * @param {ExpressionTree | null} expressionTree - Matching criteria, or null for all features in scope.
   * @param {ApiCursorPaginationOptions} [cursorPagination] - Optional cursor-pagination settings
   * @param {SearchFeatureSecurityContext} [securityContext] - Caller identity and access mode; defaults to anonymous
   * @param {SearchFeatureFilters} [filters] Submission/upload scope.
   * @return {Promise<{ features: SearchFeatureResultWithRelevancy[]; properties: SearchFeatureProperty[]; has_inaccessible_secured_features: boolean; pagination: ApiCursorPaginationResults }>} Feature rows, metadata, security indicator, and adjacent-page cursors
   */
  async searchFeaturesByExpressionTreeWithMetadata(
    anchorFeatureType: string,
    expressionTree: ExpressionTree | null,
    cursorPagination?: ApiCursorPaginationOptions,
    securityContext: SearchFeatureSecurityContext = ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT,
    filters?: SearchFeatureFilters
  ): Promise<{
    features: SearchFeatureResultWithRelevancy[];
    properties: SearchFeatureProperty[];
    has_inaccessible_secured_features: boolean;
    pagination: ApiCursorPaginationResults;
  }> {
    const expression = await this.prepareSearchExpression(anchorFeatureType, expressionTree);
    const [page, properties, hasInaccessibleSecuredFeatures] = await Promise.all([
      this.getPublishedSearchFeaturePage(anchorFeatureType, expression, cursorPagination, securityContext, filters),
      this.featurePropertyService.getFeatureTypeProperties(anchorFeatureType),
      this.searchFeatureRepository.hasInaccessibleSecuredFeaturesByExpressionTree(
        anchorFeatureType,
        expression,
        securityContext,
        filters
      )
    ]);
    return { ...page, properties, has_inaccessible_secured_features: hasInaccessibleSecuredFeatures };
  }

  /**
   * Search every feature type within an upload for an authorized administrator.
   * @param {number} submissionId Submission boundary.
   * @param {string} submissionUploadId Upload boundary.
   * @param {SubmissionUploadFeatureSearchFilters} filters Matching criteria; omitted or null expression matches all upload features.
   * @param {ApiCursorPaginationOptions} [cursorPagination] Requested cursor page.
   * @returns {Promise<SearchFeaturePage>} Matching upload features, including secured features, without property metadata.
   */
  async searchSubmissionUploadFeatures(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureSearchFilters,
    cursorPagination?: ApiCursorPaginationOptions
  ): Promise<SearchFeaturePage> {
    const expression = await this.prepareSearchExpression(null, filters.expression ?? null);
    const pagination = ensureCompleteCursorPaginationOptions(cursorPagination);
    const rows = await this.searchFeatureRepository.searchSubmissionUploadFeatures(
      submissionId,
      submissionUploadId,
      { expression },
      { ...pagination, limit: pagination.limit + 1 }
    );
    return makeSearchFeatureCursorPage(rows, pagination);
  }

  /**
   * Count mixed-type upload matches for an authorized administrator using the same scope as upload search.
   * @param {number} submissionId Submission boundary.
   * @param {string} submissionUploadId Upload boundary.
   * @param {SubmissionUploadFeatureSearchFilters} filters Matching criteria; omitted or null expression matches all upload features.
   * @returns {Promise<number>} Matching feature count, including secured features.
   */
  async countSubmissionUploadFeatures(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionUploadFeatureSearchFilters
  ): Promise<number> {
    const expression = await this.prepareSearchExpression(null, filters.expression ?? null);
    return this.searchFeatureRepository.countSubmissionUploadFeatures(submissionId, submissionUploadId, { expression });
  }

  /**
   * Fetch a published-search cursor page with lookahead and boundary handling.
   * @param {string} anchorFeatureType Published result feature type.
   * @param {NormalizedExpressionTree | null} expression Normalized criteria, or null for all features in scope.
   * @param {ApiCursorPaginationOptions} [cursorPagination] Requested cursor page.
   * @param {SearchFeatureSecurityContext} [securityContext] Search authorization context.
   * @param {SearchFeatureFilters} [filters] Submission/upload boundaries.
   * @returns {Promise<SearchFeaturePage>} Feature page with adjacent-page cursors.
   */
  private async getPublishedSearchFeaturePage(
    anchorFeatureType: string,
    expression: NormalizedExpressionTree | null,
    cursorPagination?: ApiCursorPaginationOptions,
    securityContext: SearchFeatureSecurityContext = ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT,
    filters?: SearchFeatureFilters
  ): Promise<SearchFeaturePage> {
    const pagination = ensureCompleteCursorPaginationOptions(cursorPagination);
    const rows = await this.searchFeatureRepository.searchFeaturesByExpressionTree(
      anchorFeatureType,
      expression,
      { ...pagination, limit: pagination.limit + 1 },
      securityContext,
      filters
    );
    return makeSearchFeatureCursorPage(rows, pagination);
  }

  /**
   * Counts the number of features matching an expression tree.
   *
   * @param {string} anchorFeatureType - Target feature type returned by the search.
   * @param {ExpressionTree | null} expressionTree - Matching criteria, or null for all features in scope.
   * @param {SearchFeatureSecurityContext} [securityContext] - Caller identity and access mode; defaults to anonymous.
   * @param {SearchFeatureFilters} [filters] Submission/upload scope.
   * @return {Promise<number>} Matching feature count.
   */
  async countSearchFeaturesByExpressionTree(
    anchorFeatureType: string,
    expressionTree: ExpressionTree | null,
    securityContext: SearchFeatureSecurityContext = ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT,
    filters?: SearchFeatureFilters
  ): Promise<number> {
    defaultLog.debug({ label: 'countSearchFeaturesByExpressionTree', anchorFeatureType, expressionTree });
    const expression = await this.prepareSearchExpression(anchorFeatureType, expressionTree);

    return this.searchFeatureRepository.countFeaturesByExpressionTree(
      anchorFeatureType,
      expression,
      securityContext,
      filters
    );
  }

  /**
   * Validates and normalizes the shared inputs for an expression-tree search.
   *
   * @example
   * `Count > 7 AND Count < 9 AND Count > 7` first resolves Count as a numeric property, then returns the optimized
   * `AND(Count > 7, Count < 9)` representation consumed by both result and count repositories. A null expression
   * returns null after feature-type validation.
   *
   * @param {string | null} anchorFeatureType - Target feature type to validate
   * @param {ExpressionTree | null} expressionTree - Matching criteria, or null for all features in scope.
   * @return {Promise<NormalizedExpressionTree | null>} Validated and optimized expression tree, or null.
   */
  private async prepareSearchExpression(
    anchorFeatureType: string | null,
    expressionTree: ExpressionTree | null
  ): Promise<NormalizedExpressionTree | null> {
    const submissionRepository = new SubmissionRepository(this.connection);
    if (anchorFeatureType !== null) {
      await submissionRepository.getFeatureTypeIdByName(anchorFeatureType);
    }

    if (!expressionTree) {
      return null;
    }

    const normalizedExpression = await this.expressionTreeNormalizationService.normalize(expressionTree);
    return optimizeExpression(normalizedExpression);
  }
}
