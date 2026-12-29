// Does a security rule survive when it is added to a published feature while the feature's replacement waits for
// approval?
//
// Rules are copied from published features to their replacements by the reconcile job, and again by approval, from
// the features the approval ends. These tests add the rule in between, approve the replacement, and look for it as a
// caller with no grant. Everything runs in one transaction, which is rolled back.
//
// Run: npm run test:db -- --grep "rule added before approval"

import { expect } from 'chai';
import { randomBytes, randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { SubmissionUploadReviewScope, SubmissionUploadReviewStatus } from '../../models/submission-upload-review';
import { TeamAuthorizationRepository } from '../../repositories/authorization/team-authorization-repository';
import { SearchFeatureRepository } from '../../repositories/search-feature-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureIngestionService } from '../../services/ingestion/submission-feature-ingestion-service';
import { SubmissionUploadReconciliationService } from '../../services/reconciliation/submission-upload-reconciliation-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureSecurityService } from '../../services/submission-feature-security-service';
import { SubmissionValidationService } from '../../services/submission-validation-service';
import { SubmissionUploadReviewSecurityService } from '../../services/upload/submission-upload-review-security-service';
import { SubmissionUploadReviewService } from '../../services/upload/submission-upload-review-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { featureTypeIdByName } from '../helpers/test-feature-property-helpers';
import { createTestSubmission, createTestUploadWithFeatures } from '../helpers/test-submission-helpers';

const ROOST_TYPE = 'species_observation';

/** The features of one upload. */
interface UploadedFeatures {
  uploadId: string;
  survey: number;
  roost: number;
  /** A second survey no later upload carries, when asked for. */
  other?: number;
}

describe('Security rule added before approval (integration)', function () {
  this.timeout(60000);

  let connection: IDBConnection;
  let submissionId: number;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    const published = { status: 'published' as const, jobId: 'stub-job-id' };
    sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob').resolves(published);
    sinon.stub(SubmissionUploadService.dependencies, 'publishApproveSubmissionUploadJob').resolves(published);
    sinon.stub(SubmissionUploadService.dependencies, 'publishComputeSubmissionFeatureClosureJob').resolves(published);
    connection = getAPIUserDBConnection();
    await connection.open();
    submissionId = await createTestSubmission(connection);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /**
   * Process an upload of a survey with a roost under it, as the reconcile job does. It is ready for approval.
   *
   * @param {string} contentHash Content hash of both features; the hash of the upload they replace leaves them
   *   unmodified.
   * @param {string} [supersedes] A waiting upload this one replaces.
   * @param {boolean} [withOther] Also upload a second survey, which an upload without it leaves published.
   */
  async function processUpload(contentHash: string, supersedes?: string, withOther = false): Promise<UploadedFeatures> {
    const uploadId = await createTestUploadWithFeatures(connection, submissionId, ROOST_TYPE, [], 'indexed');
    if (supersedes) {
      await connection.sql(SQL`
        UPDATE submission_upload SET successor_submission_upload_id = ${uploadId}::uuid
        WHERE submission_upload_id = ${supersedes}::uuid;
      `);
    }
    const insert = async (sourceId: string, type: string, parent?: string): Promise<number> => {
      const result = await connection.sql(SQL`
        INSERT INTO submission_feature
          (submission_id, submission_upload_id, feature_type_id, source_id, content_hash, data, data_byte_size)
        VALUES (
          ${submissionId}, ${uploadId}::uuid, ${await featureTypeIdByName(connection, type)}, ${sourceId},
          ${contentHash}, ${JSON.stringify({ id: sourceId, type, properties: {}, parent })}::jsonb, 500
        )
        RETURNING submission_feature_id;
      `);
      return result.rows[0].submission_feature_id;
    };
    const survey = await insert('survey', 'survey');
    const roost = await insert('roost', ROOST_TYPE, 'survey');
    const other = withOther ? await insert('other-survey', 'survey') : undefined;

    const reconciliationService = new SubmissionUploadReconciliationService(connection);
    const predecessor = await reconciliationService.reconcileSubmissionFeatures(uploadId);
    expect(predecessor, 'the waiting upload this one replaces').to.equal(supersedes ?? null);
    await new SubmissionFeatureSecurityService(connection).copySubmissionFeatureSecurityToSuccessors(
      submissionId,
      uploadId,
      'baseline'
    );
    if (predecessor) {
      await reconciliationService.endPendingSubmissionFeatures(predecessor);
    }
    const validationService = new SubmissionValidationService(connection);
    const jobId = randomUUID();
    await validationService.createSubmissionValidation(uploadId, submissionId, jobId);
    await validationService.updateSubmissionValidationStatus(jobId, 'completed', {});

    return { uploadId, survey, roost, other };
  }

  /** Approve an upload, then do the closure job's work. */
  async function approve(uploadId: string): Promise<void> {
    const service = new SubmissionUploadService(connection);
    await service.updateSubmissionUploadDecision(uploadId, { decision: 'approved' });
    await service.applySubmissionUploadApproval(uploadId);
    await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);
  }

  /** Open a security review on an upload, as an administrator does. */
  async function openReview(uploadId: string): Promise<string> {
    const review = await new SubmissionUploadReviewService(connection).insertSubmissionUploadReview(submissionId, {
      submission_upload_id: uploadId,
      name: 'Manual review',
      description: null,
      scope: SubmissionUploadReviewScope.SECURITY,
      status: SubmissionUploadReviewStatus.IN_PROGRESS,
      requested_by: null
    });
    return review.submission_upload_review_id;
  }

  /** Add a rule to one feature through a new security review of the upload. */
  async function addExistingRule(uploadId: string, featureId: number, ruleId: number): Promise<void> {
    await new SubmissionUploadReviewSecurityService(connection).insertSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      uploadId,
      await openReview(uploadId),
      ruleId,
      [featureId]
    );
  }

  /** Add a new rule to one feature through a new security review of the upload. Returns the rule. */
  async function addRule(uploadId: string, featureId: number): Promise<number> {
    const rule = await connection.sql(SQL`
      INSERT INTO security_rule (name, description, security_category_id, is_active)
      VALUES (${`Roost rule ${randomUUID()}`}, 'Test rule',
        (SELECT min(security_category_id) FROM security_category WHERE record_end_date IS NULL), true)
      RETURNING security_rule_id;
    `);
    const ruleId: number = rule.rows[0].security_rule_id;
    await addExistingRule(uploadId, featureId, ruleId);
    return ruleId;
  }

  /** The rules assigned to one feature, read from the assignment bitmaps. */
  async function rulesOf(featureId: number): Promise<number[]> {
    const result = await connection.sql(SQL`
      SELECT
        ARRAY(
          SELECT assignment.security_rule_id FROM submission_upload_security_assignment assignment
          WHERE rb_contains(assignment.assigned_feature_ids, ${featureId}::integer)
          ORDER BY 1
        ) AS rule_ids;
    `);
    return result.rows[0].rule_ids;
  }

  /** The roosts of the submission an anonymous caller gets from search, and whether one opens by id. */
  async function seenByPublic(roostId: number): Promise<{ search: number[]; opens: boolean }> {
    const found = await new SearchFeatureRepository(connection).searchFeaturesByExpressionTree(
      ROOST_TYPE,
      null,
      undefined,
      { type: 'anonymous' },
      { submissionIds: [submissionId] }
    );
    const opens = await new TeamAuthorizationRepository(connection).isSubmissionFeatureAccessibleToUser(null, roostId);
    return { search: found.map((feature) => feature.submission_feature_id), opens };
  }

  /** The roosts of the submission that are published and not replaced. */
  async function publishedRoosts(): Promise<number[]> {
    const result = await connection.sql(SQL`
      SELECT sf.submission_feature_id
      FROM submission_feature sf
      JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
      WHERE sf.submission_id = ${submissionId}
        AND ft.name = ${ROOST_TYPE}
        AND sf.record_effective_date IS NOT NULL
        AND sf.record_end_date IS NULL
        AND sf.successor_submission_feature_id IS NULL
      ORDER BY 1;
    `);
    return result.rows.map((row) => row.submission_feature_id);
  }

  const hidden = { search: [], opens: false };

  for (const on of ['roost', 'survey'] as const) {
    it(`control: a rule added to the ${on} before the new upload is processed keeps the new roost hidden`, async () => {
      const first = await processUpload(randomBytes(32).toString('hex'));
      await approve(first.uploadId);
      expect(await seenByPublic(first.roost), 'before any rule').to.eql({ search: [first.roost], opens: true });

      await addRule(first.uploadId, first[on]);
      const second = await processUpload(randomBytes(32).toString('hex'));
      await approve(second.uploadId);

      expect(await seenByPublic(second.roost), 'the new roost').to.eql(hidden);
    });

    for (const change of ['modified', 'unmodified'] as const) {
      it(`a rule added to the ${on} while the ${change} replacement waits for approval keeps the new roost hidden`, async () => {
        const hash = randomBytes(32).toString('hex');
        const first = await processUpload(hash);
        await approve(first.uploadId);
        const second = await processUpload(change === 'unmodified' ? hash : randomBytes(32).toString('hex'));
        const outcome = await connection.sql(
          SQL`SELECT reconciliation FROM submission_feature WHERE submission_feature_id = ${second.roost};`
        );
        expect(outcome.rows[0].reconciliation).to.equal(change);

        await addRule(first.uploadId, first[on]);
        expect(await seenByPublic(first.roost), 'the published roost, once secured').to.eql(hidden);

        await approve(second.uploadId);

        expect(await seenByPublic(second.roost), 'the new roost').to.eql(hidden);
      });
    }
  }

  it('a rule added to the published roost keeps the roost of a newer upload hidden when that upload replaced a waiting one', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const second = await processUpload(randomBytes(32).toString('hex'));

    await addRule(first.uploadId, first.roost);

    // The third upload's baseline is the second upload's roost, which never had the rule.
    const third = await processUpload(randomBytes(32).toString('hex'), second.uploadId);
    const baseline = await connection.sql(
      SQL`SELECT baseline_submission_feature_id FROM submission_feature WHERE submission_feature_id = ${third.roost};`
    );
    expect(baseline.rows[0].baseline_submission_feature_id, 'baseline of the third roost').to.equal(second.roost);

    await approve(third.uploadId);

    expect(await seenByPublic(third.roost), 'the new roost').to.eql(hidden);
  });

  it('approval gives the replacement the rule under the review that added it', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const second = await processUpload(randomBytes(32).toString('hex'));
    const ruleId = await addRule(first.uploadId, first.roost);
    expect(await rulesOf(second.roost), 'before approval').to.eql([]);

    await approve(second.uploadId);

    expect(await rulesOf(second.roost), 'after approval').to.eql([ruleId]);
    const provenance = await connection.sql(SQL`
      SELECT
        (SELECT submission_upload_review_id FROM submission_upload_security_assignment
          WHERE rb_contains(assigned_feature_ids, ${first.roost}::integer)) AS published,
        (SELECT submission_upload_review_id FROM submission_upload_security_assignment
          WHERE rb_contains(assigned_feature_ids, ${second.roost}::integer)) AS replacement;
    `);
    expect(provenance.rows[0].replacement, 'review of the copied assignment').to.equal(provenance.rows[0].published);
  });

  it('approval puts back a rule removed from the replacement while the published roost still has it', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const ruleId = await addRule(first.uploadId, first.roost);
    const second = await processUpload(randomBytes(32).toString('hex'));
    expect(await rulesOf(second.roost), 'copied when the upload was processed').to.eql([ruleId]);

    await new SubmissionUploadReviewSecurityService(connection).deleteSubmissionUploadReviewSecurityRuleAssignments(
      submissionId,
      second.uploadId,
      await openReview(second.uploadId),
      ruleId,
      [second.roost]
    );
    expect(await rulesOf(second.roost), 'removed in the replacement review').to.eql([]);

    await approve(second.uploadId);

    expect(await rulesOf(second.roost), 'after approval').to.eql([ruleId]);
    expect(await seenByPublic(second.roost), 'the new roost').to.eql(hidden);
  });

  it('a rule removed from the published roost and from its replacement stays removed after approval', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const ruleId = await addRule(first.uploadId, first.roost);
    const second = await processUpload(randomBytes(32).toString('hex'));

    const reviewSecurityService = new SubmissionUploadReviewSecurityService(connection);
    for (const upload of [first, second]) {
      await reviewSecurityService.deleteSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        upload.uploadId,
        await openReview(upload.uploadId),
        ruleId,
        [upload.roost]
      );
    }

    await approve(second.uploadId);

    expect(await rulesOf(second.roost), 'after approval').to.eql([]);
    expect(await seenByPublic(second.roost), 'the new roost').to.eql({ search: [second.roost], opens: true });
  });

  it('a rule added through the old upload to a roost that was replaced is refused, not reported as saved', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const second = await processUpload(randomBytes(32).toString('hex'));
    await approve(second.uploadId);

    const outcome = await addRule(first.uploadId, first.roost).catch((error: unknown) => error);

    expect(outcome, 'the add').to.be.instanceOf(ApiConflictError);
    expect(await rulesOf(first.roost), 'the replaced roost').to.eql([]);
    expect(await rulesOf(second.roost), 'the new roost').to.eql([]);
  });

  it('a rule added to the whole of an upload that a newer upload replaced is refused, not reported as saved', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const ruleId = await addRule(first.uploadId, first.roost);
    const second = await processUpload(randomBytes(32).toString('hex'));
    await approve(second.uploadId);
    const rulesBefore = await rulesOf(second.roost);

    // No identifiers and no expression: every current feature of the upload. It has none left.
    const outcome = await new SubmissionUploadReviewSecurityService(connection)
      .insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        first.uploadId,
        await openReview(first.uploadId),
        ruleId,
        []
      )
      .catch((error: unknown) => error);

    expect(outcome, 'the add').to.be.instanceOf(ApiConflictError);
    expect(await rulesOf(second.roost), 'the new roost').to.eql(rulesBefore);
  });

  it('a rule added to the whole of an upload that a newer upload replaced part of is refused, and is saved by identifier', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'), undefined, true);
    await approve(first.uploadId);
    const ruleId = await addRule(first.uploadId, first.roost);
    const second = await processUpload(randomBytes(32).toString('hex'));
    await approve(second.uploadId);
    const other = first.other as number;
    expect(await rulesOf(other), 'the survey still published by the first upload').to.eql([]);

    // No identifiers and no expression. The upload still has a current feature, and others were replaced.
    const outcome = await new SubmissionUploadReviewSecurityService(connection)
      .insertSubmissionUploadReviewSecurityRuleAssignments(
        submissionId,
        first.uploadId,
        await openReview(first.uploadId),
        ruleId,
        []
      )
      .catch((error: unknown) => error);

    expect(outcome, 'the add to the whole upload').to.be.instanceOf(ApiConflictError);
    expect(await rulesOf(other), 'after the refused add').to.eql([]);

    await addExistingRule(first.uploadId, other, ruleId);

    expect(await rulesOf(other), 'after the add by identifier').to.eql([ruleId]);
  });

  it('an upload is not processed over a waiting upload that holds a rule not yet in effect', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const second = await processUpload(randomBytes(32).toString('hex'));
    const ruleId = await addRule(second.uploadId, second.roost);
    await connection.sql(SQL`
      UPDATE submission_upload_security_assignment SET record_effective_date = now() + interval '2 days'
      WHERE security_rule_id = ${ruleId};
    `);

    // Processing ends the waiting upload's features. Approval copies from the published roost, which has no rule.
    const outcome = await processUpload(randomBytes(32).toString('hex'), second.uploadId).catch(
      (error: unknown) => error
    );

    expect(outcome, 'the copy').to.be.instanceOf(ApiConflictError);
    expect(await rulesOf(second.roost), 'the waiting roost').to.eql([ruleId]);
  });

  it('a rule added to a waiting upload that a newer upload superseded is refused, not reported as saved', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const second = await processUpload(randomBytes(32).toString('hex'));
    const third = await processUpload(randomBytes(32).toString('hex'), second.uploadId);

    // The second upload's roost ended when the third was processed. It has no successor link: the third's roost
    // names it as its baseline.
    const outcome = await addRule(second.uploadId, second.roost).catch((error: unknown) => error);

    expect(outcome, 'the add').to.be.instanceOf(ApiConflictError);
    expect(await rulesOf(second.roost), 'the superseded roost').to.eql([]);
    expect(await rulesOf(third.roost), 'the roost that superseded it').to.eql([]);
  });

  for (const selection of ['only the deleted roost', 'the deleted roost and a current one'] as const) {
    it(`a rule added to ${selection} after a retry loaded the upload again is refused, and nothing is saved`, async () => {
      // The reviewer loaded the roost an attempt saved. The attempt failed, and the retry saved it under a new id.
      const uploadId = await createTestUploadWithFeatures(connection, submissionId, ROOST_TYPE, [], 'indexed');
      const ingestionService = new SubmissionFeatureIngestionService(connection);
      const ingestRoost = async (): Promise<number> => {
        const roost = { id: 'roost', type: ROOST_TYPE, properties: {}, content: [], parent: null };
        const types = await ingestionService.getKnownFeatureTypeMap();
        await ingestionService.ingestFeatureBatch(submissionId, uploadId, [roost], types);
        const saved = await connection.sql(
          SQL`SELECT submission_feature_id FROM submission_feature WHERE submission_upload_id = ${uploadId}::uuid;`
        );
        return saved.rows[0].submission_feature_id;
      };
      const deletedRoost = await ingestRoost();
      await ingestionService.deleteSubmissionFeaturesBySubmissionUploadId(uploadId);
      const currentRoost = await ingestRoost();
      expect(currentRoost, 'the roost of the retry').not.to.equal(deletedRoost);
      const rule = await connection.sql(
        SQL`SELECT min(security_rule_id) AS security_rule_id FROM security_rule WHERE record_end_date IS NULL;`
      );

      const outcome = await new SubmissionUploadReviewSecurityService(connection)
        .insertSubmissionUploadReviewSecurityRuleAssignments(
          submissionId,
          uploadId,
          await openReview(uploadId),
          rule.rows[0].security_rule_id,
          selection === 'only the deleted roost' ? [deletedRoost] : [currentRoost, deletedRoost]
        )
        .catch((error: unknown) => error);

      expect(outcome, 'the add').to.be.instanceOf(ApiConflictError);
      expect(await rulesOf(deletedRoost), 'the deleted roost').to.eql([]);
      expect(await rulesOf(currentRoost), 'the current roost').to.eql([]);
    });
  }

  it('approval is refused, and publishes nothing, while the published roost holds a rule that is not yet in effect', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const second = await processUpload(randomBytes(32).toString('hex'));
    const ruleId = await addRule(first.uploadId, first.roost);
    // No API sets a later effective date, but stored rows can carry one.
    await connection.sql(SQL`
      UPDATE submission_upload_security_assignment SET record_effective_date = now() + interval '2 days'
      WHERE security_rule_id = ${ruleId};
    `);

    const outcome = await approve(second.uploadId).catch((error: unknown) => error);

    // Approved, the new roost would be published without the rule on the day it takes effect.
    expect(outcome, 'the approval').to.be.instanceOf(ApiConflictError);
    expect(await publishedRoosts(), 'the published roost').to.eql([first.roost]);
    expect(await rulesOf(second.roost), 'the new roost').to.eql([]);
  });

  it('approval is refused while the replacement holds, from a later date, a rule the published roost has now', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const second = await processUpload(randomBytes(32).toString('hex'));
    // The replacement gets the rule under its own review, from a later date.
    const ruleId = await addRule(second.uploadId, second.roost);
    await connection.sql(SQL`
      UPDATE submission_upload_security_assignment SET record_effective_date = now() + interval '2 days'
      WHERE security_rule_id = ${ruleId};
    `);
    await addExistingRule(first.uploadId, first.roost, ruleId);

    const outcome = await approve(second.uploadId).catch((error: unknown) => error);

    // Copying would take the roost out of the row that secures it from the later date.
    expect(outcome, 'the approval').to.be.instanceOf(ApiConflictError);
    expect(await publishedRoosts(), 'the published roost').to.eql([first.roost]);
    expect(await rulesOf(second.roost), 'the new roost').to.eql([ruleId]);
  });

  it('a rule whose assignment ended and was added again to the published roost reaches a replacement that holds only the ended one', async () => {
    const first = await processUpload(randomBytes(32).toString('hex'));
    await approve(first.uploadId);
    const ruleId = await addRule(first.uploadId, first.roost);
    const second = await processUpload(randomBytes(32).toString('hex'));

    // The assignment ends on both roosts: no API sets an end date, but stored rows can carry one.
    await connection.sql(SQL`
      UPDATE submission_upload_security_assignment
      SET record_effective_date = now() - interval '2 days', record_end_date = now() - interval '1 day'
      WHERE security_rule_id = ${ruleId};
    `);
    await addExistingRule(first.uploadId, first.roost, ruleId);
    expect(await seenByPublic(first.roost), 'the published roost, secured again').to.eql(hidden);

    await approve(second.uploadId);

    expect(await seenByPublic(second.roost), 'the new roost').to.eql(hidden);
    // The roost has left the ended row: it is in one bitmap row for the rule.
    expect(await rulesOf(second.roost), 'after approval').to.eql([ruleId]);
  });
});
