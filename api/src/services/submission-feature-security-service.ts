import { IDBConnection } from '../database/db';
import {
  DeleteSubmissionFeatureSecurity,
  DeleteSubmissionFeatureSecurityRules,
  InsertSubmissionFeatureSecurity,
  NormalizedInsertScreenedSubmissionFeatureSecurity,
  NormalizedSubmissionFeatureSecurityFeatureScope,
  NormalizedSubmissionFeatureSecurityRulesFilters,
  SubmissionFeatureSecurityFeatureScope,
  SubmissionFeatureSecurityRulesFilters,
  SubmissionFeatureSecurityRulesResult,
  SubmissionFeatureSecurityScreeningResult,
  SubmissionFeatureSecuritySelectedRulesResult
} from '../models/submission-feature-security';
import { SubmissionFeatureSecurityRepository } from '../repositories/submission-feature-security-repository';
import { optimizeExpression } from '../utils/expression-optimization';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { DBService } from './db-service';
import { ExpressionTreeNormalizationService } from './expression-tree-normalization-service';

/** Validates and normalizes feature-security operations before delegating persistence. */
export class SubmissionFeatureSecurityService extends DBService {
  submissionFeatureSecurityRepository: SubmissionFeatureSecurityRepository;
  expressionTreeNormalizationService: ExpressionTreeNormalizationService;

  constructor(connection: IDBConnection) {
    super(connection);
    this.submissionFeatureSecurityRepository = new SubmissionFeatureSecurityRepository(connection);
    this.expressionTreeNormalizationService = new ExpressionTreeNormalizationService(connection);
  }

  /**
   * Copy live predecessor rules to pending successor occurrences, preserving provenance.
   *
   * Must run after reconciliation has stored each occurrence's baseline. Recomputes the coverage of the
   * successor upload's assignment bitmaps in the same transaction.
   *
   * @param {number} submissionId Submission that owns the upload.
   * @param {string} submissionUploadId Pending successor upload identifier.
   * @returns {Promise<void>} Resolves after missing inherited assignments have been inserted.
   * @memberof SubmissionFeatureSecurityService
   */
  async copySubmissionFeatureSecurityToSuccessors(submissionId: number, submissionUploadId: string): Promise<void> {
    // Before the first assignment write: waiting for it while holding assignment rows could deadlock with the
    // closure job, which updates those rows. No wait limit, because this runs in a job.
    await this.submissionFeatureSecurityRepository.lockSecurityCoverage(submissionId, 'shared');
    await this.submissionFeatureSecurityRepository.copySubmissionFeatureSecurityToSuccessors(submissionUploadId);
    await this.submissionFeatureSecurityRepository.updateSecurityCoverage(submissionId, { submissionUploadId });
  }

  /**
   * Read aggregate direct-assignment state within one upload.
   *
   * @param {number} submissionId Submission boundary.
   * @param {string} submissionUploadId Upload boundary.
   * @param {SubmissionFeatureSecurityRulesFilters} filters Feature IDs or expression scope, plus optional rule-name matching.
   * @param {ApiPaginationOptions} pagination Requested page.
   * @returns {Promise<SubmissionFeatureSecuritySelectedRulesResult>} Rules and their application state.
   */
  async getSubmissionFeatureSecuritySelectedRules(
    submissionId: number,
    submissionUploadId: string,
    filters: SubmissionFeatureSecurityRulesFilters,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionFeatureSecuritySelectedRulesResult> {
    const featureScope = await this.normalizeSubmissionFeatureSecurityFeatureScope({
      submissionFeatureIds: filters.submissionFeatureIds,
      expression: filters.expression
    });
    const normalizedFilters: NormalizedSubmissionFeatureSecurityRulesFilters = {
      ...featureScope,
      keyword: filters.keyword
    };

    return this.submissionFeatureSecurityRepository.getSubmissionFeatureSecuritySelectedRules(
      submissionId,
      submissionUploadId,
      normalizedFilters,
      pagination
    );
  }

  /**
   * Get direct and inherited rules affecting upload features.
   *
   * @param {string} submissionUploadId Upload boundary.
   * @param {number[]} submissionFeatureIds Explicit feature selection; empty selects nothing.
   * @param {SubmissionFeatureSecurityRulesFilters} filters Optional rule-name matching.
   * @param {ApiPaginationOptions} pagination Requested page.
   * @returns {Promise<SubmissionFeatureSecurityRulesResult>} Rule page and count.
   */
  async getSubmissionFeatureSecurityRules(
    submissionUploadId: string,
    submissionFeatureIds: number[],
    filters: SubmissionFeatureSecurityRulesFilters,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionFeatureSecurityRulesResult> {
    return this.submissionFeatureSecurityRepository.getSubmissionFeatureSecurityRules(
      submissionUploadId,
      submissionFeatureIds,
      filters,
      pagination
    );
  }

  /**
   * Assign prevalidated rules to current upload features with review provenance. The repository write keeps
   * the upload's assignment bitmaps in step; bitmap rows it leaves empty are then deleted, and the coverage of
   * the upload's rows for these rules is recomputed, even when every assignment already exists: coverage depends on
   * the closure too, and a row whose coverage is already right is not rewritten.
   *
   * @param {InsertSubmissionFeatureSecurity} input Upload boundary, feature selection, and mutation inputs.
   * @returns {Promise<void>} Resolves after persisting the mutation.
   * @throws {ApiConflictError} When a lock is not granted within `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   */
  async insertSubmissionFeatureSecurity(input: InsertSubmissionFeatureSecurity): Promise<void> {
    const featureScope = await this.normalizeSubmissionFeatureSecurityFeatureScope(input.featureScope);
    const normalizedInput = { ...input, featureScope };

    await this.lockSecurityCoverageForRequest(input.submissionId);
    await this.submissionFeatureSecurityRepository.insertSubmissionFeatureSecurity(normalizedInput);
    // A second statement: the write above can empty a bitmap row but cannot also delete it.
    await this.submissionFeatureSecurityRepository.deleteEmptySubmissionUploadSecurityAssignments(
      input.submissionUploadId
    );
    await this.submissionFeatureSecurityRepository.updateSecurityCoverage(input.submissionId, {
      submissionUploadId: input.submissionUploadId,
      securityRuleIds: input.securityRuleIds
    });
  }

  /**
   * Assign screened rules to the current upload features they match, with the screening event as provenance. The
   * repository write keeps the upload's assignment bitmaps in step; bitmap rows it leaves empty are then deleted,
   * and the coverage of the upload's rows is recomputed.
   *
   * @param {NormalizedInsertScreenedSubmissionFeatureSecurity} input Upload boundary, screened rules, and event.
   * @returns {Promise<SubmissionFeatureSecurityScreeningResult>} Counts of matched features and new assignments.
   */
  async insertScreenedSubmissionFeatureSecurity(
    input: NormalizedInsertScreenedSubmissionFeatureSecurity
  ): Promise<SubmissionFeatureSecurityScreeningResult> {
    // Before the first assignment write: waiting for it while holding assignment rows could deadlock with the
    // closure job, which updates those rows. No wait limit, because this runs in a job.
    await this.submissionFeatureSecurityRepository.lockSecurityCoverage(input.submissionId, 'shared');
    const result = await this.submissionFeatureSecurityRepository.insertScreenedSubmissionFeatureSecurity(input);
    // A second statement: the write above can empty a bitmap row but cannot also delete it.
    await this.submissionFeatureSecurityRepository.deleteEmptySubmissionUploadSecurityAssignments(
      input.submissionUploadId
    );
    await this.submissionFeatureSecurityRepository.updateSecurityCoverage(input.submissionId, {
      submissionUploadId: input.submissionUploadId
    });

    return result;
  }

  /**
   * Remove requested rules from current upload features; empty rule IDs remove nothing. The repository
   * write keeps the upload's assignment bitmaps in step; bitmap rows it leaves empty are then deleted, and the
   * coverage of the upload's rows for these rules is recomputed, even when no assignment was removed.
   *
   * @param {DeleteSubmissionFeatureSecurityRules} input Upload boundary, feature selection, and mutation inputs.
   * @returns {Promise<void>} Resolves after persisting the mutation.
   * @throws {ApiConflictError} When a lock is not granted within `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   */
  async deleteSubmissionFeatureSecurityRules(input: DeleteSubmissionFeatureSecurityRules): Promise<void> {
    const featureScope = await this.normalizeSubmissionFeatureSecurityFeatureScope(input.featureScope);
    const normalizedInput = { ...input, featureScope };

    await this.lockSecurityCoverageForRequest(input.submissionId);
    await this.submissionFeatureSecurityRepository.deleteSubmissionFeatureSecurityRules(normalizedInput);
    // A second statement: the write above can empty a bitmap row but cannot also delete it.
    await this.submissionFeatureSecurityRepository.deleteEmptySubmissionUploadSecurityAssignments(
      input.submissionUploadId
    );
    await this.submissionFeatureSecurityRepository.updateSecurityCoverage(input.submissionId, {
      submissionUploadId: input.submissionUploadId,
      securityRuleIds: input.securityRuleIds
    });
  }

  /**
   * Clear all direct assignments from current upload features. The repository write keeps the upload's
   * assignment bitmaps in step; bitmap rows it leaves empty are then deleted, and the coverage of the upload's
   * rows is recomputed for the rules that lost a feature. A reset names no rules, and recomputing every rule of
   * the upload would cost the request too much.
   *
   * @param {DeleteSubmissionFeatureSecurity} input Upload boundary, feature selection, and mutation inputs.
   * @returns {Promise<void>} Resolves after persisting the mutation.
   * @throws {ApiConflictError} When a lock is not granted within `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   */
  async deleteSubmissionFeatureSecurity(input: DeleteSubmissionFeatureSecurity): Promise<void> {
    const featureScope = await this.normalizeSubmissionFeatureSecurityFeatureScope(input.featureScope);
    const normalizedInput = { ...input, featureScope };

    await this.lockSecurityCoverageForRequest(input.submissionId);
    const changedRules = await this.submissionFeatureSecurityRepository.deleteSubmissionFeatureSecurity(
      normalizedInput
    );
    // A second statement: the write above can empty a bitmap row but cannot also delete it.
    await this.submissionFeatureSecurityRepository.deleteEmptySubmissionUploadSecurityAssignments(
      input.submissionUploadId
    );
    await this.submissionFeatureSecurityRepository.updateSecurityCoverage(input.submissionId, {
      submissionUploadId: input.submissionUploadId,
      securityRuleIds: changedRules.map((rule) => rule.security_rule_id)
    });
  }

  /**
   * Recompute the coverage of every assignment bitmap of a submission, after its closure has been rebuilt.
   *
   * Call in the transaction that rebuilt the closure, after the rebuild. The exclusive lock waits for every
   * assignment writer in progress, so the recompute includes their work, and keeps later writers out until the
   * transaction ends, so they compute coverage from the new closure. No wait limit, because this runs in a job.
   *
   * @param {number} submissionId Submission whose closure was rebuilt.
   * @returns {Promise<void>} Resolves after every out-of-date row has been updated.
   * @memberof SubmissionFeatureSecurityService
   */
  async recomputeSecurityCoverageForSubmission(submissionId: number): Promise<void> {
    await this.submissionFeatureSecurityRepository.lockSecurityCoverage(submissionId, 'exclusive');
    await this.submissionFeatureSecurityRepository.updateSecurityCoverage(submissionId);
  }

  /**
   * Take the submission's coverage lock for a request that changes assignments, waiting a limited time for it.
   *
   * Call before the first assignment write: waiting for the lock while holding assignment rows could deadlock
   * with the closure job, which updates those rows.
   *
   * @param {number} submissionId Submission whose assignments the request changes.
   * @returns {Promise<void>}
   */
  private async lockSecurityCoverageForRequest(submissionId: number): Promise<void> {
    await this.submissionFeatureSecurityRepository.setSecurityCoverageLockTimeout();
    await this.submissionFeatureSecurityRepository.lockSecurityCoverage(submissionId, 'shared');
  }

  /**
   * Resolve explicit-ID precedence and normalize only an expression that will be used.
   * Empty ID arrays fall through to expression matches or whole-upload scope.
   *
   * @param {SubmissionFeatureSecurityFeatureScope} featureScope Raw review feature selection.
   * @returns {Promise<NormalizedSubmissionFeatureSecurityFeatureScope>} Database-ready selection criteria.
   */
  private async normalizeSubmissionFeatureSecurityFeatureScope(
    featureScope: SubmissionFeatureSecurityFeatureScope
  ): Promise<NormalizedSubmissionFeatureSecurityFeatureScope> {
    if (featureScope.submissionFeatureIds?.length) {
      return { submissionFeatureIds: featureScope.submissionFeatureIds };
    }

    if (featureScope.expression) {
      const normalizedExpression = await this.expressionTreeNormalizationService.normalize(featureScope.expression);
      const optimizedExpression = optimizeExpression(normalizedExpression);

      return { expression: optimizedExpression };
    }

    return {};
  }
}
