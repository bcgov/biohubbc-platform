import { IDBConnection } from '../database/db';
import { ApiConflictError } from '../errors/api-error';
import {
  DeleteSubmissionFeatureSecurity,
  DeleteSubmissionFeatureSecurityRules,
  InsertSubmissionFeatureSecurity,
  NormalizedInsertScreenedSubmissionFeatureSecurity,
  NormalizedSubmissionFeatureSecurityFeatureScope,
  NormalizedSubmissionFeatureSecurityRulesFilters,
  SubmissionFeatureSecurityCopyFrom,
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
   * Run twice for an upload, because a rule can be added to a published feature at any time until it is replaced:
   *
   * - by the reconcile job, from each occurrence's baseline (`baseline`), so the upload's reviewers see the rules it
   *   inherits. Must run after reconciliation has stored each occurrence's baseline, in the same transaction.
   * - by approval, from the published feature each occurrence replaces (`published`), in the transaction that ends
   *   those features and before it does. Approval can come long after reconciliation, and the baseline of an upload
   *   that superseded a waiting one is not a published feature. Without this run, a rule added to a published
   *   feature in between would stay on the feature approval ends, and its replacement would be published without
   *   it. The caller holds the submission's feature-state lock.
   *
   * A replacement that holds a rule only in a row that has ended is not secured by it, so the copy gives it the
   * rule again and it leaves that row.
   *
   * The copy only adds. A rule a reviewer removed from a replacement comes back at approval while the published
   * feature still has it: nothing records that the removal was meant, and hiding too much is the safe side. To
   * publish the replacement without the rule, remove it from the published feature too, or after approval.
   *
   * Takes the coverage lock, then the assignment locks of the successor upload and of every upload that holds a
   * feature rules are copied from ({@link lockSecurityAssignmentCopy}), and recomputes the coverage of the upload's
   * assignment bitmaps in the same transaction. The repository write changes the successor upload's assignment
   * bitmaps.
   *
   * The copy is refused, and nothing is written, when the successors of one rule and source would need two date
   * pairs: an assignment row has one, and widening it would secure features for longer than their own assignment.
   * It is refused too when a rule it would have to carry or move is not yet in effect: on a feature rules are copied
   * from, or on a successor the copy secures. The copy writes rows that are effective now, so it could only drop
   * that rule, and the successor would be published without it when its date came. A refused approval leaves the
   * upload unpublished; a refused reconciliation fails the upload's job.
   *
   * @param {number} submissionId Submission that owns the upload.
   * @param {string} submissionUploadId Pending successor upload identifier.
   * @param {SubmissionFeatureSecurityCopyFrom} copyFrom Which feature each occurrence takes its rules from.
   * @returns {Promise<void>} Resolves after missing inherited assignments have been inserted.
   * @throws {ApiConflictError} When the predecessor rows of one rule and source have different end dates, the
   *   upload's own row for them has other dates, or a rule concerned is not yet in effect.
   * @memberof SubmissionFeatureSecurityService
   */
  async copySubmissionFeatureSecurityToSuccessors(
    submissionId: number,
    submissionUploadId: string,
    copyFrom: SubmissionFeatureSecurityCopyFrom
  ): Promise<void> {
    // No wait limit, because this runs in a job.
    await this.lockSecurityAssignmentCopy(submissionId, submissionUploadId, copyFrom);
    const refused = await this.submissionFeatureSecurityRepository.copySubmissionFeatureSecurityToSuccessors(
      submissionUploadId,
      copyFrom
    );
    if (refused.length) {
      throw new ApiConflictError(
        'Security rules cannot be copied to the replacement upload: their assignments have different dates or are not yet in effect',
        [{ securityRuleIds: this.getDistinctSecurityRuleIds(refused) }]
      );
    }
    // A second statement: the copy can empty a bitmap row but cannot also delete it.
    await this.submissionFeatureSecurityRepository.deleteEmptySubmissionUploadSecurityAssignments(submissionUploadId);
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
   * Assign prevalidated rules to current upload features with review provenance. The repository write changes
   * the upload's assignment bitmaps; bitmap rows it leaves empty are then deleted, and the coverage of the upload's
   * rows for these rules is recomputed, even when every assignment already exists: coverage depends on the closure
   * too, and a row whose coverage is already right is not rewritten.
   *
   * The add is refused, and nothing is written, when the review's own assignment row for one of the rules would gain
   * a feature and is not open (not yet in effect, or with an end date). An assignment row has one date pair, so making
   * it open would secure again every other feature it holds, and a feature the add never named could then anchor a
   * scope grant.
   *
   * The add is also refused when a newer upload has replaced what it names, because the write selects features with
   * no end date: it would skip the replaced ones and report success, and the features that replaced them would stay
   * without the rule. That is when every feature of the upload has ended (a newer upload superseded it while it
   * waited, or replaced all it published), and when a feature the selection can include was replaced at approval:
   * one of the features named by identifier, or, for a selection by expression or of the whole upload, any feature
   * of the upload. So once a newer upload has replaced part of an upload, a rule is added to the rest of it by
   * identifier, or in the newer upload's review. A feature that ended with no successor is skipped as before.
   *
   * It is refused too when a feature named by identifier no longer exists in any upload: ingestion deleted it after a
   * failed attempt, and the retry loads it again under a new identifier. An identifier from another upload is skipped.
   *
   * @param {InsertSubmissionFeatureSecurity} input Upload boundary, feature selection, and mutation inputs.
   * @returns {Promise<void>} Resolves after persisting the mutation.
   * @throws {ApiConflictError} When a lock is not granted within `SECURITY_COVERAGE_LOCK_TIMEOUT`, the review's
   *   assignment row for a rule is not open, a newer upload has replaced the upload or a feature the selection can
   *   include, or a named feature has been deleted.
   */
  async insertSubmissionFeatureSecurity(input: InsertSubmissionFeatureSecurity): Promise<void> {
    const featureScope = await this.normalizeSubmissionFeatureSecurityFeatureScope(input.featureScope);
    const normalizedInput = { ...input, featureScope };

    await this.lockSecurityAssignmentWriteForRequest(input.submissionId, input.submissionUploadId);
    // Read under the upload's assignment lock. An approval or a reconciliation that replaces this upload's features
    // holds it from its copy until it commits, so what is not replaced here is not replaced before this add commits.
    const replaced = await this.submissionFeatureSecurityRepository.getSubmissionFeatureSecurityReplacedState(
      input.submissionUploadId,
      featureScope.submissionFeatureIds
    );
    if (replaced.upload_ended || replaced.selection_replaced) {
      throw new ApiConflictError(
        'The rule cannot be added: this upload has no current features, or features in the selection were replaced, by a newer upload or by loading this upload again. Reload the page and select the individual features to secure, or add the rule in the newer upload',
        [{ uploadEnded: replaced.upload_ended, selectionReplaced: replaced.selection_replaced }]
      );
    }
    const refused = await this.submissionFeatureSecurityRepository.insertSubmissionFeatureSecurity(normalizedInput);
    if (refused.length) {
      throw new ApiConflictError(
        "The rule cannot be added under this review: the review's assignment of the rule has ended or is not yet in effect",
        [{ securityRuleIds: this.getDistinctSecurityRuleIds(refused) }]
      );
    }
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
   * repository write changes the upload's assignment bitmaps; bitmap rows it leaves empty are then deleted, and the
   * coverage of the upload's rows is recomputed.
   *
   * The screening is refused, and nothing is written, when the event's own assignment row for a rule would gain a
   * feature and is not open, for the reason given on {@link insertSubmissionFeatureSecurity}.
   *
   * @param {NormalizedInsertScreenedSubmissionFeatureSecurity} input Upload boundary, screened rules, and event.
   * @returns {Promise<SubmissionFeatureSecurityScreeningResult>} Counts of matched features and new assignments.
   * @throws {ApiConflictError} When the event's assignment row for a rule is not open.
   */
  async insertScreenedSubmissionFeatureSecurity(
    input: NormalizedInsertScreenedSubmissionFeatureSecurity
  ): Promise<SubmissionFeatureSecurityScreeningResult> {
    // No wait limit, because this runs in a job.
    await this.lockSecurityAssignmentWrite(input.submissionId, input.submissionUploadId);
    const { refused_rule_ids: refusedRuleIds, ...result } =
      await this.submissionFeatureSecurityRepository.insertScreenedSubmissionFeatureSecurity(input);
    if (refusedRuleIds.length) {
      throw new ApiConflictError(
        "Screened rules cannot be assigned: the screening event's assignment of a rule has ended or is not yet in effect",
        [{ securityRuleIds: refusedRuleIds }]
      );
    }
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
   * write changes the upload's assignment bitmaps; bitmap rows it leaves empty are then deleted, and the coverage
   * of the upload's rows for these rules is recomputed, even when no assignment was removed.
   *
   * @param {DeleteSubmissionFeatureSecurityRules} input Upload boundary, feature selection, and mutation inputs.
   * @returns {Promise<void>} Resolves after persisting the mutation.
   * @throws {ApiConflictError} When a lock is not granted within `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   */
  async deleteSubmissionFeatureSecurityRules(input: DeleteSubmissionFeatureSecurityRules): Promise<void> {
    const featureScope = await this.normalizeSubmissionFeatureSecurityFeatureScope(input.featureScope);
    const normalizedInput = { ...input, featureScope };

    await this.lockSecurityAssignmentWriteForRequest(input.submissionId, input.submissionUploadId);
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
   * Clear all direct assignments from current upload features. The repository write changes the upload's
   * assignment bitmaps; bitmap rows it leaves empty are then deleted, and the coverage of the upload's rows is
   * recomputed for the rules that lost a feature. A reset names no rules, and recomputing every rule of the upload
   * would cost the request too much.
   *
   * @param {DeleteSubmissionFeatureSecurity} input Upload boundary, feature selection, and mutation inputs.
   * @returns {Promise<void>} Resolves after persisting the mutation.
   * @throws {ApiConflictError} When a lock is not granted within `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   */
  async deleteSubmissionFeatureSecurity(input: DeleteSubmissionFeatureSecurity): Promise<void> {
    const featureScope = await this.normalizeSubmissionFeatureSecurityFeatureScope(input.featureScope);
    const normalizedInput = { ...input, featureScope };

    await this.lockSecurityAssignmentWriteForRequest(input.submissionId, input.submissionUploadId);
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
   * Called by `SubmissionFeatureClosureService.computeClosureForSubmission`, in the transaction that rebuilt the
   * closure and after the rebuild; nothing else calls it. The exclusive lock waits for every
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
   * Lock an upload's assignments before its never-published features are deleted, and refuse when a rule names one.
   *
   * A bitmap has no foreign key on the ids inside it, so the database does not stop the delete. Ingesting the upload
   * again would give the feature a new id, and the rule would be lost.
   *
   * Call in the transaction that deletes, before the delete. A rule add that started first has committed when this
   * reads. One that names a deleted feature and starts later waits until the delete commits, and is then refused
   * because the feature is gone, also when a retry has since loaded the upload again
   * ({@link insertSubmissionFeatureSecurity}).
   *
   * Takes no coverage lock, because it changes no assignment. No wait limit, because this runs in a job.
   *
   * @param {string} submissionUploadId Upload whose never-published features are about to be deleted.
   * @returns {Promise<void>} Resolves when no rule names a feature the delete would remove.
   * @throws {ApiConflictError} When a rule names one of those features.
   * @memberof SubmissionFeatureSecurityService
   */
  async lockSubmissionFeatureSecurityForFeatureDelete(submissionUploadId: string): Promise<void> {
    await this.submissionFeatureSecurityRepository.lockSecurityAssignmentUpload(submissionUploadId);
    const rules = await this.submissionFeatureSecurityRepository.getUnpublishedSubmissionFeatureSecurityRules(
      submissionUploadId
    );
    if (rules.length) {
      throw new ApiConflictError('The features of this upload cannot be deleted: a security rule is assigned to them', [
        { securityRuleIds: this.getDistinctSecurityRuleIds(rules) }
      ]);
    }
  }

  /**
   * Take the two locks every writer of an upload's assignments holds, in the one order all of them use: the
   * submission's coverage lock, shared, then the upload's assignment lock.
   *
   * Call before the first statement that reads or writes the upload's assignments. Waiting for the coverage lock
   * while holding assignment rows could deadlock with the closure job, which updates those rows. No
   * constraint keeps a feature in one source's bitmap per rule, so the assignment lock does: the writer statements
   * read the upload's bitmaps and write them back, so a writer that started beside another could assign one feature
   * under two sources, or write back a feature the other had just removed. Holding it to the end of the transaction
   * also means the coverage recompute that follows sees no half-finished write of the upload.
   *
   * @param {number} submissionId Submission that owns the upload.
   * @param {string} submissionUploadId Upload whose assignments the caller changes.
   * @returns {Promise<void>}
   */
  private async lockSecurityAssignmentWrite(submissionId: number, submissionUploadId: string): Promise<void> {
    await this.submissionFeatureSecurityRepository.lockSecurityCoverage(submissionId, 'shared');
    await this.submissionFeatureSecurityRepository.lockSecurityAssignmentUpload(submissionUploadId);
  }

  /**
   * Take the locks the successor copy holds: the submission's coverage lock, shared, then the assignment lock of the
   * successor upload and of every upload that holds one of its baselines.
   *
   * The copy writes the successor upload's bitmaps and reads the baselines' uploads' bitmaps. Without the baselines'
   * locks, a review that adds a rule to a baseline could commit after the copy statement's snapshot: the successor
   * would not get the rule, and once the successor is approved the feature would be published without it. With them,
   * such an add has either committed before the copy reads (each lock is its own statement, so the copy statement
   * that follows sees it) or waits until the copy's transaction ends.
   *
   * The upload locks are taken one statement at a time in the order the repository returns, the uuid order, so two
   * copies that share uploads cannot deadlock each other. Every other writer holds one upload lock and waits for no
   * second one, so it cannot be part of a cycle either.
   *
   * @param {number} submissionId Submission that owns the uploads.
   * @param {string} submissionUploadId Pending successor upload.
   * @param {SubmissionFeatureSecurityCopyFrom} copyFrom Which feature each occurrence takes its rules from.
   * @returns {Promise<void>}
   */
  private async lockSecurityAssignmentCopy(
    submissionId: number,
    submissionUploadId: string,
    copyFrom: SubmissionFeatureSecurityCopyFrom
  ): Promise<void> {
    await this.submissionFeatureSecurityRepository.lockSecurityCoverage(submissionId, 'shared');
    const uploads = await this.submissionFeatureSecurityRepository.getSubmissionFeatureSecurityCopyLockUploads(
      submissionUploadId,
      copyFrom
    );
    for (const upload of uploads) {
      await this.submissionFeatureSecurityRepository.lockSecurityAssignmentUpload(upload.submission_upload_id);
    }
  }

  /**
   * {@link lockSecurityAssignmentWrite} for a request, which waits a limited time for each lock: the closure job
   * can hold the coverage lock, and screening the assignment lock, for longer than the gateway waits.
   *
   * @param {number} submissionId Submission that owns the upload.
   * @param {string} submissionUploadId Upload whose assignments the request changes.
   * @returns {Promise<void>}
   * @throws {ApiConflictError} When a lock is not granted within `SECURITY_COVERAGE_LOCK_TIMEOUT`.
   */
  private async lockSecurityAssignmentWriteForRequest(submissionId: number, submissionUploadId: string): Promise<void> {
    await this.submissionFeatureSecurityRepository.setSecurityCoverageLockTimeout();
    await this.lockSecurityAssignmentWrite(submissionId, submissionUploadId);
  }

  /**
   * The rules behind a refusal, each once and in id order, for the error a caller reads.
   *
   * @param {{ security_rule_id: number }[]} refused Rows that caused the refusal.
   * @returns {number[]} Distinct rule ids, ascending.
   */
  private getDistinctSecurityRuleIds(refused: { security_rule_id: number }[]): number[] {
    return [...new Set(refused.map((rule) => rule.security_rule_id))].sort((a, b) => a - b);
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
