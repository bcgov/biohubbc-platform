// Acceptance tests for SIMSBIOHUB-1215 — a data request has its own status route, and approving
// a request stages a data release (a pending download version on the request's ticket) instead of
// granting search access.
//
//   AC2  — approving a request changes no team_security_scope row and links its policy to no team.
//   AC3  — the policy of a pending request stays editable, and the request can then be approved.
//   AC4  — DataRequestService.updateDataRequestStatus sets the status; PolicyService.updatePolicy
//          refuses a status change on a policy that belongs to a data request.
//   AC5  — only reviewed -> approved stages a release, and it queues one build.
//   AC6  — the release's decision controls what the requesting team can download.
//   AC7  — editing, resetting and approving again stages a second release; the first keeps its decision.
//   AC14 — deleting a request withdraws its releases.
//
// The test connection is the API user, a non-admin. A test acts as a system admin by giving that
// user the `System Administrator` role inside its transaction, and stops by removing it. The
// "member of the requesting team" is the connection's own user: the requester and only member.
//
// Versions staged in one transaction share create_date, so each release is identified by the
// download_version_id observed when it was staged, never by order.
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
import { PolicyService } from '../../services/access-policy/policy-service';
import { PolicyStatementService } from '../../services/access-policy/policy-statement-service';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';
import { createPolicy } from '../helpers/test-rbac-helpers';
import { createTestFeature, createTestSubmission } from '../helpers/test-submission-helpers';

const FEATURE_TYPES = ['survey', 'telemetry'];

/**
 * A one-predicate expression on `survey.name` (seeded property ids, as in
 * `data-request-download.integration.ts`). The value is random by default so each call writes its
 * own expression row.
 */
function buildExpression(value = `dr-status-${randomUUID()}`): ExpressionTree {
  return {
    type: 'expression',
    operator: 'AND',
    clauses: [
      {
        type: 'predicate',
        feature_property_id: 31,
        blueprint_feature_type_property_id: 70,
        operator: 'Equals',
        value
      }
    ]
  };
}

describe('Data request status (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let publishDownloadJobStub: sinon.SinonStub;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // pg-boss is not running in the `make test-db` environment, and the transaction is rolled back.
    publishDownloadJobStub = sinon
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
  // Services are built per call, so nothing one may hold about the caller's role carries over.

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
      // Report the action's error, not a failure to remove the role from an aborted transaction.
      await removeRole().catch(() => undefined);
      throw error;
    }
    await removeRole();
    return result;
  }

  /** Create a ticket for a request to be attached to. */
  async function createTicket(): Promise<string> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Data request status ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a data request acceptance test',
      priority: 'medium'
    });
    return ticket.ticket_id;
  }

  /**
   * Create a `requested` request on a new ticket, the way the ticket route does. The requester and
   * only member of the requesting team is the test user.
   */
  async function createRequest(expression: ExpressionTree = buildExpression()): Promise<DataRequest> {
    const requester = connection.systemUserId();
    const dataRequest = await new DataRequestService(connection).createDataRequestForTicket(await createTicket(), {
      reason: 'Acceptance test request for two feature types',
      requested_by: requester,
      system_user_ids: [requester],
      featureTypes: FEATURE_TYPES,
      expression
    });
    expect(dataRequest.status, 'a new request is requested').to.equal('requested');
    return dataRequest;
  }

  /** Set a request's status the way the status route does: as a system admin, through the service. */
  async function moveStatus(dataRequestId: string, status: PolicyStatus): Promise<DataRequest> {
    return asSystemAdmin(() => new DataRequestService(connection).updateDataRequestStatus(dataRequestId, status));
  }

  /**
   * Set a request's status where the criterion only says the move stages nothing: the move may
   * succeed or be refused with a client error (4xx). Anything else is a failure.
   */
  async function moveStatusAllowingRefusal(dataRequestId: string, status: PolicyStatus): Promise<void> {
    try {
      await moveStatus(dataRequestId, status);
    } catch (error) {
      const httpStatus = ensureHTTPError(error).status;
      if (httpStatus < 400 || httpStatus >= 500) {
        throw error;
      }
    }
  }

  /** The ids of every version of a download, read below the service. */
  async function versionIds(downloadId: string): Promise<string[]> {
    const result = await connection.sql(SQL`
      SELECT download_version_id FROM download_version WHERE download_id = ${downloadId};
    `);
    return result.rows.map((row) => row.download_version_id as string);
  }

  /** The stored decision and ticket of a version, read below the service. */
  async function readVersion(downloadVersionId: string): Promise<{ decision: string; ticket_id: string | null }> {
    const result = await connection.sql(SQL`
      SELECT decision, ticket_id FROM download_version WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
    return result.rows[0];
  }

  /**
   * Stage a release: move the request to `reviewed` (a reset, when it is already approved), then to
   * `approved`. Returns the id of the one version the approval created.
   */
  async function stageRelease(dataRequest: DataRequest): Promise<string> {
    await moveStatus(dataRequest.data_request_id, 'reviewed');
    const before = await versionIds(dataRequest.download_id);

    await moveStatus(dataRequest.data_request_id, 'approved');
    const after = await versionIds(dataRequest.download_id);

    const staged = after.filter((downloadVersionId) => !before.includes(downloadVersionId));
    expect(staged, 'reviewed -> approved should stage exactly one version').to.have.length(1);

    // No worker runs here. Stand in for the finished build: a release is approved only once it is ready.
    await connection.sql(SQL`UPDATE download_version SET status = 'ready' WHERE download_version_id = ${staged[0]};`);
    return staged[0];
  }

  /** Set a release's decision as a system admin. */
  async function decide(downloadId: string, downloadVersionId: string, decision: 'pending' | 'approved' | 'denied') {
    return asSystemAdmin(() =>
      new DownloadService(connection).updateDownloadVersionDecision(downloadId, downloadVersionId, decision)
    );
  }

  /** The releases a system admin sees on a ticket. */
  async function releasesOnTicket(ticketId: string) {
    const ticket = await asSystemAdmin(() => new TicketService(connection).getTicket(ticketId));
    return ticket.download_versions;
  }

  /** The request's download as the team member's download list holds it, or undefined when it is absent. */
  async function memberListing(downloadId: string) {
    const { downloads } = await new DownloadService(connection).getDownloadsByTeamMembership(connection.systemUserId());
    return downloads.find((download) => download.download_id === downloadId);
  }

  /** Read a version as the team member (a non-admin). */
  function memberVersion(downloadId: string, downloadVersionId: string) {
    return new DownloadService(connection).getDownloadVersion(downloadId, downloadVersionId);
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

  /** Every team_security_scope row of the teams the test user is an active member of. */
  async function requesterTeamScopes(): Promise<{ team_id: string; security_scope_id: string }[]> {
    const result = await connection.sql(SQL`
      SELECT tss.team_id, tss.security_scope_id
      FROM team_security_scope tss
      WHERE tss.team_id IN (
        SELECT tm.team_id
        FROM team_member tm
        WHERE tm.system_user_id = ${connection.systemUserId()}
          AND tm.record_end_date IS NULL
      )
      ORDER BY tss.team_id, tss.security_scope_id;
    `);
    return result.rows;
  }

  // ── AC2 ──────────────────────────────────────────────────────────────

  describe('AC2 — approval grants nothing in search', () => {
    it('AC2 — approval grants nothing in search: the requester’s team_security_scope rows are identical after reviewed and after approved, and the policy has no team_policy row', async () => {
      // Features the request's allow statements select.
      const surveyName = `dr-status-ac2-${randomUUID()}`;
      const submissionId = await createTestSubmission(connection);
      await createTestFeature(connection, submissionId, 'survey', { name: surveyName });
      await createTestFeature(connection, submissionId, 'telemetry', {});

      const dataRequest = await createRequest(buildExpression(surveyName));

      const recorded = await requesterTeamScopes();

      const reviewed = await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(reviewed.status).to.equal('reviewed');
      expect(await requesterTeamScopes(), 'team_security_scope after reviewed').to.deep.equal(recorded);

      const approved = await moveStatus(dataRequest.data_request_id, 'approved');
      expect(approved.status).to.equal('approved');
      expect(await requesterTeamScopes(), 'team_security_scope after approved').to.deep.equal(recorded);

      // The requesting team itself gained nothing.
      const requestingTeamScopes = await connection.sql(SQL`
        SELECT security_scope_id FROM team_security_scope WHERE team_id = ${dataRequest.team_id};
      `);
      expect(requestingTeamScopes.rows, 'the requesting team has no search grant').to.deep.equal([]);

      const teamPolicies = await connection.sql(SQL`
        SELECT team_policy_id FROM team_policy WHERE policy_id = ${dataRequest.policy_id};
      `);
      expect(teamPolicies.rows, 'team_policy rows for the request’s policy').to.deep.equal([]);
    });
  });

  // ── AC3 ──────────────────────────────────────────────────────────────

  describe('AC3 — the policy stays editable', () => {
    it('AC3 — the policy stays editable: a statement edit and a new expression read back, and the request then moves to reviewed and approved', async () => {
      const dataRequest = await createRequest();
      const policyService = new PolicyService(connection);

      const original = await policyService.getPolicyWithStatements(dataRequest.policy_id);
      const statement = original.statements.find(
        (candidate) => candidate.submission_feature_urn === 'urn:*:telemetry:*'
      );
      expect(statement, 'the request’s telemetry statement').to.not.be.undefined;

      await new PolicyStatementService(connection).updatePolicyStatement(statement!.policy_statement_id, {
        submission_feature_urn: 'urn:*:animal:*'
      });

      const addedExpression = buildExpression();
      const added = await policyService.createPolicyExpression(dataRequest.policy_id, {
        name: 'AC3 added expression',
        description: null,
        expression: addedExpression
      });

      const edited = await policyService.getPolicyWithStatements(dataRequest.policy_id);

      const editedStatement = edited.statements.find(
        (candidate) => candidate.policy_statement_id === statement!.policy_statement_id
      );
      expect(editedStatement?.submission_feature_urn, 'the edited statement').to.equal('urn:*:animal:*');
      expect(edited.statements.map((candidate) => candidate.submission_feature_urn)).to.have.members([
        'urn:*:survey:*',
        'urn:*:animal:*'
      ]);

      const readExpression = edited.expressions.find(
        (candidate) => candidate.policy_expression_id === added.policy_expression_id
      );
      expect(readExpression, 'the added expression').to.not.be.undefined;
      expect(readExpression!.name).to.equal('AC3 added expression');
      expect(edited.expressions, 'the request’s own expression and the added one').to.have.length(
        original.expressions.length + 1
      );

      const reviewed = await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(reviewed.status).to.equal('reviewed');

      const approved = await moveStatus(dataRequest.data_request_id, 'approved');
      expect(approved.status).to.equal('approved');

      // The edits survive the status moves.
      const afterApproval = await policyService.getPolicyWithStatements(dataRequest.policy_id);
      expect(afterApproval.status).to.equal('approved');
      expect(afterApproval.statements.map((candidate) => candidate.submission_feature_urn)).to.have.members([
        'urn:*:survey:*',
        'urn:*:animal:*'
      ]);
      expect(afterApproval.expressions.map((candidate) => candidate.policy_expression_id)).to.include(
        added.policy_expression_id
      );
    });
  });

  // ── AC4 ──────────────────────────────────────────────────────────────

  describe('AC4 — the status route sets the status', () => {
    it('AC4 — the status route sets the status: reviewed, approved and denied in turn are each returned and read back', async () => {
      const dataRequest = await createRequest();

      for (const status of ['reviewed', 'approved', 'denied'] as const) {
        const returned = await moveStatus(dataRequest.data_request_id, status);
        expect(returned.data_request_id, `returned request for ${status}`).to.equal(dataRequest.data_request_id);
        expect(returned.status, `returned status for ${status}`).to.equal(status);

        const read = await new DataRequestService(connection).getDataRequestById(dataRequest.data_request_id);
        expect(read.status, `status read back for ${status}`).to.equal(status);
      }
    });

    it('AC4 — the status route sets the status: an unknown id answers 404', async () => {
      await expectHttpStatus(
        () => moveStatus(randomUUID(), 'reviewed'),
        404,
        'updateDataRequestStatus(unknown id, reviewed)'
      );
    });
  });

  describe('AC4 — the policy routes refuse', () => {
    it('AC4 — the policy routes refuse: a status change on a data request’s policy answers 409 and the policy stays requested', async () => {
      const dataRequest = await createRequest();
      const policyService = new PolicyService(connection);
      const policy = await policyService.getPolicyWithStatements(dataRequest.policy_id);

      await expectHttpStatus(
        () => policyService.updatePolicy(dataRequest.policy_id, { status: 'approved' }),
        409,
        'updatePolicy({ status: approved })'
      );
      expect((await policyService.getPolicyWithStatements(dataRequest.policy_id)).status).to.equal('requested');

      await expectHttpStatus(
        () =>
          policyService.updatePolicy(dataRequest.policy_id, {
            name: policy.name,
            description: policy.description ?? undefined,
            status: 'approved'
          }),
        409,
        'updatePolicy({ name, description, status: approved })'
      );
      expect((await policyService.getPolicyWithStatements(dataRequest.policy_id)).status).to.equal('requested');

      const read = await new DataRequestService(connection).getDataRequestById(dataRequest.data_request_id);
      expect(read.status, 'the request is still requested').to.equal('requested');
    });

    it('AC4 — the policy routes refuse: an update with the status unchanged still saves the name', async () => {
      const dataRequest = await createRequest();
      const policyService = new PolicyService(connection);

      const updated = await policyService.updatePolicy(dataRequest.policy_id, { name: 'Renamed', status: 'requested' });
      expect(updated.name).to.equal('Renamed');
      expect(updated.status).to.equal('requested');

      const read = await policyService.getPolicyWithStatements(dataRequest.policy_id);
      expect(read.name).to.equal('Renamed');
      expect(read.status).to.equal('requested');
    });

    it('AC4 — the policy routes refuse: a policy with no data request is still approved through updatePolicy', async () => {
      const policyService = new PolicyService(connection);
      const policyId = await createPolicy(connection, `dr-status-no-request-${randomUUID().slice(0, 8)}`, 'requested');

      const updated = await policyService.updatePolicy(policyId, { status: 'approved' });
      expect(updated.status).to.equal('approved');
      expect((await policyService.getPolicyWithStatements(policyId)).status).to.equal('approved');
    });
  });

  // ── AC5 ──────────────────────────────────────────────────────────────

  describe('AC5 — approving stages one pending release', () => {
    it('AC5 — approving stages one pending release: requested -> reviewed -> approved adds one pending version on the request’s ticket and publishes one job for it', async () => {
      const dataRequest = await createRequest();

      await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(await releasesOnTicket(dataRequest.ticket_id), 'reviewing stages nothing').to.deep.equal([]);
      expect(publishDownloadJobStub.callCount, 'reviewing publishes no job').to.equal(0);

      await moveStatus(dataRequest.data_request_id, 'approved');

      const releases = await releasesOnTicket(dataRequest.ticket_id);
      expect(releases, 'download_versions on the request’s ticket').to.have.length(1);
      expect(releases[0].download_id).to.equal(dataRequest.download_id);
      expect(releases[0].decision).to.equal('pending');

      // It is the download's only version, and it is linked to the request's ticket.
      expect(await versionIds(dataRequest.download_id)).to.deep.equal([releases[0].download_version_id]);
      expect(await readVersion(releases[0].download_version_id)).to.deep.equal({
        decision: 'pending',
        ticket_id: dataRequest.ticket_id
      });

      expect(publishDownloadJobStub.callCount, 'jobs published').to.equal(1);
      expect(publishDownloadJobStub.firstCall.args[1]).to.include({
        downloadVersionId: releases[0].download_version_id
      });
    });

    it('AC5 — approving stages one pending release: reviewed -> denied adds no release and publishes no job', async () => {
      const dataRequest = await createRequest();
      await moveStatus(dataRequest.data_request_id, 'reviewed');

      const denied = await moveStatus(dataRequest.data_request_id, 'denied');
      expect(denied.status).to.equal('denied');

      expect(await releasesOnTicket(dataRequest.ticket_id)).to.deep.equal([]);
      expect(await versionIds(dataRequest.download_id)).to.deep.equal([]);
      expect(publishDownloadJobStub.callCount).to.equal(0);
    });

    it('AC5 — approving stages one pending release: approved -> reviewed adds no release and publishes no job', async () => {
      const dataRequest = await createRequest();
      const stagedId = await stageRelease(dataRequest);
      expect(publishDownloadJobStub.callCount, 'the approval published one job').to.equal(1);

      const reset = await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(reset.status).to.equal('reviewed');

      const releases = await releasesOnTicket(dataRequest.ticket_id);
      expect(releases.map((release) => release.download_version_id)).to.deep.equal([stagedId]);
      expect(await versionIds(dataRequest.download_id)).to.deep.equal([stagedId]);
      expect(publishDownloadJobStub.callCount, 'the reset published no job').to.equal(1);
    });

    it('AC5 — approving stages one pending release: approved -> approved adds no release and publishes no job', async () => {
      const dataRequest = await createRequest();
      const stagedId = await stageRelease(dataRequest);
      expect(publishDownloadJobStub.callCount, 'the approval published one job').to.equal(1);

      await moveStatusAllowingRefusal(dataRequest.data_request_id, 'approved');

      const releases = await releasesOnTicket(dataRequest.ticket_id);
      expect(releases.map((release) => release.download_version_id)).to.deep.equal([stagedId]);
      expect(await versionIds(dataRequest.download_id)).to.deep.equal([stagedId]);
      expect(publishDownloadJobStub.callCount, 'the repeat published no job').to.equal(1);

      const read = await new DataRequestService(connection).getDataRequestById(dataRequest.data_request_id);
      expect(read.status).to.equal('approved');
    });

    for (const currentStatus of ['requested', 'denied'] as const) {
      it(`AC5 — approving stages one pending release: ${currentStatus} -> approved is refused, adds no release and publishes no job`, async () => {
        const dataRequest = await createRequest();
        if (currentStatus === 'denied') {
          await moveStatus(dataRequest.data_request_id, 'denied');
        }

        let refusal: unknown;
        try {
          await moveStatus(dataRequest.data_request_id, 'approved');
        } catch (error) {
          refusal = error;
        }

        expect(ensureHTTPError(refusal).status).to.equal(409);
        const read = await new DataRequestService(connection).getDataRequestById(dataRequest.data_request_id);
        expect(read.status).to.equal(currentStatus);
        expect(await releasesOnTicket(dataRequest.ticket_id)).to.deep.equal([]);
        expect(await versionIds(dataRequest.download_id)).to.deep.equal([]);
        expect(publishDownloadJobStub.callCount).to.equal(0);
      });
    }
  });

  // ── AC6 ──────────────────────────────────────────────────────────────

  describe('AC6 — the release decision controls access', () => {
    it('AC6 — the release decision controls access: the member gets the release only while it is approved', async () => {
      const dataRequest = await createRequest();
      const downloadId = dataRequest.download_id;
      const releaseId = await stageRelease(dataRequest);

      // Before any decision.
      expect(await memberListing(downloadId), 'listed before a decision').to.be.undefined;
      await expectHttpStatus(() => memberVersion(downloadId, releaseId), 404, 'getDownloadVersion before a decision');

      // Approved.
      await decide(downloadId, releaseId, 'approved');

      const listed = await memberListing(downloadId);
      expect(listed, 'listed after approval').to.not.be.undefined;
      expect(listed!.download_version_id).to.equal(releaseId);

      const version = await memberVersion(downloadId, releaseId);
      expect(version.download_version_id).to.equal(releaseId);
      expect(version.decision).to.equal('approved');

      // Denied: an approved release is reset to pending first.
      await decide(downloadId, releaseId, 'pending');
      await decide(downloadId, releaseId, 'denied');

      expect(await memberListing(downloadId), 'listed after a denial').to.be.undefined;
      await expectHttpStatus(() => memberVersion(downloadId, releaseId), 404, 'getDownloadVersion after a denial');
    });

    it('AC6 — the release decision controls access: with the first release approved and the second denied, the member gets the first only', async () => {
      const dataRequest = await createRequest();
      const downloadId = dataRequest.download_id;

      const firstId = await stageRelease(dataRequest);
      // Reset to reviewed and approve again.
      const secondId = await stageRelease(dataRequest);
      expect(secondId).to.not.equal(firstId);

      await decide(downloadId, firstId, 'approved');
      await decide(downloadId, secondId, 'denied');

      const listed = await memberListing(downloadId);
      expect(listed, 'listed with one approved release').to.not.be.undefined;
      expect(listed!.download_version_id).to.equal(firstId);

      const first = await memberVersion(downloadId, firstId);
      expect(first.download_version_id).to.equal(firstId);

      await expectHttpStatus(() => memberVersion(downloadId, secondId), 404, 'getDownloadVersion(denied second)');
    });
  });

  // ── AC7 ──────────────────────────────────────────────────────────────

  describe('AC7 — re-release after editing', () => {
    it('AC7 — re-release after editing: a second pending release appears on the same ticket and the first stays approved', async () => {
      const dataRequest = await createRequest();
      const firstId = await stageRelease(dataRequest);
      await decide(dataRequest.download_id, firstId, 'approved');

      const policy = await new PolicyService(connection).getPolicyWithStatements(dataRequest.policy_id);
      const statement = policy.statements.find((candidate) => candidate.submission_feature_urn === 'urn:*:telemetry:*');
      expect(statement, 'the request’s telemetry statement').to.not.be.undefined;
      await new PolicyStatementService(connection).updatePolicyStatement(statement!.policy_statement_id, {
        submission_feature_urn: 'urn:*:animal:*'
      });

      const reset = await moveStatus(dataRequest.data_request_id, 'reviewed');
      expect(reset.status).to.equal('reviewed');

      // A reset withdraws nothing: while the request is back at reviewed, the member still gets the first release.
      expect(
        (await memberListing(dataRequest.download_id))?.download_version_id,
        'listed for the member while the request is reviewed'
      ).to.equal(firstId);
      expect((await memberVersion(dataRequest.download_id, firstId)).download_version_id).to.equal(firstId);

      const approved = await moveStatus(dataRequest.data_request_id, 'approved');
      expect(approved.status).to.equal('approved');

      const releases = (await releasesOnTicket(dataRequest.ticket_id)).filter(
        (release) => release.download_id === dataRequest.download_id
      );
      expect(releases, 'releases of the request’s download on its ticket').to.have.length(2);

      const first = releases.find((release) => release.download_version_id === firstId);
      const second = releases.find((release) => release.download_version_id !== firstId);
      expect(first, 'the first release is still on the ticket').to.not.be.undefined;
      expect(first!.decision, 'the first release keeps its decision').to.equal('approved');
      expect(second!.decision, 'the second release awaits a decision').to.equal('pending');

      expect((await readVersion(second!.download_version_id)).ticket_id).to.equal(dataRequest.ticket_id);
    });
  });

  // ── AC14 ─────────────────────────────────────────────────────────────

  describe('AC14 — deleting a request withdraws its releases', () => {
    it('AC14 — deleting a request withdraws its releases: the download leaves the member’s list, both versions answer 404, the approved one reads revoked and the pending one denied', async () => {
      const dataRequest = await createRequest();
      const downloadId = dataRequest.download_id;

      const approvedId = await stageRelease(dataRequest);
      const pendingId = await stageRelease(dataRequest);
      await decide(downloadId, approvedId, 'approved');

      // What the request gave before it is deleted.
      expect((await memberListing(downloadId))?.download_version_id, 'listed before the delete').to.equal(approvedId);
      expect((await readVersion(pendingId)).decision).to.equal('pending');

      await asSystemAdmin(() => new DataRequestService(connection).deleteDataRequest(dataRequest.data_request_id));

      expect(await memberListing(downloadId), 'listed after the delete').to.be.undefined;
      await expectHttpStatus(() => memberVersion(downloadId, approvedId), 404, 'getDownloadVersion(approved release)');
      await expectHttpStatus(() => memberVersion(downloadId, pendingId), 404, 'getDownloadVersion(pending release)');

      expect((await readVersion(approvedId)).decision, 'the approved release').to.equal('revoked');
      expect((await readVersion(pendingId)).decision, 'the pending release').to.equal('denied');
    });
  });

  // ── AC11 ─────────────────────────────────────────────────────────────

  describe('AC11 — the policy read names its request', () => {
    it('AC11 — the policy read names its request: a request’s policy carries the request’s data_request_id', async () => {
      const dataRequest = await createRequest();

      const policy = await new PolicyService(connection).getPolicyWithStatements(dataRequest.policy_id);

      expect(policy.policy_id).to.equal(dataRequest.policy_id);
      expect(policy).to.have.property('data_request_id', dataRequest.data_request_id);
    });

    it('AC11 — the policy read names its request: a policy with no request carries data_request_id null', async () => {
      const policyService = new PolicyService(connection);
      // A request exists alongside, so a null is this policy's own answer and not an empty table's.
      await createRequest();
      const created = await policyService.createPolicyWithStatements(
        { name: `dr-status-ac11-${randomUUID().slice(0, 8)}`, status: 'requested' },
        []
      );

      const policy = await policyService.getPolicyWithStatements(created.policy_id);

      expect(policy.policy_id).to.equal(created.policy_id);
      expect(policy).to.have.property('data_request_id', null);
    });
  });
});
