// Acceptance tests for SIMSBIOHUB-1215 — a data request is fulfilled through a download.
// Creating a request creates a draft download (no version) that owns the request's policy
// and is linked to the requesting team through download_team; no second team and no
// team_policy row are created. A request's recipients are the members of the requesting
// team, plus those of any team its policy is still linked to through team_policy.
//
// The test connection is the API user, a non-admin.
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
import { DataRequest } from '../../models/data-request';
import { ExpressionTree } from '../../models/expression-tree';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { PolicyService } from '../../services/access-policy/policy-service';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { DataRequestService } from '../../services/data-request-service';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadService } from '../../services/download/download-service';
import { TagRuleEvaluationService } from '../../services/tag-rule-evaluation-service';
import { TicketService } from '../../services/ticket-service';

const FEATURE_TYPES = ['survey', 'telemetry'];

/**
 * A one-predicate expression on `survey.name` (seeded property ids, as in
 * `data-request-service.integration.ts`). The value is random so each call writes its own expression row.
 */
function buildExpression(): ExpressionTree {
  return {
    type: 'expression',
    operator: 'AND',
    clauses: [
      {
        type: 'predicate',
        feature_property_id: 31,
        blueprint_feature_type_property_id: 70,
        operator: 'Equals',
        value: `dr-download-${randomUUID()}`
      }
    ]
  };
}

describe('Data request download (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;
  let service: DataRequestService;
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
    service = new DataRequestService(connection);
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  // ── Helpers ──────────────────────────────────────────────────────────

  /** Insert a new system user inside the open transaction. */
  async function createUser(label: string): Promise<number> {
    const guid = `dr-download-${label}-${randomUUID()}`;

    const result = await connection.sql(SQL`
      INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, record_effective_date, create_user)
      SELECT user_identity_source_id, ${guid}, ${guid}, now(), ${connection.systemUserId()}
      FROM user_identity_source
      WHERE record_end_date IS NULL
      LIMIT 1
      RETURNING system_user_id;
    `);

    return result.rows[0].system_user_id;
  }

  /** Create a ticket for a request to be attached to. */
  async function createTicket(): Promise<string> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Data request download ${randomUUID().slice(0, 8)}`,
      description: 'Ticket for a data request acceptance test',
      priority: 'medium'
    });
    return ticket.ticket_id;
  }

  /** Create a request for two feature types and an expression, the way the ticket route does. */
  async function createRequest(ticketId: string, requester: number, systemUserIds: number[]): Promise<DataRequest> {
    return service.createDataRequestForTicket(ticketId, {
      reason: 'Acceptance test request for two feature types',
      requested_by: requester,
      system_user_ids: systemUserIds,
      featureTypes: FEATURE_TYPES,
      expression: buildExpression()
    });
  }

  /** How many `team` and `team_policy` rows exist. */
  async function countTeamRows(): Promise<{ team_count: number; team_policy_count: number }> {
    const result = await connection.sql(SQL`
      SELECT
        (SELECT count(*)::int FROM team) AS team_count,
        (SELECT count(*)::int FROM team_policy) AS team_policy_count;
    `);
    return result.rows[0];
  }

  /** The users with an active membership of a team. */
  async function activeMemberIds(teamId: string): Promise<number[]> {
    const result = await connection.sql(SQL`
      SELECT system_user_id
      FROM team_member
      WHERE team_id = ${teamId}
        AND record_end_date IS NULL
      ORDER BY system_user_id;
    `);
    return result.rows.map((row) => row.system_user_id as number);
  }

  /**
   * The shape a request had before this change: a second team with the same members, linked to the
   * request's policy through team_policy.
   */
  async function addLegacyPolicyTeam(policyId: string, systemUserIds: number[]): Promise<string> {
    const apiUserId = connection.systemUserId();

    const team = await connection.sql(SQL`
      INSERT INTO team (name, description, create_user)
      VALUES (${`Legacy policy team ${randomUUID()}`}, 'Second team of a data request created before downloads', ${apiUserId})
      RETURNING team_id;
    `);
    const teamId = team.rows[0].team_id as string;

    for (const systemUserId of systemUserIds) {
      await connection.sql(SQL`
        INSERT INTO team_member (team_id, system_user_id, create_user)
        VALUES (${teamId}, ${systemUserId}, ${apiUserId});
      `);
    }

    await connection.sql(SQL`
      INSERT INTO team_policy (team_id, policy_id, create_user)
      VALUES (${teamId}, ${policyId}, ${apiUserId});
    `);

    return teamId;
  }

  // ── AC1 ──────────────────────────────────────────────────────────────

  describe('AC1 — a request creates a draft download', () => {
    it('AC1 — a request creates a draft download: the request points to a download with no version that owns its policy, linked to the requesting team, with one new team and no team_policy row', async () => {
      const requester = await createUser('ac1-requester');
      const ticketId = await createTicket();

      const before = await countTeamRows();

      const dataRequest = await createRequest(ticketId, requester, [requester]);

      const after = await countTeamRows();

      // The request points to its download. `download_id` is not on the model before this ticket.
      const downloadId = (dataRequest as DataRequest & { download_id?: string }).download_id;
      expect(downloadId, 'the returned request should carry download_id').to.be.a('string');

      // The download owns the request's policy and is a draft: no version.
      const download = await connection.sql(SQL`
        SELECT policy_id, format, requested_by
        FROM download
        WHERE download_id = ${downloadId};
      `);
      expect(download.rowCount, 'download row').to.equal(1);
      expect(download.rows[0].policy_id).to.equal(dataRequest.policy_id);
      expect(download.rows[0].format).to.equal('parquet');
      expect(download.rows[0].requested_by).to.equal(requester);

      const versions = await connection.sql(SQL`
        SELECT download_version_id FROM download_version WHERE download_id = ${downloadId};
      `);
      expect(versions.rowCount, 'a draft download has no version').to.equal(0);
      expect(publishDownloadJobStub.called, 'creating a request queues no build').to.be.false;

      // The policy is requested, with one allow statement per feature type, each linked to the expression.
      const policy = await connection.sql(SQL`
        SELECT status FROM policy WHERE policy_id = ${dataRequest.policy_id};
      `);
      expect(policy.rowCount, 'policy row').to.equal(1);
      expect(policy.rows[0].status).to.equal('requested');

      const statements = await connection.sql(SQL`
        SELECT
          concat('urn:', ss.urn_submission_id, ':', ss.urn_feature_type, ':', ss.urn_feature_id) AS urn,
          ps.effect,
          ps.policy_expression_id
        FROM policy_statement ps
        JOIN security_scope ss ON ss.security_scope_id = ps.security_scope_id
        WHERE ps.policy_id = ${dataRequest.policy_id}
          AND ps.record_end_date IS NULL
        ORDER BY urn;
      `);
      expect(statements.rows.map((row) => ({ urn: row.urn, effect: row.effect }))).to.deep.equal([
        { urn: 'urn:*:survey:*', effect: 'allow' },
        { urn: 'urn:*:telemetry:*', effect: 'allow' }
      ]);
      for (const statement of statements.rows) {
        expect(statement.policy_expression_id, `${statement.urn} should be linked to the expression`).to.not.be.null;
      }

      // The requesting team is linked to the download, once.
      const downloadTeams = await connection.sql(SQL`
        SELECT team_id
        FROM download_team
        WHERE download_id = ${downloadId}
          AND record_end_date IS NULL;
      `);
      expect(downloadTeams.rows).to.deep.equal([{ team_id: dataRequest.team_id }]);

      // One team (the requesting team), and nothing that grants search access.
      expect(after.team_count - before.team_count, 'new team rows').to.equal(1);
      expect(after.team_policy_count - before.team_policy_count, 'new team_policy rows').to.equal(0);
    });
  });

  // ── AC12 ─────────────────────────────────────────────────────────────

  describe('AC12 — recipients', () => {
    it('AC12 — recipients: a new request lists the members of the requesting team, and removing one ends their membership of it', async () => {
      const requester = await createUser('ac12-requester');
      const collaborator = await createUser('ac12-collaborator');
      const bothMembers = [requester, collaborator].sort((a, b) => a - b);

      const dataRequest = await createRequest(await createTicket(), requester, [requester, collaborator]);

      const recipients = await service.getDataRequestRecipients(dataRequest.data_request_id);
      expect(recipients.map((recipient) => recipient.system_user_id).sort((a, b) => a - b)).to.deep.equal(bothMembers);

      await service.deleteDataRequestRecipient(dataRequest.data_request_id, collaborator);

      const remaining = await service.getDataRequestRecipients(dataRequest.data_request_id);
      expect(remaining.map((recipient) => recipient.system_user_id)).to.deep.equal([requester]);

      expect(
        await activeMemberIds(dataRequest.team_id),
        'the removed user is no longer an active member of the requesting team'
      ).to.deep.equal([requester]);
    });

    it('AC12 — recipients: a legacy request lists each user once, and removing one ends their membership of both teams', async () => {
      const requester = await createUser('ac12-legacy-requester');
      const collaborator = await createUser('ac12-legacy-collaborator');
      const bothMembers = [requester, collaborator].sort((a, b) => a - b);

      const dataRequest = await createRequest(await createTicket(), requester, [requester, collaborator]);
      const legacyTeamId = await addLegacyPolicyTeam(dataRequest.policy_id, [requester, collaborator]);

      const recipients = await service.getDataRequestRecipients(dataRequest.data_request_id);
      expect(
        recipients.map((recipient) => recipient.system_user_id).sort((a, b) => a - b),
        'a user in both teams is one recipient'
      ).to.deep.equal(bothMembers);

      await service.deleteDataRequestRecipient(dataRequest.data_request_id, collaborator);

      const remaining = await service.getDataRequestRecipients(dataRequest.data_request_id);
      expect(remaining.map((recipient) => recipient.system_user_id)).to.deep.equal([requester]);

      expect(
        await activeMemberIds(dataRequest.team_id),
        'the removed user is no longer an active member of the requesting team'
      ).to.deep.equal([requester]);
      expect(
        await activeMemberIds(legacyTeamId),
        'the removed user is no longer an active member of the team linked through team_policy'
      ).to.deep.equal([requester]);
    });
  });

  describe("the policy list names a request's policy", () => {
    it('the policy list carries the data request a policy belongs to, and null for any other policy', async () => {
      const requester = await createUser('policy-list');
      const dataRequest = await createRequest(await createTicket(), requester, [requester]);
      const { policy_id: otherPolicyId } = await new DownloadPolicyService(connection).createDownloadPolicy({
        name: `Not a request ${randomUUID().slice(0, 8)}`,
        description: null,
        expressionId: null
      });
      const policyService = new PolicyService(connection);

      const [requestPolicy] = await policyService.getPoliciesWithStatements({ policyId: dataRequest.policy_id });
      const [otherPolicy] = await policyService.getPoliciesWithStatements({ policyId: otherPolicyId });

      expect(requestPolicy.data_request_id, "the request's policy").to.equal(dataRequest.data_request_id);
      expect(otherPolicy.data_request_id, 'a policy no request owns').to.be.null;
    });
  });

  describe("AC5 — only a data request's release is built without the access filter", () => {
    it("AC5 — a ticketed version of a request's download is a data request's release, until the request is deleted", async () => {
      const requester = await createUser('requester');
      const dataRequest = await createRequest(await createTicket(), requester, [requester]);
      const version = await new DownloadService(connection).rerunDownload(
        dataRequest.download_id,
        dataRequest.ticket_id,
        'pending'
      );
      const repository = new DownloadVersionRepository(connection);

      expect(await repository.findDataRequestReleaseGrant(version.download_version_id)).to.deep.equal({
        download_version_id: version.download_version_id
      });

      await connection.sql(SQL`
        UPDATE data_request
        SET record_end_date = now()
        WHERE data_request_id = ${dataRequest.data_request_id};
      `);

      expect(
        await repository.findDataRequestReleaseGrant(version.download_version_id),
        'a deleted request no longer makes its download unfiltered'
      ).to.be.null;
    });

    it("AC5 — a ticketed version of a download with no data request is not a data request's release", async () => {
      const downloadService = new DownloadService(connection);
      const { policy_id } = await new DownloadPolicyService(connection).createDownloadPolicy({
        name: `Ticketed self-serve ${randomUUID().slice(0, 8)}`,
        description: null,
        expressionId: null
      });
      const { download_id } = await downloadService.createDownload({
        policyId: policy_id,
        format: 'parquet',
        requestedBy: connection.systemUserId()
      });
      const version = await downloadService.rerunDownload(download_id, await createTicket(), 'pending');

      expect(
        await new DownloadVersionRepository(connection).findDataRequestReleaseGrant(version.download_version_id),
        'a ticket alone does not lift the access filter'
      ).to.be.null;
    });

    it("AC5 — a version of a request's download with no ticket is not a data request's release", async () => {
      const requester = await createUser('requester');
      const dataRequest = await createRequest(await createTicket(), requester, [requester]);
      const version = await new DownloadService(connection).rerunDownload(dataRequest.download_id, null, 'approved');

      expect(
        await new DownloadVersionRepository(connection).findDataRequestReleaseGrant(version.download_version_id),
        'a version no admin reviews on a ticket keeps the access filter'
      ).to.be.null;
    });
  });
});
