// Regression tests for SIMSBIOHUB-1215 — rules on a data request's policy.
//
//   - A request approved before requests were fulfilled through downloads still has a `team_policy`
//     row. When it leaves `approved` its search grant is withdrawn for good: the row is ended, so
//     approving it again grants nothing in search and stages a release.
//   - A release applies allow statements only, so a data request's policy cannot hold a deny
//     statement.
//   - A request created before that rule can already hold a deny statement. A release would not
//     apply it, so the request cannot be approved until the statement is removed.
//   - A release applies a statement by feature type and expression only, so a data request's
//     policy cannot hold a statement whose URN names a submission or a feature, and a request that
//     already holds one cannot be approved until the statement is removed. The policy of a
//     download that is not a data request's is not held to either rule.
//   - A request's team receives data through a release, so a request's policy cannot be linked to a
//     team through the service.
//
// The test connection is the API user, a non-admin. A test acts as a system admin by giving that
// user the `System Administrator` role inside its transaction, and stops by removing it.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ensureHTTPError } from '../../errors/http-error';
import { DataRequest } from '../../models/data-request';
import { ExpressionTree } from '../../models/expression-tree';
import { PolicyStatus } from '../../models/policy';
import { PolicyEffect, PolicyStatement } from '../../models/policy-statement';
import { PolicyService } from '../../services/access-policy/policy-service';
import { PolicyStatementService } from '../../services/access-policy/policy-statement-service';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { TeamPolicyService } from '../../services/access-policy/team-policy-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';
import {
  addTeamMember,
  createPolicy,
  createPolicyStatement,
  createTeam,
  createTeamPolicy
} from '../helpers/test-rbac-helpers';
import { createTestFeature, createTestSubmission } from '../helpers/test-submission-helpers';

describe('Data request policy rules (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // pg-boss is not running in the `make test-db` environment, and the transaction is rolled back.
    sinon
      .stub(DownloadService.dependencies, 'publishProcessDownloadJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(TagRuleEvaluationService.dependencies, 'publishEvaluateTicketTagRulesJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  /** Run an action with the test user holding the System Administrator role, then remove the role. */
  async function asSystemAdmin<T>(action: () => Promise<T>): Promise<T> {
    const granted = await connection.sql(SQL`
      INSERT INTO system_user_role (system_user_id, system_role_id)
      SELECT ${connection.systemUserId()}, system_role_id
      FROM system_role
      WHERE name = 'System Administrator';
    `);
    expect(granted.rowCount, 'System Administrator role row').to.equal(1);

    const removeRole = () =>
      connection.sql(SQL`
        DELETE FROM system_user_role
        WHERE system_user_id = ${connection.systemUserId()}
          AND system_role_id = (SELECT system_role_id FROM system_role WHERE name = 'System Administrator');
      `);

    let result: T;
    try {
      result = await action();
    } catch (error) {
      // The caller asserts on the action's error. A 409 leaves the transaction usable, so the role must still go.
      await removeRole().catch(() => undefined);
      throw error;
    }
    await removeRole();
    return result;
  }

  /**
   * Create a `requested` request for surveys on a new ticket, with an optional expression. The
   * requester and only member of the requesting team is the test user.
   */
  async function createRequest(expression: ExpressionTree | null = null): Promise<DataRequest> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Data request policy rules ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a data request policy rules test',
      priority: 'medium'
    });
    const requester = connection.systemUserId();

    return new DataRequestService(connection).createDataRequestForTicket(ticket.ticket_id, {
      reason: 'Policy rules test request',
      requested_by: requester,
      system_user_ids: [requester],
      featureTypes: ['survey'],
      expression
    });
  }

  /** Set a request's status the way the status route does: as a system admin, through the service. */
  async function moveStatus(dataRequestId: string, status: PolicyStatus): Promise<DataRequest> {
    return asSystemAdmin(() => new DataRequestService(connection).updateDataRequestStatus(dataRequestId, status));
  }

  /** The active statements of a policy, read through the service. */
  async function statements(policyId: string): Promise<PolicyStatement[]> {
    return new PolicyStatementService(connection).getPolicyStatements(policyId);
  }

  /** The ids of every version of a download, read below the service. */
  async function versionIds(downloadId: string): Promise<string[]> {
    const result = await connection.sql(SQL`
      SELECT download_version_id FROM download_version WHERE download_id = ${downloadId};
    `);
    return result.rows.map((row) => row.download_version_id as string);
  }

  /** How many search grants (`team_security_scope` rows) a team holds through a policy's statements. */
  async function countTeamGrantsForPolicy(teamId: string, policyId: string): Promise<number> {
    const result = await connection.sql(SQL`
      SELECT count(DISTINCT tss.security_scope_id)::integer AS count
      FROM team_security_scope tss
      JOIN policy_statement ps USING (security_scope_id)
      WHERE tss.team_id = ${teamId}
        AND ps.policy_id = ${policyId}
        AND ps.record_end_date IS NULL;
    `);
    return result.rows[0].count;
  }

  /** How many active `team_policy` rows link a policy to any team. */
  async function countActiveTeamPolicies(policyId: string): Promise<number> {
    const result = await connection.sql(SQL`
      SELECT count(*)::integer AS count
      FROM team_policy
      WHERE policy_id = ${policyId}
        AND record_end_date IS NULL;
    `);
    return result.rows[0].count;
  }

  /** Assert the call rejects with an error the API maps to the given HTTP status. */
  async function expectHttpStatus(call: () => Promise<unknown>, status: number, label: string): Promise<void> {
    let error: unknown;
    let resolved = false;
    try {
      await call();
      resolved = true;
    } catch (caught) {
      error = caught;
    }
    expect(resolved, `${label} should reject, but it resolved`).to.equal(false);
    expect(ensureHTTPError(error).status, `${label} should answer ${status}`).to.equal(status);
  }

  // ── A request approved before the migration ──────────────────────────

  describe('a request approved before requests were fulfilled through downloads', () => {
    it('loses its search grant and its team_policy row when it leaves approved, and approving it again grants nothing in search and stages one release', async () => {
      // Features the request's allow statement selects.
      const surveyName = `dr-rules-legacy-${randomUUID()}`;
      const submissionId = await createTestSubmission(connection);
      await createTestFeature(connection, submissionId, 'survey', { name: surveyName });

      const dataRequest = await createRequest({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 31,
            blueprint_feature_type_property_id: 70,
            operator: 'Equals',
            value: surveyName
          }
        ]
      });
      const policyId = dataRequest.policy_id;

      // The shape the migration left an approved request in: its policy linked to a second team the
      // requester is on, and approved, so that team holds the policy's search grant. The link is
      // inserted while the policy is `reviewed` and the policy is then approved below the request,
      // so the real fan-out writes the grant and no release is staged.
      const policyService = new PolicyService(connection);
      await policyService.updatePolicyStatus(policyId, 'reviewed');
      const legacyTeamId = await createTeam(connection, `dr-rules-legacy-team-${randomUUID().slice(0, 8)}`);
      await addTeamMember(connection, legacyTeamId, connection.systemUserId());
      await createTeamPolicy(connection, legacyTeamId, policyId);
      await policyService.updatePolicyStatus(policyId, 'approved');

      expect(await countTeamGrantsForPolicy(legacyTeamId, policyId), 'the legacy search grant').to.equal(1);
      expect(await countActiveTeamPolicies(policyId), 'the legacy team_policy row').to.equal(1);
      expect(await versionIds(dataRequest.download_id), 'a legacy approved request has no release').to.deep.equal([]);

      // Leaving approved withdraws the grant for good.
      const reset = await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(reset.status).to.equal('reviewed');
      expect(await countTeamGrantsForPolicy(legacyTeamId, policyId), 'the search grant after the reset').to.equal(0);
      expect(await countActiveTeamPolicies(policyId), 'active team_policy rows after the reset').to.equal(0);

      // Approving again grants nothing in search and stages a release.
      const approved = await moveStatus(dataRequest.data_request_id, 'approved');
      expect(approved.status).to.equal('approved');
      expect(await countTeamGrantsForPolicy(legacyTeamId, policyId), 'the search grant after re-approval').to.equal(0);
      expect(await countActiveTeamPolicies(policyId), 'active team_policy rows after re-approval').to.equal(0);
      expect(await versionIds(dataRequest.download_id), 'releases staged by the re-approval').to.have.length(1);
    });
  });

  // ── Deny statements ──────────────────────────────────────────────────

  describe('a deny statement on a data request’s policy', () => {
    it('is refused with a 409 when created on a data request’s policy, and no row is written', async () => {
      const dataRequest = await createRequest();
      const before = await statements(dataRequest.policy_id);

      await expectHttpStatus(
        () =>
          new PolicyStatementService(connection).createPolicyStatement({
            policy_id: dataRequest.policy_id,
            effect: PolicyEffect.DENY,
            submission_feature_urn: 'urn:*:telemetry:*'
          }),
        409,
        'createPolicyStatement(deny) on a data request’s policy'
      );

      expect(await statements(dataRequest.policy_id), 'the policy’s statements').to.deep.equal(before);
      const stored = await connection.sql(SQL`
        SELECT count(*)::integer AS count
        FROM policy_statement
        WHERE policy_id = ${dataRequest.policy_id}
          AND effect = 'deny';
      `);
      expect(stored.rows[0].count, 'deny rows stored for the policy').to.equal(0);
    });

    it('is refused with a 409 when one of the request’s allow statements is changed to deny, and the statement stays allow', async () => {
      const dataRequest = await createRequest();
      const [statement] = await statements(dataRequest.policy_id);
      expect(statement.effect, 'the request’s statement').to.equal(PolicyEffect.ALLOW);

      await expectHttpStatus(
        () =>
          new PolicyStatementService(connection).updatePolicyStatement(statement.policy_statement_id, {
            effect: PolicyEffect.DENY
          }),
        409,
        'updatePolicyStatement({ effect: deny }) on a data request’s policy'
      );

      const [read] = await statements(dataRequest.policy_id);
      expect(read.policy_statement_id).to.equal(statement.policy_statement_id);
      expect(read.effect, 'the statement after the refusal').to.equal(PolicyEffect.ALLOW);
    });

    it('does not stop an allow statement being created on a data request’s policy', async () => {
      const dataRequest = await createRequest();

      const created = await new PolicyStatementService(connection).createPolicyStatement({
        policy_id: dataRequest.policy_id,
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:*:telemetry:*'
      });

      expect(created.effect).to.equal(PolicyEffect.ALLOW);
      expect(
        (await statements(dataRequest.policy_id)).map((statement) => statement.submission_feature_urn)
      ).to.have.members(['urn:*:survey:*', 'urn:*:telemetry:*']);
    });

    it('is still created on a policy no data request owns', async () => {
      // A request exists alongside, so the guard's answer is this policy's own.
      await createRequest();
      const policyId = await createPolicy(connection, `dr-rules-no-request-${randomUUID().slice(0, 8)}`, 'requested');

      const created = await new PolicyStatementService(connection).createPolicyStatement({
        policy_id: policyId,
        effect: PolicyEffect.DENY,
        submission_feature_urn: 'urn:*:survey:*'
      });

      expect(created.effect).to.equal(PolicyEffect.DENY);
      expect((await statements(policyId)).map((statement) => statement.policy_statement_id)).to.deep.equal([
        created.policy_statement_id
      ]);
    });
  });

  // ── A deny statement already stored ──────────────────────────────────

  describe('a deny statement already stored on a data request’s policy', () => {
    /** Store a deny statement below the service, as a request created before the service refused one has it. */
    async function storeDenyStatement(policyId: string): Promise<string> {
      return createPolicyStatement(connection, policyId, 'urn:*:telemetry:*', PolicyEffect.DENY);
    }

    it('refuses the approval that would stage a release with a 409 and writes nothing, until the statement is ended', async () => {
      const dataRequest = await createRequest();
      const denyStatementId = await storeDenyStatement(dataRequest.policy_id);
      await moveStatus(dataRequest.data_request_id, 'reviewed');

      await expectHttpStatus(
        () => moveStatus(dataRequest.data_request_id, 'approved'),
        409,
        'updateDataRequestStatus(approved) with a deny statement on the policy'
      );

      const refused = await new DataRequestService(connection).getDataRequestById(dataRequest.data_request_id);
      expect(refused.status, 'the status after the refusal').to.equal('reviewed');
      expect(await versionIds(dataRequest.download_id), 'releases after the refusal').to.deep.equal([]);

      // The admin removes the deny statement; the same approval then stages a release.
      await connection.sql(SQL`
        UPDATE policy_statement
        SET record_end_date = now()
        WHERE policy_statement_id = ${denyStatementId};
      `);

      const approved = await moveStatus(dataRequest.data_request_id, 'approved');
      expect(approved.status).to.equal('approved');
      expect(await versionIds(dataRequest.download_id), 'releases staged by the approval').to.have.length(1);
    });

    it('does not stop the request being reviewed or denied', async () => {
      const dataRequest = await createRequest();
      await storeDenyStatement(dataRequest.policy_id);

      const reviewed = await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(reviewed.status).to.equal('reviewed');

      const denied = await moveStatus(dataRequest.data_request_id, 'denied');
      expect(denied.status).to.equal('denied');
      expect(await versionIds(dataRequest.download_id), 'releases').to.deep.equal([]);
    });
  });

  // ── Statements narrowed to a submission or a feature ─────────────────

  describe('a statement narrowed to a submission or a feature on a data request’s policy', () => {
    /** How many statement rows, active or ended, a policy has. */
    async function countStatementRows(policyId: string): Promise<number> {
      const result = await connection.sql(SQL`
        SELECT count(*)::integer AS count FROM policy_statement WHERE policy_id = ${policyId};
      `);
      return result.rows[0].count;
    }

    it('is refused with a 409 when created for one submission on a data request’s policy, and no row is written', async () => {
      const submissionId = await createTestSubmission(connection);
      const dataRequest = await createRequest();
      const before = await statements(dataRequest.policy_id);
      const rowsBefore = await countStatementRows(dataRequest.policy_id);

      await expectHttpStatus(
        () =>
          new PolicyStatementService(connection).createPolicyStatement({
            policy_id: dataRequest.policy_id,
            effect: PolicyEffect.ALLOW,
            submission_feature_urn: `urn:${submissionId}:survey:*`
          }),
        409,
        'createPolicyStatement(urn:<submission>:survey:*) on a data request’s policy'
      );

      expect(await statements(dataRequest.policy_id), 'the policy’s statements').to.deep.equal(before);
      expect(await countStatementRows(dataRequest.policy_id), 'statement rows of the policy').to.equal(rowsBefore);
    });

    it('is refused with a 409 when created for one feature on a data request’s policy, and no row is written', async () => {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, 'survey', {
        name: `dr-rules-narrowed-${randomUUID()}`
      });
      const dataRequest = await createRequest();
      const before = await statements(dataRequest.policy_id);
      const rowsBefore = await countStatementRows(dataRequest.policy_id);

      await expectHttpStatus(
        () =>
          new PolicyStatementService(connection).createPolicyStatement({
            policy_id: dataRequest.policy_id,
            effect: PolicyEffect.ALLOW,
            submission_feature_urn: `urn:*:survey:${featureId}`
          }),
        409,
        'createPolicyStatement(urn:*:survey:<feature>) on a data request’s policy'
      );

      expect(await statements(dataRequest.policy_id), 'the policy’s statements').to.deep.equal(before);
      expect(await countStatementRows(dataRequest.policy_id), 'statement rows of the policy').to.equal(rowsBefore);
    });

    it('is refused with a 409 when one of the request’s allow statements is changed to a narrowed URN, and the statement keeps its URN', async () => {
      const submissionId = await createTestSubmission(connection);
      const dataRequest = await createRequest();
      const [statement] = await statements(dataRequest.policy_id);
      expect(statement.submission_feature_urn, 'the request’s statement').to.equal('urn:*:survey:*');

      await expectHttpStatus(
        () =>
          new PolicyStatementService(connection).updatePolicyStatement(statement.policy_statement_id, {
            submission_feature_urn: `urn:${submissionId}:survey:*`
          }),
        409,
        'updatePolicyStatement({ submission_feature_urn: urn:<submission>:survey:* }) on a data request’s policy'
      );

      const [read] = await statements(dataRequest.policy_id);
      expect(read.policy_statement_id).to.equal(statement.policy_statement_id);
      expect(read.submission_feature_urn, 'the URN after the refusal').to.equal('urn:*:survey:*');
      expect(read.security_scope_id, 'the scope after the refusal').to.equal(statement.security_scope_id);
    });

    it('does not stop a statement of a feature type only being created on a data request’s policy', async () => {
      const dataRequest = await createRequest();

      const created = await new PolicyStatementService(connection).createPolicyStatement({
        policy_id: dataRequest.policy_id,
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:*:telemetry:*'
      });

      expect(created.submission_feature_urn).to.equal('urn:*:telemetry:*');
      expect(
        (await statements(dataRequest.policy_id)).map((statement) => statement.submission_feature_urn)
      ).to.have.members(['urn:*:survey:*', 'urn:*:telemetry:*']);
    });

    it('is still created on a policy no data request owns', async () => {
      // A request exists alongside, so the guard's answer is this policy's own.
      await createRequest();
      const submissionId = await createTestSubmission(connection);
      const policyId = await createPolicy(connection, `dr-rules-no-request-${randomUUID().slice(0, 8)}`, 'requested');

      const created = await new PolicyStatementService(connection).createPolicyStatement({
        policy_id: policyId,
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: `urn:${submissionId}:survey:*`
      });

      expect(created.submission_feature_urn).to.equal(`urn:${submissionId}:survey:*`);
      expect((await statements(policyId)).map((statement) => statement.policy_statement_id)).to.deep.equal([
        created.policy_statement_id
      ]);
    });

    it('is still saved on the policy of a download that is not a data request’s, as the statement dialog saves it', async () => {
      // A submission download's policy: one statement naming its submission, owned by a download.
      await createRequest();
      const submissionId = await createTestSubmission(connection);
      const policyId = await createPolicy(connection, `dr-rules-download-${randomUUID().slice(0, 8)}`, 'approved');
      const statementService = new PolicyStatementService(connection);
      const created = await statementService.createPolicyStatement({
        policy_id: policyId,
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: `urn:${submissionId}:*:*`
      });
      await new DownloadService(connection).createDownload({
        policyId,
        format: 'parquet',
        requestedBy: connection.systemUserId()
      });

      // The dialog resubmits the effect and URN with every save.
      const saved = await statementService.updatePolicyStatement(created.policy_statement_id, {
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: `urn:${submissionId}:*:*`
      });

      expect(saved.submission_feature_urn).to.equal(`urn:${submissionId}:*:*`);
    });
  });

  // ── A narrowed statement already stored ──────────────────────────────

  describe('a narrowed statement already stored on a data request’s policy', () => {
    /**
     * Store an allow statement below the service, as a request created before the service refused a
     * narrowed one has it. The URN parts are stored on the statement's `security_scope` row.
     */
    async function storeStatement(policyId: string, urn: string): Promise<string> {
      return createPolicyStatement(connection, policyId, urn, PolicyEffect.ALLOW);
    }

    /** The URNs that name one submission, and one feature, of a new submission with one survey. */
    async function narrowedUrns(): Promise<{ submissionUrn: string; featureUrn: string }> {
      const submissionId = await createTestSubmission(connection);
      const featureId = await createTestFeature(connection, submissionId, 'survey', {
        name: `dr-rules-stored-narrowed-${randomUUID()}`
      });
      return { submissionUrn: `urn:${submissionId}:survey:*`, featureUrn: `urn:*:survey:${featureId}` };
    }

    for (const part of ['submission', 'feature'] as const) {
      it(`refuses the approval that would stage a release with a 409 and writes nothing, until the statement naming a ${part} is ended`, async () => {
        const urns = await narrowedUrns();
        const dataRequest = await createRequest();
        const narrowedStatementId = await storeStatement(
          dataRequest.policy_id,
          part === 'submission' ? urns.submissionUrn : urns.featureUrn
        );
        await moveStatus(dataRequest.data_request_id, 'reviewed');

        await expectHttpStatus(
          () => moveStatus(dataRequest.data_request_id, 'approved'),
          409,
          `updateDataRequestStatus(approved) with a statement naming a ${part} on the policy`
        );

        const refused = await new DataRequestService(connection).getDataRequestById(dataRequest.data_request_id);
        expect(refused.status, 'the status after the refusal').to.equal('reviewed');
        expect(await versionIds(dataRequest.download_id), 'releases after the refusal').to.deep.equal([]);

        // The admin removes the narrowed statement; the same approval then stages a release.
        await connection.sql(SQL`
          UPDATE policy_statement
          SET record_end_date = now()
          WHERE policy_statement_id = ${narrowedStatementId};
        `);

        const approved = await moveStatus(dataRequest.data_request_id, 'approved');
        expect(approved.status).to.equal('approved');
        expect(await versionIds(dataRequest.download_id), 'releases staged by the approval').to.have.length(1);
      });
    }

    it('does not stop the request being reviewed or denied', async () => {
      const urns = await narrowedUrns();
      const dataRequest = await createRequest();
      await storeStatement(dataRequest.policy_id, urns.submissionUrn);

      const reviewed = await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(reviewed.status).to.equal('reviewed');

      const denied = await moveStatus(dataRequest.data_request_id, 'denied');
      expect(denied.status).to.equal('denied');
      expect(await versionIds(dataRequest.download_id), 'releases').to.deep.equal([]);
    });
  });

  // ── Team links ───────────────────────────────────────────────────────

  describe('linking a team to a data request’s policy', () => {
    /** How many `team_policy` rows, active or ended, a team has. */
    async function countTeamPolicies(teamId: string): Promise<number> {
      const result = await connection.sql(SQL`
        SELECT count(*)::integer AS count FROM team_policy WHERE team_id = ${teamId};
      `);
      return result.rows[0].count;
    }

    it('is refused with a 409 by createTeamPolicy, and no team_policy row is written', async () => {
      const dataRequest = await createRequest();
      const teamId = await createTeam(connection, `dr-rules-link-team-${randomUUID().slice(0, 8)}`);

      await expectHttpStatus(
        () => new TeamPolicyService(connection).createTeamPolicy({ team_id: teamId, policy_id: dataRequest.policy_id }),
        409,
        'createTeamPolicy on a data request’s policy'
      );

      expect(await countTeamPolicies(teamId), 'team_policy rows of the team').to.equal(0);
    });

    it('is refused with a 409 by createTeamPolicies when any policy in the list is a data request’s, and nothing is written', async () => {
      const dataRequest = await createRequest();
      const ordinaryPolicyId = await createPolicy(
        connection,
        `dr-rules-ordinary-${randomUUID().slice(0, 8)}`,
        'requested'
      );
      const teamId = await createTeam(connection, `dr-rules-link-team-${randomUUID().slice(0, 8)}`);

      await expectHttpStatus(
        () => new TeamPolicyService(connection).createTeamPolicies(teamId, [dataRequest.policy_id, ordinaryPolicyId]),
        409,
        'createTeamPolicies with a data request’s policy in the list'
      );

      expect(await countTeamPolicies(teamId), 'team_policy rows of the team').to.equal(0);
    });

    it('does not stop a team being linked to a policy no data request owns', async () => {
      // A request exists alongside, so the guard's answer is this policy's own.
      await createRequest();
      const ordinaryPolicyId = await createPolicy(
        connection,
        `dr-rules-ordinary-${randomUUID().slice(0, 8)}`,
        'requested'
      );
      const teamId = await createTeam(connection, `dr-rules-link-team-${randomUUID().slice(0, 8)}`);

      const created = await new TeamPolicyService(connection).createTeamPolicy({
        team_id: teamId,
        policy_id: ordinaryPolicyId
      });

      expect(created.policy_id).to.equal(ordinaryPolicyId);
      expect(await countActiveTeamPolicies(ordinaryPolicyId), 'active team_policy rows of the policy').to.equal(1);
    });
  });
});
