import { createHash } from 'node:crypto';
import { IDBConnection } from '../database/db';
import { ApiExecuteSQLError, ApiGeneralError } from '../errors/api-error';
import type { Expression, ExpressionFeatureProperty } from '../models/expression';
import type { ExpressionClause } from '../models/expression-clause';
import type { InternalTypedPredicate } from '../models/expression-predicate';
import { ExpressionTreePredicate, type ExpressionTree, type ExpressionTreeClause } from '../models/expression-tree';
import type { NormalizedExpressionTree, NormalizedExpressionTreePredicate } from '../models/expression-tree-internal';
import type { LogicalOperator } from '../models/logical-operator';
import type { ReadPredicateNodeRow } from '../models/predicate';
import { ExpressionClauseRepository } from '../repositories/expression-clause-repository';
import { ExpressionRepository } from '../repositories/expression-repository';
import { PredicateRepository } from '../repositories/predicate-repository';
import { optimizeExpression } from '../utils/expression-optimization';
import { DBService } from './db-service';
import { ExpressionTreeNormalizationService } from './expression-tree-normalization-service';
import type {
  ExpressionTreeHydrationContext,
  ExpressionTreeReconstructionContext,
  HashedExpressionTree,
  HashedExpressionTreeClause,
  HashedExpressionTreePredicate
} from './expression-tree-service.interface';

/**
 * Service for writing and reading reusable expression trees.
 *
 * Expression trees are authored as API payloads, but persistence stores them as
 * immutable, reusable graph fragments:
 * - `predicate` rows identify a single normalized predicate by semantic hash.
 * - typed predicate payload tables store the value/operator details.
 * - `expression` rows identify a logical AND/OR node by semantic hash.
 * - `expression_clause` rows preserve ordered parent-child structure.
 *
 * Core responsibilities:
 * 1. Normalize and hash expression/predicate nodes deterministically.
 * 2. Reuse existing anchors by hash when possible (dedupe by semantic identity).
 * 3. Insert missing expression/predicate anchors and clause edges when needed.
 * 4. Reconstruct a stored expression tree back into API shape.
 * 5. Prepare an expression tree, from a request or saved, for matching features.
 *
 * Important design detail:
 * Hashes are semantic, not positional row IDs. Two separately submitted trees
 * that mean the same thing should resolve to the same stored anchors. This is
 * why hashing is deliberately type-aware: case-insensitive string predicates,
 * split timestamp parts, object key order, and expression clause order are all
 * normalized before hashing.
 */
export class ExpressionTreeService extends DBService {
  expressionRepository: ExpressionRepository;
  expressionClauseRepository: ExpressionClauseRepository;
  predicateRepository: PredicateRepository;
  expressionTreeNormalizationService: ExpressionTreeNormalizationService;

  /**
   * Build an expression-tree lifecycle service.
   *
   * @param {IDBConnection} connection - Active database connection.
   */
  constructor(connection: IDBConnection) {
    super(connection);
    this.expressionRepository = new ExpressionRepository(connection);
    this.expressionClauseRepository = new ExpressionClauseRepository(connection);
    this.predicateRepository = new PredicateRepository(connection);
    this.expressionTreeNormalizationService = new ExpressionTreeNormalizationService(connection);
  }

  /**
   * Persist an expression tree and return the resolved root expression id.
   *
   * Public callers pass an API-shaped expression tree. This method first lets
   * the normalization service canonicalize its structure, resolve property
   * metadata, and build typed internal predicates before persistence.
   *
   * Validation and the write are separate steps, so a caller holding an already-normalized tree can
   * enter at `writeNormalizedExpressionTree` instead and validate only once.
   *
   * @param {ExpressionTree} tree - Root expression tree payload to persist.
   * @return {Promise<{ expression_id: string }>} Resolved root expression id.
   * @memberof ExpressionTreeService
   */
  async writeExpressionTree(tree: ExpressionTree): Promise<{ expression_id: string }> {
    const [expressionId] = await this.writeExpressionTrees([tree]);
    return { expression_id: expressionId };
  }

  /**
   * Persist expression trees and return their resolved root expression ids.
   *
   * Does the same as `writeExpressionTree` for each tree, sharing the property and
   * taxon lookups and the inserts between them.
   *
   * @param {ExpressionTree[]} trees - Root expression tree payloads to persist.
   * @return {Promise<string[]>} Resolved root expression ids, in input order.
   * @memberof ExpressionTreeService
   */
  async writeExpressionTrees(trees: ExpressionTree[]): Promise<string[]> {
    const normalizedTrees = await this.expressionTreeNormalizationService.normalizeExpressions(trees);
    return this.writeNormalizedExpressionTrees(normalizedTrees);
  }

  /**
   * Persist an already-validated expression tree and return the resolved root expression id.
   *
   * The write path proper, without the validation step. A caller that has already normalized the
   * tree for its own use enters here rather than through `writeExpressionTree`, which would resolve
   * the same property metadata a second time.
   *
   * @param {NormalizedExpressionTree} normalizedTree - Validated root expression tree.
   * @return {Promise<{ expression_id: string }>} Resolved root expression id.
   * @memberof ExpressionTreeService
   */
  async writeNormalizedExpressionTree(normalizedTree: NormalizedExpressionTree): Promise<{ expression_id: string }> {
    const [expressionId] = await this.writeNormalizedExpressionTrees([normalizedTree]);
    return { expression_id: expressionId };
  }

  /**
   * Persist already-validated expression trees and return their resolved root expression ids.
   *
   * Flow:
   * 1. Compute deterministic hashes for all nodes in the trees.
   * 2. Load existing expression/predicate ids by those hashes in bulk.
   * 3. Insert the missing predicates.
   * 4. Insert the missing expressions by height, lowest first, because clause rows
   *    reference child ids rather than hashes.
   *
   * The number of queries grows with the height of the trees, not with their number.
   *
   * @param {NormalizedExpressionTree[]} normalizedTrees - Validated root expression trees.
   * @return {Promise<string[]>} Resolved root expression ids, in input order.
   * @memberof ExpressionTreeService
   */
  async writeNormalizedExpressionTrees(normalizedTrees: NormalizedExpressionTree[]): Promise<string[]> {
    const hashedTrees = normalizedTrees.map((tree) => this.buildHashedTreeFromExpression(tree));
    const { predicateIdsByHash, expressionIdsByHash } = await this.loadExistingIdsByHash(hashedTrees);

    const missingPredicates = new Map<string, HashedExpressionTreePredicate>();
    const missingExpressions = new Map<string, HashedExpressionTree>();
    for (const tree of hashedTrees) {
      this.collectMissingNodes(tree, predicateIdsByHash, expressionIdsByHash, missingPredicates, missingExpressions);
    }

    await this.insertPredicates([...missingPredicates.values()], predicateIdsByHash);

    const expressions = [...missingExpressions.values()];
    const heights = [...new Set(expressions.map((expression) => expression.height))].toSorted((a, b) => a - b);
    for (const height of heights) {
      await this.insertExpressions(
        expressions.filter((expression) => expression.height === height),
        predicateIdsByHash,
        expressionIdsByHash
      );
    }

    return hashedTrees.map((tree) => this.getResolvedId(expressionIdsByHash, tree.hash));
  }

  /**
   * Persist predicates that are not part of an expression and return their resolved ids.
   *
   * Predicates are validated and reused by hash the same way as those in an expression tree.
   *
   * @param {ExpressionTreePredicate[]} predicates - Predicate payloads to persist.
   * @return {Promise<string[]>} Resolved predicate ids, in input order.
   * @memberof ExpressionTreeService
   */
  async writePredicates(predicates: ExpressionTreePredicate[]): Promise<string[]> {
    const normalizedPredicates = await this.expressionTreeNormalizationService.normalizePredicates(predicates);
    const hashedPredicates = normalizedPredicates.map((predicate) => this.buildHashedPredicate(predicate));
    const existingPredicates = await this.predicateRepository.getPredicatesByHashes(
      hashedPredicates.map((predicate) => predicate.hash)
    );
    const predicateIdsByHash = new Map(existingPredicates.map((row) => [row.predicate_hash, row.predicate_id]));

    const missingPredicates = new Map<string, HashedExpressionTreePredicate>();
    for (const predicate of hashedPredicates) {
      this.collectMissingPredicate(predicate, predicateIdsByHash, missingPredicates);
    }

    await this.insertPredicates([...missingPredicates.values()], predicateIdsByHash);

    return hashedPredicates.map((predicate) => this.getResolvedId(predicateIdsByHash, predicate.hash));
  }

  /**
   * Read a stored expression tree by root expression id.
   *
   * Storage is normalized across several tables, but callers should receive the
   * original public tree shape: expression nodes with ordered clauses and
   * predicate leaves with scalar values.
   *
   * @param {string} expressionId - Root expression identifier.
   * @return {Promise<ExpressionTree>} Reconstructed API tree.
   * @memberof ExpressionTreeService
   */
  async readExpressionTree(expressionId: string): Promise<ExpressionTree> {
    const [tree] = (await this.readExpressionTrees([expressionId])).values();
    return tree;
  }

  /**
   * Read stored expression trees by root expression id.
   *
   * Each tree is the same as `readExpressionTree` returns. The number of queries
   * grows with the height of the trees, not with their number.
   *
   * @param {string[]} expressionIds - Root expression identifiers.
   * @return {Promise<Map<string, ExpressionTree>>} Reconstructed API trees by root expression id.
   * @memberof ExpressionTreeService
   */
  async readExpressionTrees(expressionIds: string[]): Promise<Map<string, ExpressionTree>> {
    return this.reconstructExpressionTreeFromStorage(expressionIds);
  }

  /**
   * Read stored predicates by id.
   *
   * @param {string[]} predicateIds - Predicate identifiers.
   * @return {Promise<Map<string, ExpressionTreePredicate>>} API predicates by predicate id.
   * @throws {ApiNotFoundError} If any id has no active predicate.
   * @memberof ExpressionTreeService
   */
  async readPredicates(predicateIds: string[]): Promise<Map<string, ExpressionTreePredicate>> {
    const rows = await this.predicateRepository.readPredicateNodes([...new Set(predicateIds)]);
    return new Map(rows.map((row) => [row.predicate_id, this.parseReadPredicateRow(row, row.predicate_id)]));
  }

  /**
   * Find the feature properties that stored expressions use, at any level of nesting.
   *
   * A property used several times in one expression is returned once, and no ids
   * returns an empty list. Ids are not checked: an unknown id returns no rows, the
   * same as an expression with no active clauses, and an ended expression is still
   * read. A caller that relies on an expression using no properties must check
   * first that the id exists.
   *
   * @param {string[]} expressionIds - Root expression identifiers.
   * @return {Promise<ExpressionFeatureProperty[]>} Feature properties, each with the root expression id that uses it.
   * @memberof ExpressionTreeService
   */
  async getExpressionFeatureProperties(expressionIds: string[]): Promise<ExpressionFeatureProperty[]> {
    return this.expressionRepository.getExpressionFeatureProperties(expressionIds);
  }

  /**
   * Prepare an expression tree for matching features.
   *
   * Validates the tree, resolves its property metadata and builds typed internal
   * predicates, then removes duplicate conditions and groups compatible ones.
   * The SQL that matches features expects a tree in this form.
   *
   * @param {ExpressionTree} expressionTree - Root expression tree to prepare.
   * @return {Promise<NormalizedExpressionTree>} Normalized and optimized expression tree.
   * @memberof ExpressionTreeService
   */
  async prepareExpressionTree(expressionTree: ExpressionTree): Promise<NormalizedExpressionTree> {
    const normalizedExpression = await this.expressionTreeNormalizationService.normalize(expressionTree);
    return optimizeExpression(normalizedExpression);
  }

  /**
   * Read a stored expression tree by root expression id and prepare it for matching features.
   *
   * @param {string} expressionId - Root expression identifier.
   * @return {Promise<NormalizedExpressionTree>} Normalized and optimized expression tree.
   * @memberof ExpressionTreeService
   */
  async readPreparedExpressionTree(expressionId: string): Promise<NormalizedExpressionTree> {
    const expressionTree = await this.readExpressionTree(expressionId);
    return this.prepareExpressionTree(expressionTree);
  }

  /**
   * Reconstruct expression trees from storage rows.
   *
   * Read reconstruction first hydrates the persisted graph from the root
   * expression anchors through their ordered `expression_clause` links, batching
   * expression and clause reads by tree level. Predicate links are hydrated once
   * after all reachable clauses are known. The final API trees are then assembled
   * from in-memory maps.
   *
   * This routine:
   * 1. Loads expression anchors and ordered clause links in batches.
   * 2. Hydrates all predicate leaves in one read.
   * 3. Guards against cycles during in-memory assembly.
   * 4. Re-enters recursively for child expression clauses without more DB I/O.
   *
   * @private
   * @param {string[]} expressionIds - Root expression ids to reconstruct.
   * @return {Promise<Map<string, ExpressionTree>>} Reconstructed expression trees by root expression id.
   * @memberof ExpressionTreeService
   */
  private async reconstructExpressionTreeFromStorage(expressionIds: string[]): Promise<Map<string, ExpressionTree>> {
    const expressionsById = new Map<string, Expression>();
    const clausesByExpressionId = new Map<string, ExpressionClause[]>();
    const predicateIds = new Set<string>();
    let pendingExpressionIds = expressionIds;

    while (pendingExpressionIds.length > 0) {
      const expressionIdsToRead = [...new Set(pendingExpressionIds)].filter((id) => !expressionsById.has(id));
      pendingExpressionIds = [];

      if (expressionIdsToRead.length === 0) {
        continue;
      }

      pendingExpressionIds = await this.hydrateExpressionTreeStorageBatch(expressionIdsToRead, {
        expressionsById,
        clausesByExpressionId,
        predicateIds
      });
    }

    const readPredicates = await this.predicateRepository.readPredicateNodes([...predicateIds]);
    const predicatesById = new Map(readPredicates.map((row) => [row.predicate_id, row]));

    const context = { expressionsById, clausesByExpressionId, predicatesById };
    return new Map(
      [...new Set(expressionIds)].map((expressionId) => [
        expressionId,
        this.buildExpressionTreeFromStorage(expressionId, new Set<string>(), context)
      ])
    );
  }

  /**
   * Hydrate one breadth-first batch of expression and clause rows.
   *
   * @private
   * @param {string[]} expressionIdsToRead - Expression ids in the current read batch.
   * @param {ExpressionTreeHydrationContext} context - Mutable reconstruction maps.
   * @return {Promise<string[]>} Child expression ids that still need hydration.
   * @memberof ExpressionTreeService
   */
  private async hydrateExpressionTreeStorageBatch(
    expressionIdsToRead: string[],
    context: ExpressionTreeHydrationContext
  ): Promise<string[]> {
    const [expressions, clauses] = await Promise.all([
      this.expressionRepository.getExpressionsByIds(expressionIdsToRead),
      this.expressionClauseRepository.getExpressionClausesByExpressionIds(expressionIdsToRead)
    ]);

    for (const expression of expressions) {
      context.expressionsById.set(expression.expression_id, expression);
      context.clausesByExpressionId.set(expression.expression_id, []);
    }

    return this.recordHydratedExpressionClauses(clauses, context);
  }

  /**
   * Record hydrated clause rows and collect unresolved child expression ids.
   *
   * @private
   * @param {ExpressionClause[]} clauses - Clause rows from the current read batch.
   * @param {ExpressionTreeHydrationContext} context - Mutable reconstruction maps.
   * @return {string[]} Child expression ids that still need hydration.
   * @memberof ExpressionTreeService
   */
  private recordHydratedExpressionClauses(
    clauses: ExpressionClause[],
    context: ExpressionTreeHydrationContext
  ): string[] {
    const pendingExpressionIds: string[] = [];

    for (const clause of clauses) {
      this.recordHydratedExpressionClause(clause, context, pendingExpressionIds);
    }

    return pendingExpressionIds;
  }

  /**
   * Record one hydrated clause row.
   *
   * @private
   * @param {ExpressionClause} clause - Clause row from storage.
   * @param {ExpressionTreeHydrationContext} context - Mutable reconstruction maps.
   * @param {string[]} pendingExpressionIds - Child expression ids queued for hydration.
   * @memberof ExpressionTreeService
   */
  private recordHydratedExpressionClause(
    clause: ExpressionClause,
    context: ExpressionTreeHydrationContext,
    pendingExpressionIds: string[]
  ): void {
    const expressionClauses = context.clausesByExpressionId.get(clause.expression_id) ?? [];
    expressionClauses.push(clause);
    context.clausesByExpressionId.set(clause.expression_id, expressionClauses);

    if (clause.predicate_id) {
      context.predicateIds.add(clause.predicate_id);
      return;
    }

    if (!clause.child_expression_id) {
      throw new ApiGeneralError('Invalid expression clause target', [
        'ExpressionTreeService->reconstructExpressionTreeFromStorage',
        `expressionClauseId=${clause.expression_clause_id}`
      ]);
    }

    if (!context.expressionsById.has(clause.child_expression_id)) {
      pendingExpressionIds.push(clause.child_expression_id);
    }
  }

  /**
   * Build an API expression tree from already-hydrated storage rows.
   *
   * @private
   * @param {string} currentExpressionId - Expression id to build.
   * @param {Set<string>} currentVisitedExpressionIds - Path-local set used for cycle detection.
   * @param {ExpressionTreeReconstructionContext} context - Hydrated storage rows keyed by id.
   * @return {ExpressionTree} Reconstructed expression node.
   * @memberof ExpressionTreeService
   */
  private buildExpressionTreeFromStorage(
    currentExpressionId: string,
    currentVisitedExpressionIds: Set<string>,
    context: ExpressionTreeReconstructionContext
  ): ExpressionTree {
    if (currentVisitedExpressionIds.has(currentExpressionId)) {
      throw new ApiGeneralError('Cycle detected in expression tree', [
        'ExpressionTreeService->reconstructExpressionTreeFromStorage',
        `expressionId=${currentExpressionId}`
      ]);
    }

    const expression = context.expressionsById.get(currentExpressionId);

    if (!expression) {
      throw new ApiGeneralError('Missing expression row while reconstructing expression tree', [
        'ExpressionTreeService->reconstructExpressionTreeFromStorage',
        `expressionId=${currentExpressionId}`
      ]);
    }

    const links = context.clausesByExpressionId.get(currentExpressionId) ?? [];

    if (links.length === 0) {
      throw new ApiGeneralError('Expression has no active clauses', [
        'ExpressionTreeService->reconstructExpressionTreeFromStorage',
        `expressionId=${currentExpressionId}`
      ]);
    }

    const nextVisitedExpressionIds = new Set(currentVisitedExpressionIds);
    nextVisitedExpressionIds.add(currentExpressionId);
    const readClauses: Array<Pick<ExpressionClause, 'sequence'> & { clause: ExpressionTreeClause }> = [];

    for (const link of links) {
      if (link.predicate_id) {
        const predicateRow = context.predicatesById.get(link.predicate_id);

        if (!predicateRow) {
          throw new ApiGeneralError('Missing predicate row while reconstructing expression tree', [
            'ExpressionTreeService->reconstructExpressionTreeFromStorage',
            `predicateId=${link.predicate_id}`,
            `expressionId=${currentExpressionId}`
          ]);
        }

        readClauses.push({
          sequence: link.sequence,
          clause: this.parseReadPredicateRow(predicateRow, link.predicate_id)
        });
        continue;
      }

      if (!link.child_expression_id) {
        throw new ApiGeneralError('Invalid expression clause target', [
          'ExpressionTreeService->reconstructExpressionTreeFromStorage',
          `expressionClauseId=${link.expression_clause_id}`
        ]);
      }

      readClauses.push({
        sequence: link.sequence,
        clause: this.buildExpressionTreeFromStorage(link.child_expression_id, nextVisitedExpressionIds, context)
      });
    }

    return {
      type: 'expression',
      operator: expression.operator,
      // Storage is expected to be ordered by sequence, but sort defensively.
      clauses: readClauses.toSorted((a, b) => a.sequence - b.sequence).map((entry) => entry.clause)
    };
  }

  /**
   * Deterministically stringify arbitrary JSON-like values.
   *
   * Geometry predicates can contain object values. JSON object key order should
   * not affect predicate identity, so object keys are sorted recursively before
   * hashing. Arrays intentionally keep their order because coordinate order and
   * collection order can be meaningful.
   *
   * @private
   * @param {unknown} value - Value to stringify.
   * @return {string} Stable JSON-like string.
   * @memberof ExpressionTreeService
   */
  private stableStringify(value: unknown): string {
    if (value === null) {
      return 'null';
    }

    if (Array.isArray(value)) {
      return `[${value.map((item) => this.stableStringify(item)).join(',')}]`;
    }

    if (typeof value === 'object') {
      const entries = Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b));
      const serializedEntries = entries.map(([key, val]) => JSON.stringify(key) + ':' + this.stableStringify(val));
      return '{' + serializedEntries.join(',') + '}';
    }

    return JSON.stringify(value);
  }

  /**
   * Compute a SHA-256 hex digest for a normalized identity string.
   *
   * The input string is expected to already be canonical. This method only
   * turns that canonical identity into the fixed-width hash stored on anchor
   * rows and used for dedupe lookups.
   *
   * @private
   * @param {string} value - Canonical identity string.
   * @return {string} SHA-256 hash in hex form.
   * @memberof ExpressionTreeService
   */
  private computeHash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  /**
   * Normalize case-insensitive text before hashing.
   *
   * Uses NFKC normalization and lower-casing so equivalent Unicode forms and
   * case variants collapse to the same semantic identity for operators whose
   * comparison semantics are case-insensitive.
   *
   * @private
   * @param {string} value - Source string.
   * @return {string} Normalized string.
   * @memberof ExpressionTreeService
   */
  private normalizeCaseInsensitiveText(value: string): string {
    return value.normalize('NFKC').toLowerCase();
  }

  /**
   * Check whether a string operator should hash case-insensitively.
   *
   * This mirrors query semantics. `ILike` should dedupe values that differ only
   * by case, while `Like`, `Equals`, and the prefix/suffix operators preserve
   * case in their identity.
   *
   * @private
   * @param {Extract<InternalTypedPredicate, { type: 'string' | 'paragraph' }>['operator']} operator - String or paragraph operator.
   * @return {boolean} True when values should be normalized to case-insensitive form.
   * @memberof ExpressionTreeService
   */
  private isCaseInsensitiveStringOperator(
    operator: Extract<InternalTypedPredicate, { type: 'string' | 'paragraph' }>['operator']
  ): boolean {
    return operator === 'ILike';
  }

  /**
   * Normalize a string or paragraph predicate value for semantic hashing.
   *
   * The semantic validator guarantees a non-Exists string or paragraph predicate has a
   * string value. The `undefined` branch is kept for Exists predicates, which
   * intentionally have no value but still need a stable hash identity.
   *
   * @private
   * @param {Extract<InternalTypedPredicate, { type: 'string' | 'paragraph' }>} predicate - String or paragraph predicate payload.
   * @return {string} Normalized value, or empty string when value is absent.
   * @memberof ExpressionTreeService
   */
  private normalizeStringPredicateValue(
    predicate: Extract<InternalTypedPredicate, { type: 'string' | 'paragraph' }>
  ): string {
    if (predicate.value === undefined) {
      return '';
    }

    if (this.isCaseInsensitiveStringOperator(predicate.operator)) {
      return this.normalizeCaseInsensitiveText(predicate.value);
    }

    return predicate.value.normalize('NFKC');
  }

  /**
   * Normalize a boolean predicate value for semantic hashing.
   *
   * Boolean values are serialized explicitly instead of relying on generic JSON
   * stringification so Exists predicates can use the same empty-marker pattern
   * as other value-bearing predicate types.
   *
   * @private
   * @param {Extract<InternalTypedPredicate, { type: 'boolean' }>} predicate - Boolean predicate payload.
   * @return {string} Normalized value, or empty string when value is absent.
   * @memberof ExpressionTreeService
   */
  private normalizeBooleanPredicateValue(predicate: Extract<InternalTypedPredicate, { type: 'boolean' }>): string {
    if (predicate.value === undefined) {
      return '';
    }

    return predicate.value ? 'true' : 'false';
  }

  /**
   * Build canonical predicate identity text from shared and type-specific parts.
   *
   * This identity text is the contract for predicate dedupe. It includes:
   * - the shared property id (`fp`)
   * - the optional Blueprint assignment scope (`bftp`)
   * - the resolved property type id (`fpt`)
   * - the operator
   * - type-specific normalized value fields
   *
   * Empty strings are used for absent optional fields so `Exists` predicates and
   * nullable feature-type scopes produce stable, explicit identities.
   *
   * @private
   * @param {number} featurePropertyId - Shared feature property identifier.
   * @param {number | null} blueprintFeatureTypePropertyId - Optional Blueprint assignment identifier.
   * @param {number} featurePropertyTypeId - Resolved feature property type identifier.
   * @param {string} operator - Predicate operator.
   * @param {Record<string, string | number>} fields - Additional canonical key/value fields.
   * @return {string} Canonical identity string.
   * @memberof ExpressionTreeService
   */
  private buildPredicateIdentity(
    featurePropertyId: number,
    blueprintFeatureTypePropertyId: number | null,
    featurePropertyTypeId: number,
    operator: string,
    fields: Record<string, string | number>
  ): string {
    const parts = [
      'predicate',
      `fp=${featurePropertyId}`,
      `bftp=${blueprintFeatureTypePropertyId ?? ''}`,
      `fpt=${featurePropertyTypeId}`,
      `op=${operator}`
    ];

    for (const [field, value] of Object.entries(fields)) {
      parts.push(`${field}=${String(value)}`);
    }

    return parts.join('|');
  }

  /**
   * Build canonical predicate identity text used for semantic hashing.
   *
   * The input is a semantically validated predicate, so this method should not
   * perform public API validation. It only converts the internal typed predicate
   * into a stable identity string whose fields match the predicate's runtime
   * comparison semantics.
   *
   * Canonicalization is type-aware:
   * - string: supports case-insensitive normalization for ILike.
   * - number: normalized through JS number stringify.
   * - boolean: normalized to explicit `true`/`false` text.
   * - timestamp: parsed into date/time parts to match DB storage/search.
   * - taxon/code: normalized as scalar ids.
   * - geometry/object-like values: stabilized via sorted-key stringify.
   * - Exists predicates: serialized with empty value markers.
   *
   * @private
   * @param {NormalizedExpressionTreePredicate} clause - Predicate clause.
   * @return {string} Canonical identity string for hash input.
   * @memberof ExpressionTreeService
   */
  private buildNormalizedPredicateIdentityForHash(clause: NormalizedExpressionTreePredicate): string {
    const {
      feature_property_id,
      blueprint_feature_type_property_id,
      feature_property_type_id,
      internal_predicate: predicate
    } = clause;

    switch (predicate.type) {
      case 'string':
      case 'paragraph':
        return this.buildPredicateIdentity(
          feature_property_id,
          blueprint_feature_type_property_id,
          feature_property_type_id,
          predicate.operator,
          {
            value: this.normalizeStringPredicateValue(predicate)
          }
        );
      case 'number':
        return this.buildPredicateIdentity(
          feature_property_id,
          blueprint_feature_type_property_id,
          feature_property_type_id,
          predicate.operator,
          {
            value: predicate.value === undefined ? '' : Number(predicate.value).toString()
          }
        );
      case 'boolean':
        return this.buildPredicateIdentity(
          feature_property_id,
          blueprint_feature_type_property_id,
          feature_property_type_id,
          predicate.operator,
          {
            value: this.normalizeBooleanPredicateValue(predicate)
          }
        );
      case 'timestamp': {
        // `undefined` is expected for timestamp Exists predicates. Exists means
        // "there is a timestamp value row" and therefore has no comparison
        // literal. Hash it with explicit empty date/time markers so it is
        // distinct from every date/time comparison but stable across requests.
        if (predicate.value === undefined) {
          return this.buildPredicateIdentity(
            feature_property_id,
            blueprint_feature_type_property_id,
            feature_property_type_id,
            predicate.operator,
            {
              date: '',
              time: ''
            }
          );
        }

        return this.buildPredicateIdentity(
          feature_property_id,
          blueprint_feature_type_property_id,
          feature_property_type_id,
          predicate.operator,
          {
            date: predicate.value.date_value ?? '',
            time: predicate.value.time_value ?? ''
          }
        );
      }
      case 'taxon':
      case 'code':
        return this.buildPredicateIdentity(
          feature_property_id,
          blueprint_feature_type_property_id,
          feature_property_type_id,
          predicate.operator,
          {
            value: predicate.value ?? ''
          }
        );
      case 'geometry':
        return this.buildPredicateIdentity(
          feature_property_id,
          blueprint_feature_type_property_id,
          feature_property_type_id,
          predicate.operator,
          {
            value: predicate.value === undefined ? '' : this.stableStringify(predicate.value)
          }
        );
      default: {
        const exhaustiveType: never = predicate;
        throw new ApiGeneralError('Unsupported predicate type for normalization', [
          'ExpressionTreeService->buildNormalizedPredicateIdentityForHash',
          { exhaustiveType }
        ]);
      }
    }
  }

  /**
   * Build canonical expression identity text used for semantic hashing.
   *
   * Clauses are represented as ordered hash references rather than embedding
   * full child payloads. This keeps parent identity compact and lets child
   * predicates/expressions be reused independently.
   *
   * Sequence is part of the identity because expression trees are authored as
   * ordered arrays and reconstruction preserves that order. Reordering clauses
   * therefore creates a different expression anchor.
   *
   * @private
   * @param {LogicalOperator} operator - Expression operator.
   * @param {HashedExpressionTreeClause[]} clauses - Ordered hashed child clauses.
   * @return {string} Canonical identity string for hash input.
   * @memberof ExpressionTreeService
   */
  private buildNormalizedExpressionIdentityForHash(
    operator: LogicalOperator,
    clauses: HashedExpressionTreeClause[]
  ): string {
    return this.stableStringify({
      type: 'expression',
      operator,
      clauses: clauses.map((clause, index) => ({
        sequence: index + 1,
        clause_type: clause.type,
        clause_hash: clause.hash
      }))
    });
  }

  /**
   * Add the semantic hash to a predicate.
   *
   * @private
   * @param {NormalizedExpressionTreePredicate} predicate - Predicate clause.
   * @return {HashedExpressionTreePredicate} Hashed predicate clause.
   * @memberof ExpressionTreeService
   */
  private buildHashedPredicate(predicate: NormalizedExpressionTreePredicate): HashedExpressionTreePredicate {
    return { ...predicate, hash: this.computeHash(this.buildNormalizedPredicateIdentityForHash(predicate)) };
  }

  /**
   * Convert an expression tree into a structurally equivalent tree with hashes at every node.
   *
   * This is a bottom-up transform for expressions: child predicates and child
   * expressions receive hashes first, then the parent expression hashes a list
   * of ordered child hash references.
   *
   * Predicate hashes are derived from normalized predicate identities.
   * Expression hashes are derived from operator + ordered child hash references.
   *
   * @private
   * @param {NormalizedExpressionTree} expression - Expression tree node.
   * @return {HashedExpressionTree} Hashed expression node.
   * @memberof ExpressionTreeService
   */
  private buildHashedTreeFromExpression(expression: NormalizedExpressionTree): HashedExpressionTree {
    const hashedClauses: HashedExpressionTreeClause[] = expression.clauses.map((clause): HashedExpressionTreeClause => {
      if (clause.type === 'predicate') {
        return this.buildHashedPredicate(clause);
      }

      // Recurse for child expressions first so child hashes are available.
      return this.buildHashedTreeFromExpression(clause);
    });

    const hash = this.computeHash(this.buildNormalizedExpressionIdentityForHash(expression.operator, hashedClauses));

    return {
      type: 'expression',
      hash,
      height: 1 + Math.max(0, ...hashedClauses.map((clause) => (clause.type === 'expression' ? clause.height : 0))),
      operator: expression.operator,
      clauses: hashedClauses
    };
  }

  /**
   * Collect all predicate and expression hashes from a hashed tree.
   *
   * Used to perform bulk lookups of existing anchors before inserting missing ones.
   * The result sets intentionally de-duplicate repeated predicates/expressions
   * within the submitted trees before the repositories are queried.
   *
   * @private
   * @param {HashedExpressionTree} expression - Root hashed expression.
   * @param {Set<string>} predicateHashes - Accumulator for predicate hashes.
   * @param {Set<string>} expressionHashes - Accumulator for expression hashes.
   * @return {void}
   * @memberof ExpressionTreeService
   */
  private collectTreeHashes(
    expression: HashedExpressionTree,
    predicateHashes: Set<string>,
    expressionHashes: Set<string>
  ): void {
    expressionHashes.add(expression.hash);

    for (const clause of expression.clauses) {
      if (clause.type === 'predicate') {
        predicateHashes.add(clause.hash);
        continue;
      }

      this.collectTreeHashes(clause, predicateHashes, expressionHashes);
    }
  }

  /**
   * Load existing predicate/expression ids by hash in bulk.
   *
   * This reduces write path chatter by front-loading hash lookups once per write.
   * The returned maps are mutable caches; the insert steps add newly resolved ids
   * to the same maps so parent expressions can reference them.
   *
   * @private
   * @param {HashedExpressionTree[]} roots - Root hashed trees.
   * @return {Promise<{ predicateIdsByHash: Map<string, string>; expressionIdsByHash: Map<string, string> }>}
   * Hash-index maps for existing anchors.
   * @memberof ExpressionTreeService
   */
  private async loadExistingIdsByHash(
    roots: HashedExpressionTree[]
  ): Promise<{ predicateIdsByHash: Map<string, string>; expressionIdsByHash: Map<string, string> }> {
    const predicateHashes = new Set<string>();
    const expressionHashes = new Set<string>();
    for (const root of roots) {
      this.collectTreeHashes(root, predicateHashes, expressionHashes);
    }

    // Parallel hash lookups for both anchor types.
    const [existingPredicates, existingExpressions] = await Promise.all([
      this.predicateRepository.getPredicatesByHashes([...predicateHashes]),
      this.expressionRepository.getExpressionsByHashes([...expressionHashes])
    ]);

    return {
      predicateIdsByHash: new Map(existingPredicates.map((row) => [row.predicate_hash, row.predicate_id])),
      expressionIdsByHash: new Map(existingExpressions.map((row) => [row.expression_hash, row.expression_id]))
    };
  }

  /**
   * Collect the predicates and expressions of a hashed tree that are not stored yet.
   *
   * A stored expression is not descended into, because its clauses are already
   * written. Of nodes with the same hash, the first one found is kept.
   *
   * @private
   * @param {HashedExpressionTree} expression - Hashed expression node.
   * @param {Map<string, string>} predicateIdsByHash - Ids of stored predicates.
   * @param {Map<string, string>} expressionIdsByHash - Ids of stored expressions.
   * @param {Map<string, HashedExpressionTreePredicate>} missingPredicates - Accumulator for missing predicates by hash.
   * @param {Map<string, HashedExpressionTree>} missingExpressions - Accumulator for missing expressions by hash.
   * @return {void}
   * @memberof ExpressionTreeService
   */
  private collectMissingNodes(
    expression: HashedExpressionTree,
    predicateIdsByHash: Map<string, string>,
    expressionIdsByHash: Map<string, string>,
    missingPredicates: Map<string, HashedExpressionTreePredicate>,
    missingExpressions: Map<string, HashedExpressionTree>
  ): void {
    if (expressionIdsByHash.has(expression.hash) || missingExpressions.has(expression.hash)) {
      return;
    }

    missingExpressions.set(expression.hash, expression);

    for (const clause of expression.clauses) {
      if (clause.type === 'predicate') {
        this.collectMissingPredicate(clause, predicateIdsByHash, missingPredicates);
        continue;
      }

      this.collectMissingNodes(clause, predicateIdsByHash, expressionIdsByHash, missingPredicates, missingExpressions);
    }
  }

  /**
   * Collect a predicate that is not stored yet.
   *
   * Values that differ only by case can share a hash, so the first one found is
   * kept and its value is the one stored.
   *
   * @private
   * @param {HashedExpressionTreePredicate} predicate - Hashed predicate clause.
   * @param {Map<string, string>} predicateIdsByHash - Ids of stored predicates.
   * @param {Map<string, HashedExpressionTreePredicate>} missingPredicates - Accumulator for missing predicates by hash.
   * @return {void}
   * @memberof ExpressionTreeService
   */
  private collectMissingPredicate(
    predicate: HashedExpressionTreePredicate,
    predicateIdsByHash: Map<string, string>,
    missingPredicates: Map<string, HashedExpressionTreePredicate>
  ): void {
    if (!predicateIdsByHash.has(predicate.hash) && !missingPredicates.has(predicate.hash)) {
      missingPredicates.set(predicate.hash, predicate);
    }
  }

  /**
   * Insert predicates and record their ids.
   *
   * Predicate anchors and payload rows are split intentionally. The anchor is
   * keyed by semantic hash and can be reused; the typed payload table is written
   * only when the anchor is first inserted.
   *
   * @private
   * @param {HashedExpressionTreePredicate[]} predicates - Predicates to insert, one per hash.
   * @param {Map<string, string>} predicateIdsByHash - Mutable predicate hash cache.
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} If neither the insert nor the re-read yields a row for a predicate.
   * @memberof ExpressionTreeService
   */
  private async insertPredicates(
    predicates: HashedExpressionTreePredicate[],
    predicateIdsByHash: Map<string, string>
  ): Promise<void> {
    if (predicates.length === 0) {
      return;
    }

    const insertedAnchors = await this.predicateRepository.insertPredicateAnchors(
      predicates.map((predicate) => ({
        feature_property_id: predicate.feature_property_id,
        blueprint_feature_type_property_id: predicate.blueprint_feature_type_property_id,
        feature_property_type_id: predicate.feature_property_type_id,
        predicate_hash: predicate.hash
      }))
    );
    const insertedHashes = new Set(insertedAnchors.map((anchor) => anchor.predicate_hash));

    // A hash that was not inserted lost the race to a concurrent identical write, although it was missing when
    // looked up. The insert waited for that write to commit, so its row, which already has its payload, is reused.
    const concurrentAnchors = await this.predicateRepository.getPredicatesByHashes(
      predicates.map((predicate) => predicate.hash).filter((hash) => !insertedHashes.has(hash))
    );

    if (insertedAnchors.length + concurrentAnchors.length !== predicates.length) {
      throw new ApiExecuteSQLError('Failed to insert predicate anchor', [
        'ExpressionTreeService->insertPredicates',
        'insert conflicted but no active row was found for the hash'
      ]);
    }

    for (const anchor of [...insertedAnchors, ...concurrentAnchors]) {
      predicateIdsByHash.set(anchor.predicate_hash, anchor.predicate_id);
    }

    const payloads = predicates
      .filter((predicate) => insertedHashes.has(predicate.hash))
      .map((predicate) => ({
        predicate_id: this.getResolvedId(predicateIdsByHash, predicate.hash),
        predicate: predicate.internal_predicate
      }));

    for (const predicateType of new Set(payloads.map(({ predicate }) => predicate.type))) {
      await this.predicateRepository.insertPredicatePayloads(
        predicateType,
        payloads.filter(({ predicate }) => predicate.type === predicateType)
      );
    }
  }

  /**
   * Insert expressions of one height and record their ids.
   *
   * Child predicates/expressions must be resolved before the parent expression
   * can write its `expression_clause` rows, because those rows reference child
   * ids rather than hashes.
   *
   * Clauses are immutable for a given semantic hash, so they are written only for
   * anchors this call inserted.
   *
   * @private
   * @param {HashedExpressionTree[]} expressions - Expressions to insert, one per hash.
   * @param {Map<string, string>} predicateIdsByHash - Resolved predicate ids.
   * @param {Map<string, string>} expressionIdsByHash - Mutable expression hash cache.
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} If neither the insert nor the re-read yields a row for an expression.
   * @memberof ExpressionTreeService
   */
  private async insertExpressions(
    expressions: HashedExpressionTree[],
    predicateIdsByHash: Map<string, string>,
    expressionIdsByHash: Map<string, string>
  ): Promise<void> {
    const insertedAnchors = await this.expressionRepository.insertExpressionAnchors(
      expressions.map((expression) => ({ operator: expression.operator, expression_hash: expression.hash }))
    );
    const insertedHashes = new Set(insertedAnchors.map((anchor) => anchor.expression_hash));

    // A hash that was not inserted lost the race to a concurrent identical write, although it was missing when
    // looked up. The insert waited for that write to commit, so its row, which already has its clauses, is reused.
    const concurrentAnchors = await this.expressionRepository.getExpressionsByHashes(
      expressions.map((expression) => expression.hash).filter((hash) => !insertedHashes.has(hash))
    );

    if (insertedAnchors.length + concurrentAnchors.length !== expressions.length) {
      throw new ApiExecuteSQLError('Failed to insert expression anchor', [
        'ExpressionTreeService->insertExpressions',
        'insert conflicted but no active row was found for the hash'
      ]);
    }

    for (const anchor of [...insertedAnchors, ...concurrentAnchors]) {
      expressionIdsByHash.set(anchor.expression_hash, anchor.expression_id);
    }

    await this.expressionClauseRepository.insertExpressionClauses(
      expressions
        .filter((expression) => insertedHashes.has(expression.hash))
        .flatMap((expression) =>
          expression.clauses.map((clause, index) => ({
            expression_id: this.getResolvedId(expressionIdsByHash, expression.hash),
            sequence: index + 1,
            predicate_id: clause.type === 'predicate' ? this.getResolvedId(predicateIdsByHash, clause.hash) : null,
            child_expression_id:
              clause.type === 'expression' ? this.getResolvedId(expressionIdsByHash, clause.hash) : null
          }))
        )
    );
  }

  /**
   * Get the id a hash was resolved to.
   *
   * @private
   * @param {Map<string, string>} idsByHash - Resolved ids by hash.
   * @param {string} hash - Predicate or expression hash.
   * @return {string} Resolved id.
   * @throws {ApiGeneralError} If the hash was not resolved.
   * @memberof ExpressionTreeService
   */
  private getResolvedId(idsByHash: Map<string, string>, hash: string): string {
    const id = idsByHash.get(hash);

    if (!id) {
      throw new ApiGeneralError('Missing resolved id while writing expression tree', [
        'ExpressionTreeService->getResolvedId',
        { hash }
      ]);
    }

    return id;
  }

  /**
   * Parse and validate a repository predicate read row into API predicate node shape.
   *
   * The predicate repository returns JSON projected from the active typed
   * predicate payload table. This method is the final boundary before returning
   * data to callers, so it enforces that exactly one payload table matched and
   * that the projected JSON still conforms to the public predicate schema.
   *
   * Integrity expectations from SQL read shape:
   * - payload_count must equal 1
   * - predicate_node must be present and parse as ExpressionTreePredicate
   *
   * @private
   * @param {ReadPredicateNodeRow} row - Read row from predicate repository.
   * @param {string} predicateId - Predicate id for diagnostics.
   * @return {ExpressionTreePredicate} Parsed predicate node.
   * @memberof ExpressionTreeService
   */
  private parseReadPredicateRow(row: ReadPredicateNodeRow, predicateId: string): ExpressionTreePredicate {
    if (row.payload_count !== 1 || !row.predicate_node) {
      throw new ApiGeneralError('Invalid predicate payload integrity', [
        'ExpressionTreeService->parseReadPredicateRow',
        { predicateId, payload_count: row.payload_count }
      ]);
    }

    try {
      return ExpressionTreePredicate.parse(row.predicate_node);
    } catch (error) {
      throw new ApiGeneralError('Invalid read predicate node shape', [
        'ExpressionTreeService->parseReadPredicateRow',
        {
          predicateId,
          payload_count: row.payload_count,
          predicate_node: row.predicate_node,
          error: error instanceof Error ? error.message : String(error)
        }
      ]);
    }
  }
}
