import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiConflictError, ApiNotFoundError } from '../errors/api-error';
import { HTTP400 } from '../errors/http-error';
import { CreateDataRequestPayload, DataRequest, UpdateDataRequest } from '../models/data-request';
import { ExpressionTree } from '../models/expression-tree';
import { Policy, PolicyStatus } from '../models/policy';
import { PolicyEffect, PolicyStatement } from '../models/policy-statement';
import { TeamMemberWithUser } from '../models/team-member';
import { TeamPolicyDetails } from '../models/team-policy';
import { Ticket } from '../models/ticket';
import { DataRequestRepository } from '../repositories/data-request-repository';
import { FeatureIngestionRepository } from '../repositories/ingestion/feature-ingestion-repository';
import { PolicyExpressionService } from './access-policy/policy-expression-service';
import { PolicyService } from './access-policy/policy-service';
import { PolicyDetail, PolicyWithStatements } from './access-policy/policy-service.interface';
import { PolicyStatementService } from './access-policy/policy-statement-service';
import { TeamMemberService } from './access-policy/team-member-service';
import { TeamPolicyService } from './access-policy/team-policy-service';
import { TeamService } from './access-policy/team-service';
import { CodeService } from './code-service';
import { DataRequestService } from './data-request-service';
import { DownloadScheduleService } from './download/download-schedule-service';
import { DownloadService } from './download/download-service';
import { ExpressionTreeService } from './expression-tree-service';
import { TagRuleEvaluationService } from './tag-rule-evaluation-service';
import { TicketService } from './ticket-service';

chai.use(sinonChai);

describe('DataRequestService', () => {
  beforeEach(() => {
    sinon
      .stub(TagRuleEvaluationService.dependencies, 'publishEvaluateTicketTagRulesJob')
      .resolves({ status: 'published', jobId: 'job-id' });
  });

  afterEach(() => {
    sinon.restore();
  });

  const mockDataRequest: DataRequest = {
    data_request_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    reason: 'Research purposes',
    team_id: 'b2c3d4e5-f6a7-8901-bcde-f12345678901',
    requested_by: 1,
    ticket_id: 'd4e5f6a7-b8c9-0123-def0-234567890123',
    download_id: 'e5f6a7b8-c9d0-1234-efab-345678901234',
    policy_id: 'f5f6a7b8-c9d0-1234-efab-345678901234',
    status: 'requested',
    create_date: '2026-04-17T00:00:00.000Z'
  };

  const mockTeamMember: TeamMemberWithUser = {
    team_member_id: 'd4e5f6a7-b8c9-0123-defa-234567890123',
    system_user_id: 1,
    user_identifier: 'user_1',
    display_name: 'User, One WLRS:EX',
    email: 'user_1@test.com'
  };

  // Minimal valid Ticket used for stubbing TicketService.createTicket return values.
  const buildMockTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    ticket_id: mockDataRequest.ticket_id,
    ticket_slug: '11000001',
    subject: 'Data Request',
    description: 'reason',
    team_id: '22222222-2222-2222-2222-222222222222',
    create_date: '2026-04-17T00:00:00.000Z',
    priority: 'medium',
    status: 'open',
    ...overrides
  });

  // Minimal valid PolicyWithStatements used for stubbing PolicyService.createPolicyWithStatements.
  const buildMockPolicy = (statementIds: string[] = []): PolicyWithStatements => ({
    policy_id: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
    name: 'Data request policy - uuid',
    description: null,
    status: 'requested',
    expressions: [],
    statements: statementIds.map((id, idx) => ({
      policy_statement_id: id,
      policy_id: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
      effect: PolicyEffect.ALLOW,
      submission_feature_urn: `urn:*:f${idx}:*`,
      security_scope_id: '55555555-5555-5555-5555-555555555555',
      policy_expression_id: null
    }))
  });

  // The draft download a request creates. The id is what the request row and the team link carry.
  const stubDraftDownload = () => ({
    createDownloadStub: sinon.stub(DownloadService.prototype, 'createDownload').resolves({ download_id: 'download-1' }),
    createDownloadTeamStub: sinon.stub(DownloadService.prototype, 'createDownloadTeam').resolves()
  });

  // Minimal valid ExpressionTree used to drive the expression-write branch.
  const buildMockExpression = (): ExpressionTree => ({
    type: 'expression',
    operator: 'AND',
    clauses: [
      {
        type: 'predicate',
        feature_property_id: 1,
        blueprint_feature_type_property_id: null,
        operator: 'Equals',
        value: 'x'
      }
    ]
  });

  it('getDataRequestList returns the page of data requests with the total for the same filters', async () => {
    const dataRequests = [
      {
        data_request_id: mockDataRequest.data_request_id,
        reason: mockDataRequest.reason,
        status: mockDataRequest.status,
        create_date: mockDataRequest.create_date,
        requested_by: 1,
        requested_by_name: 'Test User',
        ticket_id: mockDataRequest.ticket_id,
        download_id: mockDataRequest.download_id,
        policy_id: mockDataRequest.policy_id,
        latest_download_version_id: null
      }
    ];
    const filters = { keyword: 'research' };
    const pagination = { page: 1, limit: 10 };

    const listStub = sinon.stub(DataRequestRepository.prototype, 'getDataRequestList').resolves(dataRequests);
    const countStub = sinon.stub(DataRequestRepository.prototype, 'getDataRequestCount').resolves(12);

    const service = new DataRequestService(getMockDBConnection());
    const result = await service.getDataRequestList(filters, pagination);

    expect(listStub).to.have.been.calledOnceWith(filters, pagination);
    expect(countStub).to.have.been.calledOnceWith(filters);
    expect(result).to.eql({ data_requests: dataRequests, total: 12 });
  });

  describe('getDataRequestRecipients', () => {
    it("returns the members of the requesting team and of every team the request's policy is assigned to, each user once, ordered by name", async () => {
      const robin = {
        team_member_id: 'tm-1',
        system_user_id: 1,
        user_identifier: 'ruser',
        display_name: 'User, Robin',
        email: null
      };
      const alex = {
        team_member_id: 'tm-2',
        system_user_id: 2,
        user_identifier: 'auser',
        display_name: null,
        email: 'alex@example.com'
      };
      const robinInSecondTeam = { ...robin, team_member_id: 'tm-3' };

      const getDataRequestStub = sinon
        .stub(DataRequestRepository.prototype, 'getDataRequestById')
        .resolves(mockDataRequest);
      const getTeamsStub = sinon
        .stub(TeamPolicyService.prototype, 'getTeamsByPolicyId')
        .resolves([{ team_id: 'team-1' }, { team_id: 'team-2' }] as any);
      const getMembersStub = sinon.stub(TeamMemberService.prototype, 'getTeamMembersWithUsers');
      getMembersStub.withArgs(mockDataRequest.team_id).resolves([robin]);
      getMembersStub.withArgs('team-1').resolves([robinInSecondTeam]);
      getMembersStub.withArgs('team-2').resolves([alex]);

      const service = new DataRequestService(getMockDBConnection());
      const result = await service.getDataRequestRecipients(mockDataRequest.data_request_id);

      expect(getDataRequestStub).to.have.been.calledOnceWith(mockDataRequest.data_request_id);
      expect(getTeamsStub).to.have.been.calledOnceWith(mockDataRequest.policy_id);
      expect(getMembersStub).to.have.been.calledThrice;
      expect(result).to.eql([
        { system_user_id: 2, user_identifier: 'auser', display_name: null, email: 'alex@example.com' },
        { system_user_id: 1, user_identifier: 'ruser', display_name: 'User, Robin', email: null }
      ]);
    });

    it("returns the requesting team's members when the policy is assigned to no team", async () => {
      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest);
      sinon.stub(TeamPolicyService.prototype, 'getTeamsByPolicyId').resolves([]);
      const getMembersStub = sinon
        .stub(TeamMemberService.prototype, 'getTeamMembersWithUsers')
        .resolves([mockTeamMember]);

      const service = new DataRequestService(getMockDBConnection());
      const result = await service.getDataRequestRecipients(mockDataRequest.data_request_id);

      expect(getMembersStub).to.have.been.calledOnceWith(mockDataRequest.team_id);
      expect(result).to.eql([
        {
          system_user_id: mockTeamMember.system_user_id,
          user_identifier: mockTeamMember.user_identifier,
          display_name: mockTeamMember.display_name,
          email: mockTeamMember.email
        }
      ]);
    });

    it('reads the requesting team once when the policy is also assigned to it', async () => {
      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest);
      sinon.stub(TeamPolicyService.prototype, 'getTeamsByPolicyId').resolves([
        {
          team_policy_id: 'a7b8c9d0-e1f2-3456-abcd-567890123456',
          team_id: mockDataRequest.team_id,
          policy_id: mockDataRequest.policy_id,
          record_end_date: null,
          team_name: 'Requesting team',
          policy_name: 'Data request policy'
        }
      ]);
      const getMembersStub = sinon
        .stub(TeamMemberService.prototype, 'getTeamMembersWithUsers')
        .resolves([mockTeamMember]);

      const service = new DataRequestService(getMockDBConnection());
      await service.getDataRequestRecipients(mockDataRequest.data_request_id);

      expect(getMembersStub).to.have.been.calledOnceWith(mockDataRequest.team_id);
    });

    it('does not read recipients when the data request does not exist', async () => {
      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').rejects(new Error('Data request not found'));
      const getTeamsStub = sinon.stub(TeamPolicyService.prototype, 'getTeamsByPolicyId');

      const service = new DataRequestService(getMockDBConnection());

      try {
        await service.getDataRequestRecipients(mockDataRequest.data_request_id);
        expect.fail();
      } catch (error) {
        expect((error as Error).message).to.equal('Data request not found');
        expect(getTeamsStub).not.to.have.been.called;
      }
    });
  });

  describe('deleteDataRequestRecipient', () => {
    it("ends the user's membership of the requesting team and of every team the request's policy is assigned to", async () => {
      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest);
      const getTeamsStub = sinon
        .stub(TeamPolicyService.prototype, 'getTeamsByPolicyId')
        .resolves([{ team_id: 'team-1' }, { team_id: 'team-2' }] as any);
      const deleteMemberStub = sinon.stub(TeamMemberService.prototype, 'deleteTeamMemberByUser').resolves();

      const service = new DataRequestService(getMockDBConnection());
      await service.deleteDataRequestRecipient(mockDataRequest.data_request_id, 42);

      expect(getTeamsStub).to.have.been.calledOnceWith(mockDataRequest.policy_id);
      expect(deleteMemberStub).to.have.been.calledThrice;
      expect(deleteMemberStub.firstCall).to.have.been.calledWith({
        team_id: mockDataRequest.team_id,
        system_user_id: 42
      });
      expect(deleteMemberStub.secondCall).to.have.been.calledWith({ team_id: 'team-1', system_user_id: 42 });
      expect(deleteMemberStub.thirdCall).to.have.been.calledWith({ team_id: 'team-2', system_user_id: 42 });
    });

    it("ends only the user's membership of the requesting team when the policy is assigned to no team", async () => {
      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest);
      sinon.stub(TeamPolicyService.prototype, 'getTeamsByPolicyId').resolves([]);
      const deleteMemberStub = sinon.stub(TeamMemberService.prototype, 'deleteTeamMemberByUser').resolves();

      const service = new DataRequestService(getMockDBConnection());
      await service.deleteDataRequestRecipient(mockDataRequest.data_request_id, 42);

      expect(deleteMemberStub).to.have.been.calledOnceWith({ team_id: mockDataRequest.team_id, system_user_id: 42 });
    });

    it('removes nobody when the data request does not exist', async () => {
      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').rejects(new Error('Data request not found'));
      const getTeamsStub = sinon.stub(TeamPolicyService.prototype, 'getTeamsByPolicyId');
      const deleteMemberStub = sinon.stub(TeamMemberService.prototype, 'deleteTeamMemberByUser');

      const service = new DataRequestService(getMockDBConnection());

      try {
        await service.deleteDataRequestRecipient(mockDataRequest.data_request_id, 42);
        expect.fail();
      } catch (error) {
        expect((error as Error).message).to.equal('Data request not found');
        expect(getTeamsStub).not.to.have.been.called;
        expect(deleteMemberStub).not.to.have.been.called;
      }
    });
  });

  describe('getDataRequestFeatureTypes', () => {
    const buildStatement = (overrides: Record<string, unknown>) => ({
      policy_statement_id: '11111111-1111-4111-8111-111111111111',
      policy_id: mockDataRequest.policy_id,
      effect: PolicyEffect.ALLOW,
      security_scope_id: '22222222-2222-4222-8222-222222222222',
      submission_feature_urn: 'urn:*:telemetry:*',
      policy_expression_id: null,
      ...overrides
    });

    it('returns each requested feature type once with its linked expression', async () => {
      const expression = buildMockExpression();
      const policy = {
        ...buildMockPolicy(),
        statements: [
          buildStatement({ policy_expression_id: 'policy-expression-1' }),
          buildStatement({ submission_feature_urn: 'urn:*:observation:*' }),
          buildStatement({ submission_feature_urn: 'urn:*:telemetry:*' })
        ],
        expressions: [{ policy_expression_id: 'policy-expression-1', expression }]
      } as unknown as PolicyDetail;

      const getDataRequestStub = sinon
        .stub(DataRequestRepository.prototype, 'getDataRequestById')
        .resolves(mockDataRequest);
      const getPolicyStub = sinon.stub(PolicyService.prototype, 'getPolicyWithStatements').resolves(policy);

      const service = new DataRequestService(getMockDBConnection());
      const result = await service.getDataRequestFeatureTypes(mockDataRequest.data_request_id);

      expect(getDataRequestStub).to.have.been.calledOnceWith(mockDataRequest.data_request_id);
      expect(getPolicyStub).to.have.been.calledOnceWith(mockDataRequest.policy_id);
      expect(result).to.eql([
        { feature_type_name: 'telemetry', expression },
        { feature_type_name: 'observation', expression: null }
      ]);
    });

    it('ignores deny statements and values that are not URNs', async () => {
      const policy = {
        ...buildMockPolicy(),
        statements: [
          buildStatement({ effect: PolicyEffect.DENY }),
          buildStatement({ effect: PolicyEffect.DENY, submission_feature_urn: 'urn:*:*:*' }),
          buildStatement({ submission_feature_urn: 'not-a-urn' })
        ],
        expressions: []
      } as unknown as PolicyDetail;

      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest);
      sinon.stub(PolicyService.prototype, 'getPolicyWithStatements').resolves(policy);
      const getFeatureTypesStub = sinon.stub(CodeService.prototype, 'getFeatureTypes');

      const service = new DataRequestService(getMockDBConnection());
      const result = await service.getDataRequestFeatureTypes(mockDataRequest.data_request_id);

      expect(result).to.eql([]);
      expect(getFeatureTypesStub).not.to.have.been.called;
    });

    it('expands a wildcard feature type to every active feature type', async () => {
      const expression = buildMockExpression();
      const policy = {
        ...buildMockPolicy(),
        statements: [
          buildStatement({ submission_feature_urn: 'urn:*:*:*', policy_expression_id: 'policy-expression-1' })
        ],
        expressions: [{ policy_expression_id: 'policy-expression-1', expression }]
      } as unknown as PolicyDetail;

      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest);
      sinon.stub(PolicyService.prototype, 'getPolicyWithStatements').resolves(policy);
      sinon.stub(CodeService.prototype, 'getFeatureTypes').resolves([
        { feature_type_id: 2, name: 'telemetry', display_name: 'Telemetry', description: null },
        { feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null }
      ] as any);

      const service = new DataRequestService(getMockDBConnection());
      const result = await service.getDataRequestFeatureTypes(mockDataRequest.data_request_id);

      expect(result).to.eql([
        { feature_type_name: 'observation', expression },
        { feature_type_name: 'telemetry', expression }
      ]);
    });

    it('keeps the expression of an earlier statement when a later wildcard covers the same feature type', async () => {
      const expression = buildMockExpression();
      const policy = {
        ...buildMockPolicy(),
        statements: [
          buildStatement({ policy_expression_id: 'policy-expression-1' }),
          buildStatement({ submission_feature_urn: 'urn:*:*:*' })
        ],
        expressions: [{ policy_expression_id: 'policy-expression-1', expression }]
      } as unknown as PolicyDetail;

      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest);
      sinon.stub(PolicyService.prototype, 'getPolicyWithStatements').resolves(policy);
      sinon.stub(CodeService.prototype, 'getFeatureTypes').resolves([
        { feature_type_id: 2, name: 'telemetry', display_name: 'Telemetry', description: null },
        { feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null }
      ] as any);

      const service = new DataRequestService(getMockDBConnection());
      const result = await service.getDataRequestFeatureTypes(mockDataRequest.data_request_id);

      expect(result).to.eql([
        { feature_type_name: 'telemetry', expression },
        { feature_type_name: 'observation', expression: null }
      ]);
    });

    it('does not read the policy when the data request does not exist', async () => {
      sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').rejects(new Error('Data request not found'));
      const getPolicyStub = sinon.stub(PolicyService.prototype, 'getPolicyWithStatements');

      const service = new DataRequestService(getMockDBConnection());

      try {
        await service.getDataRequestFeatureTypes(mockDataRequest.data_request_id);
        expect.fail();
      } catch (error) {
        expect((error as Error).message).to.equal('Data request not found');
        expect(getPolicyStub).not.to.have.been.called;
      }
    });
  });

  it('findDataRequestById returns repository value', async () => {
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    const stub = sinon.stub(DataRequestRepository.prototype, 'findDataRequestById').resolves(mockDataRequest);

    const result = await service.findDataRequestById(mockDataRequest.data_request_id);

    expect(stub).to.have.been.calledOnceWith(mockDataRequest.data_request_id);
    expect(result).to.deep.equal(mockDataRequest);
  });

  it('getDataRequestListByTeamMembership returns the page of team data requests with the total for the same filters', async () => {
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);
    const userIds = [1, 2];
    const filters = { status: 'requested' as const };
    const pagination = { page: 2, limit: 10 };

    const listStub = sinon
      .stub(DataRequestRepository.prototype, 'findDataRequestsByTeamMembership')
      .resolves([mockDataRequest]);
    const countStub = sinon.stub(DataRequestRepository.prototype, 'findDataRequestsByTeamMembershipCount').resolves(11);

    const result = await service.getDataRequestListByTeamMembership(userIds, filters, pagination);

    expect(listStub).to.have.been.calledOnceWith(userIds, filters, pagination);
    expect(countStub).to.have.been.calledOnceWith(userIds, filters);
    expect(result).to.eql({ data_requests: [mockDataRequest], total: 11 });
  });

  it('createDataRequest derives subject from featureTypes + reason and delegates to createDataRequestForTicket', async () => {
    // Verifies: the auto-ticket path composes the ticket subject from BOTH featureTypes and reason,
    // and then hands off the full payload (including featureTypes/expression) to the ticket-bound flow.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: build a payload that exercises the scope-prefixed subject branch.
    const payload: CreateDataRequestPayload = {
      requested_by: mockDataRequest.requested_by,
      reason: 'Need observation data for the Peace River caribou',
      system_user_ids: [2, 3],
      featureTypes: ['observation']
    };

    // Step 2: stub ticket creation and the ticket-bound delegate. We are NOT testing the inner
    // method here — only that the outer method composes the correct subject and forwards the payload.
    const createTicketStub = sinon.stub(TicketService.prototype, 'createTicket').resolves(buildMockTicket());
    const createForTicketStub = sinon
      .stub(DataRequestService.prototype, 'createDataRequestForTicket')
      .resolves(mockDataRequest);

    // Step 3: invoke the method under test.
    const result = await service.createDataRequest(payload);

    // Step 4: assert subject composition includes both scope and excerpt.
    expect(createTicketStub).to.have.been.calledOnceWith({
      subject: 'Data Request: observation — Need observation data for the Peace River caribou',
      description: payload.reason,
      priority: 'medium'
    });

    // Step 5: assert the full payload (including featureTypes) is forwarded to the ticket-bound delegate.
    expect(createForTicketStub).to.have.been.calledOnceWith(mockDataRequest.ticket_id, payload);
    expect(result).to.deep.equal(mockDataRequest);
  });

  it('_generateTicketSubject returns "Data Request" when reason and featureTypes are empty', async () => {
    // Verifies: with no reason and no scope, the subject collapses to the bare "Data Request" label.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: stub createTicket so we can capture the composed subject without running downstream logic.
    const createTicketStub = sinon.stub(TicketService.prototype, 'createTicket').resolves(buildMockTicket());
    sinon.stub(DataRequestService.prototype, 'createDataRequestForTicket').resolves(mockDataRequest);

    // Step 2: drive the private helper via createDataRequest using an empty reason and no featureTypes.
    await service.createDataRequest({
      requested_by: 1,
      reason: '',
      system_user_ids: []
    });

    // Step 3: assert the captured subject matches the bare label.
    expect(createTicketStub.firstCall.args[0].subject).to.equal('Data Request');
  });

  it('_generateTicketSubject returns "Data Request - <excerpt>" when only reason is provided', async () => {
    // Verifies: legacy reason-only format trims the excerpt to the first 10 whitespace-separated words.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: capture the subject via the createTicket spy.
    const createTicketStub = sinon.stub(TicketService.prototype, 'createTicket').resolves(buildMockTicket());
    sinon.stub(DataRequestService.prototype, 'createDataRequestForTicket').resolves(mockDataRequest);

    // Step 2: pass a 12-word reason; the 11th and 12th words must be dropped.
    await service.createDataRequest({
      requested_by: 1,
      reason: 'one two three four five six seven eight nine ten eleven twelve',
      system_user_ids: []
    });

    // Step 3: assert the legacy "Data Request - <first 10 words>" format.
    expect(createTicketStub.firstCall.args[0].subject).to.equal(
      'Data Request - one two three four five six seven eight nine ten'
    );
  });

  it('_generateTicketSubject returns "Data Request: <joined>" when only featureTypes is provided', async () => {
    // Verifies: scope-only payloads produce a subject with the comma-joined feature type list and no excerpt.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: capture the subject via the createTicket spy across two separate invocations.
    const createTicketStub = sinon.stub(TicketService.prototype, 'createTicket').resolves(buildMockTicket());
    sinon.stub(DataRequestService.prototype, 'createDataRequestForTicket').resolves(mockDataRequest);

    // Step 2: single feature type, empty reason.
    await service.createDataRequest({
      requested_by: 1,
      reason: '',
      system_user_ids: [],
      featureTypes: ['observation']
    });

    // Step 3: two feature types, empty reason.
    await service.createDataRequest({
      requested_by: 1,
      reason: '',
      system_user_ids: [],
      featureTypes: ['observation', 'telemetry']
    });

    // Step 4: assert both composed subjects.
    expect(createTicketStub.getCall(0).args[0].subject).to.equal('Data Request: observation');
    expect(createTicketStub.getCall(1).args[0].subject).to.equal('Data Request: observation, telemetry');
  });

  it('_generateTicketSubject leads with feature types and follows with em-dash + excerpt when both present', async () => {
    // Verifies: scope+reason payloads produce "Data Request: <scope> — <excerpt>" with a U+2014 em-dash
    // separator and a 10-word excerpt cap.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: capture the subject.
    const createTicketStub = sinon.stub(TicketService.prototype, 'createTicket').resolves(buildMockTicket());
    sinon.stub(DataRequestService.prototype, 'createDataRequestForTicket').resolves(mockDataRequest);

    // Step 2: drive with a 12-word reason and a two-element scope.
    await service.createDataRequest({
      requested_by: 1,
      reason: 'Need observation data for the Peace River caribou study to validate trends',
      system_user_ids: [],
      featureTypes: ['observation', 'telemetry']
    });

    // Step 3: assert exact composition. The em-dash between scope and excerpt is U+2014, not a hyphen.
    // The excerpt is the first 10 whitespace-separated words of the reason, stopping at "to".
    expect(createTicketStub.firstCall.args[0].subject).to.equal(
      'Data Request: observation, telemetry — Need observation data for the Peace River caribou study to'
    );
  });

  it('createDataRequestForTicket inserts every system_user_ids entry into the requesting team without unioning the requester', async () => {
    // Verifies: the service treats `system_user_ids` as the canonical access list and does NOT add the
    // requester back in. Union-with-requester semantics belong to the user-facing route, not the service.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    const createTeamMemberStub = sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    sinon.stub(PolicyService.prototype, 'createPolicyWithStatements').resolves(buildMockPolicy());
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    // Act with a requester not present in system_user_ids; the service should NOT add 7.
    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 7,
      reason: 'r',
      system_user_ids: [42, 99]
    });

    // 2 members × 1 team = 2 inserts. The requester (7) is absent — caller owns that decision.
    expect(createTeamMemberStub).to.have.callCount(2);
    const seen = new Set(createTeamMemberStub.getCalls().map((call) => call.args[0].system_user_id));
    expect(seen).to.deep.equal(new Set([42, 99]));
  });

  it('createDataRequestForTicket dedupes duplicate ids in system_user_ids before inserting team members', async () => {
    // Verifies: defensive dedup inside _createTeamWithMembers collapses duplicates so the database
    // does not see redundant team_member inserts for the same (team_id, system_user_id).
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    const createTeamMemberStub = sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    sinon.stub(PolicyService.prototype, 'createPolicyWithStatements').resolves(buildMockPolicy());
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 7,
      reason: 'r',
      system_user_ids: [42, 42, 99]
    });

    // 2 unique members × 1 team = 2 inserts; values across calls are {42, 99}.
    expect(createTeamMemberStub).to.have.callCount(2);
    const seen = new Set(createTeamMemberStub.getCalls().map((call) => call.args[0].system_user_id));
    expect(seen).to.deep.equal(new Set([42, 99]));
  });

  it('createDataRequestForTicket inserts nothing when system_user_ids is empty', async () => {
    // Verifies: an empty access list produces zero team_member inserts (no implicit requester fallback).
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    const createTeamMemberStub = sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    sinon.stub(PolicyService.prototype, 'createPolicyWithStatements').resolves(buildMockPolicy());
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 7,
      reason: 'r',
      system_user_ids: []
    });

    expect(createTeamMemberStub).to.have.callCount(0);
  });

  it('createDataRequestForTicket matches requested feature types whatever their case', async () => {
    const service = new DataRequestService(getMockDBConnection());
    sinon
      .stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap')
      .resolves([{ feature_type_id: 2, name: 'telemetry', display_name: 'Telemetry', description: null }]);
    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    const createPolicyStub = sinon
      .stub(PolicyService.prototype, 'createPolicyWithStatements')
      .resolves(buildMockPolicy(['st-1']));
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: [],
      featureTypes: [' Telemetry '],
      expression: null
    });

    expect(createPolicyStub.firstCall.args[1]).to.deep.equal([
      { effect: PolicyEffect.ALLOW, submission_feature_urn: 'urn:*:telemetry:*' }
    ]);
  });

  it('createDataRequestForTicket builds one ALLOW statement per featureType with URN urn:*:<ft>:* and status "requested"', async () => {
    // Verifies: the per-feature-type ALLOW statement projection produces the canonical URN shape
    // and the auto-generated policy starts life in the "requested" status.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: precheck returns both feature types as known.
    sinon.stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap').resolves([
      { feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null },
      { feature_type_id: 2, name: 'telemetry', display_name: 'Telemetry', description: null }
    ]);
    // Step 2: expression write returns a single tree id; we will verify per-statement linking in S12.
    sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree').resolves({ expression_id: 'expr-1' });

    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);

    const createPolicyStub = sinon
      .stub(PolicyService.prototype, 'createPolicyWithStatements')
      .resolves(buildMockPolicy(['st-1', 'st-2']));
    sinon.stub(PolicyExpressionService.prototype, 'ensurePolicyExpression').resolves({
      policy_expression_id: 'pe-1',
      policy_id: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
      expression_id: 'expr-1',
      name: null,
      description: null
    });
    sinon.stub(PolicyStatementService.prototype, 'updatePolicyStatement').resolves({} as any);
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    // Step 3: act with a two-element featureTypes list and a valid expression.
    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: [],
      featureTypes: ['observation', 'telemetry'],
      expression: buildMockExpression()
    });

    // Step 4: createPolicyWithStatements is called once; policy data carries status:'requested', the
    // name the requester sees on the request's download (read like the ticket subject), and a non-empty
    // description (the description is human-readable context, not load-bearing).
    expect(createPolicyStub).to.have.been.calledOnce;
    expect(createPolicyStub.firstCall.args[0].status).to.equal('requested');
    expect(createPolicyStub.firstCall.args[0].name).to.equal('Data Request: observation, telemetry — r');
    expect(createPolicyStub.firstCall.args[0].description).to.be.a('string').and.not.empty;

    // Step 5: statements array deeply equals the per-feature-type ALLOW URNs in order.
    expect(createPolicyStub.firstCall.args[1]).to.deep.equal([
      { effect: PolicyEffect.ALLOW, submission_feature_urn: 'urn:*:observation:*' },
      { effect: PolicyEffect.ALLOW, submission_feature_urn: 'urn:*:telemetry:*' }
    ]);
  });

  it('createDataRequestForTicket writes the expression tree exactly once even with multiple featureTypes', async () => {
    // Verifies: "one tree, many statement links" — even with N statements, writeExpressionTree fires once,
    // keeping expression_tree row counts proportional to requests, not statements.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: precheck returns both feature types as known.
    sinon.stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap').resolves([
      { feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null },
      { feature_type_id: 2, name: 'telemetry', display_name: 'Telemetry', description: null }
    ]);
    const writeExpressionStub = sinon
      .stub(ExpressionTreeService.prototype, 'writeExpressionTree')
      .resolves({ expression_id: 'expr-1' });
    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    sinon.stub(PolicyService.prototype, 'createPolicyWithStatements').resolves(buildMockPolicy(['st-1', 'st-2']));
    sinon.stub(PolicyExpressionService.prototype, 'ensurePolicyExpression').resolves({
      policy_expression_id: 'pe-1',
      policy_id: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
      expression_id: 'expr-1',
      name: null,
      description: null
    });
    sinon.stub(PolicyStatementService.prototype, 'updatePolicyStatement').resolves({} as any);
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    // Step 2: act with two feature types and an explicit expression payload.
    const expression = buildMockExpression();
    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: [],
      featureTypes: ['observation', 'telemetry'],
      expression
    });

    // Step 3: writeExpressionTree fired exactly once with the supplied tree.
    expect(writeExpressionStub).to.have.been.calledOnceWith(expression);
  });

  it('createDataRequestForTicket links the same policy expression to every policy statement', async () => {
    // Verifies: each created statement is linked to the SAME policy expression via the statement-expression service.
    // This is the back half of "one tree, many links".
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: precheck + expression write.
    sinon.stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap').resolves([
      { feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null },
      { feature_type_id: 2, name: 'telemetry', display_name: 'Telemetry', description: null }
    ]);
    sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree').resolves({ expression_id: 'expr-1' });
    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    // Step 2: policy creation returns two statements whose ids drive the link calls.
    sinon.stub(PolicyService.prototype, 'createPolicyWithStatements').resolves(buildMockPolicy(['st-1', 'st-2']));
    const ensurePolicyExpressionStub = sinon
      .stub(PolicyExpressionService.prototype, 'ensurePolicyExpression')
      .resolves({
        policy_expression_id: 'pe-1',
        policy_id: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
        expression_id: 'expr-1',
        name: null,
        description: null
      });
    const updateStatementStub = sinon.stub(PolicyStatementService.prototype, 'updatePolicyStatement').resolves();
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    // Step 3: act.
    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: [],
      featureTypes: ['observation', 'telemetry'],
      expression: buildMockExpression()
    });

    // Step 4: both statements get linked to the same policy expression id.
    expect(ensurePolicyExpressionStub).to.have.been.calledOnceWith({
      policyId: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
      expressionId: 'expr-1'
    });
    expect(updateStatementStub).to.have.callCount(2);
    expect(updateStatementStub.getCall(0).args).to.deep.equal(['st-1', { policy_expression_id: 'pe-1' }]);
    expect(updateStatementStub.getCall(1).args).to.deep.equal(['st-2', { policy_expression_id: 'pe-1' }]);
  });

  it('createDataRequestForTicket skips expression writes when expression is null', async () => {
    // Verifies: featureTypes + null expression still produces ALLOW statements but does NOT write a tree
    // or link statements to one (no orphan expression rows).
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: precheck returns the known type.
    sinon
      .stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap')
      .resolves([{ feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null }]);
    const writeExpressionStub = sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree');
    const updateStatementStub = sinon.stub(PolicyStatementService.prototype, 'updatePolicyStatement');

    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    const createPolicyStub = sinon
      .stub(PolicyService.prototype, 'createPolicyWithStatements')
      .resolves(buildMockPolicy(['st-1']));
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    // Step 2: act with featureTypes set and expression explicitly null.
    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: [],
      featureTypes: ['observation'],
      expression: null
    });

    // Step 3: no expression-tree writes and no statement-expression links.
    expect(writeExpressionStub).to.not.have.been.called;
    expect(updateStatementStub).to.not.have.been.called;

    // Step 4: policy is still created with the single ALLOW statement.
    expect(createPolicyStub).to.have.been.calledOnce;
    expect(createPolicyStub.firstCall.args[1]).to.deep.equal([
      { effect: PolicyEffect.ALLOW, submission_feature_urn: 'urn:*:observation:*' }
    ]);
  });

  it('createDataRequestForTicket creates a policy with no statements and skips precheck when featureTypes is omitted', async () => {
    // Verifies: the admin/ticket-bound flow with no featureTypes creates a draft policy
    // with no statements and does NOT consult the feature-type catalog or expression services.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    const getActiveStub = sinon.stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap');
    const writeExpressionStub = sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree');
    const updateStatementStub = sinon.stub(PolicyStatementService.prototype, 'updatePolicyStatement');

    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });

    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);

    const createPolicyStub = sinon
      .stub(PolicyService.prototype, 'createPolicyWithStatements')
      .resolves(buildMockPolicy());

    stubDraftDownload();

    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: [2, 3]
    });

    expect(getActiveStub).to.not.have.been.called;
    expect(writeExpressionStub).to.not.have.been.called;
    expect(updateStatementStub).to.not.have.been.called;

    expect(createPolicyStub).to.have.been.calledOnce;
    expect(createPolicyStub.firstCall.args[1]).to.deep.equal([]);
  });

  it('createDataRequestForTicket throws HTTP400 and skips policy/download/repo writes when an unknown featureType is supplied', async () => {
    // Verifies: typos or stale frontend identifiers fail fast at the precheck instead of producing
    // half-built request artifacts (no policy/download/data-request rows are written).
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: catalog knows only 'observation'; 'weatherz' is the unknown.
    sinon
      .stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap')
      .resolves([{ feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null }]);
    const writeExpressionStub = sinon.stub(ExpressionTreeService.prototype, 'writeExpressionTree');
    const createPolicyStub = sinon.stub(PolicyService.prototype, 'createPolicyWithStatements');
    const createDownloadStub = sinon.stub(DownloadService.prototype, 'createDownload');
    const createRequestStub = sinon.stub(DataRequestRepository.prototype, 'createDataRequest');

    // Step 2: team creation must still be stubbed since it runs before the precheck.
    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);

    // Step 3: act and capture the rejection.
    let caught: unknown;
    try {
      await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
        requested_by: 1,
        reason: 'r',
        system_user_ids: [],
        featureTypes: ['observation', 'weatherz']
      });
    } catch (err) {
      caught = err;
    }

    // Step 4: error is HTTP400 with the expected message and a `unknownFeatureTypes` error payload.
    expect(caught).to.be.instanceof(HTTP400);
    const error = caught as HTTP400;
    expect(error.message).to.include('Unknown feature type(s)');
    expect(error.errors).to.deep.equal([{ unknownFeatureTypes: ['weatherz'] }]);

    // Step 5: downstream writes were NOT invoked.
    expect(writeExpressionStub).to.not.have.been.called;
    expect(createPolicyStub).to.not.have.been.called;
    expect(createDownloadStub).to.not.have.been.called;
    expect(createRequestStub).to.not.have.been.called;
  });

  it('createDataRequestForTicket creates duplicate statements when featureTypes contains duplicates (no service-level dedupe)', async () => {
    // Verifies: the service does NOT dedupe featureTypes itself — duplicate entries produce duplicate
    // ALLOW statements. This documents current behavior (any deduplication is the caller's responsibility).
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: precheck + expression write.
    sinon
      .stub(FeatureIngestionRepository.prototype, 'getActiveFeatureTypeMap')
      .resolves([{ feature_type_id: 1, name: 'observation', display_name: 'Observation', description: null }]);
    const writeExpressionStub = sinon
      .stub(ExpressionTreeService.prototype, 'writeExpressionTree')
      .resolves({ expression_id: 'expr-1' });

    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    const createPolicyStub = sinon
      .stub(PolicyService.prototype, 'createPolicyWithStatements')
      .resolves(buildMockPolicy(['st-1', 'st-2']));
    const updateStatementStub = sinon.stub(PolicyStatementService.prototype, 'updatePolicyStatement').resolves();
    sinon.stub(PolicyExpressionService.prototype, 'ensurePolicyExpression').resolves({
      policy_expression_id: 'pe-1',
      policy_id: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
      expression_id: 'expr-1',
      name: null,
      description: null
    });
    stubDraftDownload();
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    // Step 2: act with duplicate featureTypes entries.
    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: [],
      featureTypes: ['observation', 'observation'],
      expression: buildMockExpression()
    });

    // Step 3: createPolicyWithStatements receives exactly 2 ALLOW statements with the same URN.
    expect(createPolicyStub.firstCall.args[1]).to.deep.equal([
      { effect: PolicyEffect.ALLOW, submission_feature_urn: 'urn:*:observation:*' },
      { effect: PolicyEffect.ALLOW, submission_feature_urn: 'urn:*:observation:*' }
    ]);

    // Step 4: expression write fires once; both statements link to it.
    expect(writeExpressionStub).to.have.callCount(1);
    expect(updateStatementStub).to.have.callCount(2);
  });

  it('createDataRequestForTicket creates a draft download that owns the policy and links it to the one requesting team', async () => {
    // Verifies: the request is fulfilled through a download. One team is created, the download owns the
    // request's policy and is built for the requester, the team is linked to the download, and nothing
    // links the policy to a team or creates a version.
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: one team is created; the policy id drives the download assertion.
    const createTeamStub = sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    sinon.stub(PolicyService.prototype, 'createPolicyWithStatements').resolves(buildMockPolicy());
    const { createDownloadStub, createDownloadTeamStub } = stubDraftDownload();
    const createTeamPolicyStub = sinon.stub(TeamPolicyService.prototype, 'createTeamPolicy');
    const rerunDownloadStub = sinon.stub(DownloadService.prototype, 'rerunDownload');
    sinon.stub(DataRequestRepository.prototype, 'createDataRequest').resolves(mockDataRequest);
    sinon.stub(DataRequestService.prototype, 'getDataRequestById').resolves(mockDataRequest);

    // Step 2: act.
    await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: []
    });

    // Step 3: one team, a parquet download that owns the policy, and the team linked to it.
    expect(createTeamStub).to.have.been.calledOnce;
    expect(createDownloadStub).to.have.been.calledOnceWith({
      policyId: 'f6a7b8c9-d0e1-2345-fabc-456789012345',
      format: 'parquet',
      requestedBy: 1
    });
    expect(createDownloadTeamStub).to.have.been.calledOnceWith('download-1', 'dr-team');

    // Step 4: no search grant and no version.
    expect(createTeamPolicyStub).to.not.have.been.called;
    expect(rerunDownloadStub).to.not.have.been.called;
  });

  it('createDataRequestForTicket persists composite ids and re-fetches via getDataRequestById for derived status', async () => {
    // Verifies: the data-request row is persisted with the composed { requested_by, reason, team_id,
    // ticket_id, download_id } shape, AND the method returns the re-fetched value (status is joined from
    // the policy, not whatever the insert path returned).
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    // Step 1: the team and download ids drive the assertion.
    sinon
      .stub(TeamService.prototype, 'createTeam')
      .resolves({ team_id: 'dr-team', name: 'dr', description: null, member_count: 0 });
    sinon.stub(TeamMemberService.prototype, 'createTeamMember').resolves(mockTeamMember);
    sinon.stub(PolicyService.prototype, 'createPolicyWithStatements').resolves(buildMockPolicy());
    stubDraftDownload();

    // Step 2: repository insert returns a stale status ('pending'-shaped placeholder); getDataRequestById
    // resolves the canonical (joined) status. The method MUST return the re-fetched value.
    const createRequestStub = sinon
      .stub(DataRequestRepository.prototype, 'createDataRequest')
      .resolves({ ...mockDataRequest, data_request_id: 'dr-1', status: 'denied' });
    const getDataRequestStub = sinon
      .stub(DataRequestService.prototype, 'getDataRequestById')
      .resolves({ ...mockDataRequest, data_request_id: 'dr-1', status: 'requested' });

    // Step 3: act.
    const result = await service.createDataRequestForTicket(mockDataRequest.ticket_id, {
      requested_by: 1,
      reason: 'r',
      system_user_ids: []
    });

    // Step 4: composite-id payload passed to the repository.
    expect(createRequestStub).to.have.been.calledOnce;
    expect(createRequestStub.firstCall.args[0]).to.deep.equal({
      requested_by: 1,
      reason: 'r',
      team_id: 'dr-team',
      ticket_id: mockDataRequest.ticket_id,
      download_id: 'download-1'
    });

    // Step 5: getDataRequestById is called with the inserted id and its result is returned.
    expect(getDataRequestStub).to.have.been.calledOnceWith('dr-1');
    expect(result.status).to.equal('requested');
  });

  it('updateDataRequest delegates to repository', async () => {
    const mockDB = getMockDBConnection();
    const service = new DataRequestService(mockDB);

    const updateStub = sinon.stub(DataRequestRepository.prototype, 'updateDataRequest').resolves();
    const payload: UpdateDataRequest = { reason: 'Updated reason' };

    const result = await service.updateDataRequest(mockDataRequest.data_request_id, payload);

    expect(updateStub).to.have.been.calledOnceWith(mockDataRequest.data_request_id, payload);
    expect(result).to.be.undefined;
  });

  describe('updateDataRequestStatus', () => {
    const versionRecord = {
      download_version_id: '99999999-9999-9999-9999-999999999999',
      download_id: mockDataRequest.download_id
    };

    // The request's policy as the lock read returns it, at the given current status.
    const lockedPolicy = (status: PolicyStatus): Policy => ({
      policy_id: mockDataRequest.policy_id,
      name: 'Data request policy',
      description: null,
      status
    });

    const policyStatement = (effect: PolicyEffect): PolicyStatement => ({
      policy_statement_id: `cccccccc-0000-0000-0000-00000000000${effect === PolicyEffect.DENY ? '2' : '1'}`,
      policy_id: mockDataRequest.policy_id,
      effect,
      submission_feature_urn: 'urn:*:survey:*',
      security_scope_id: '55555555-5555-5555-5555-555555555555',
      policy_expression_id: null
    });

    const linkedTeams: TeamPolicyDetails[] = ['1', '2'].map((suffix) => ({
      team_policy_id: `aaaaaaaa-0000-0000-0000-00000000000${suffix}`,
      team_id: `bbbbbbbb-0000-0000-0000-00000000000${suffix}`,
      policy_id: mockDataRequest.policy_id,
      team_name: `Team ${suffix}`,
      policy_name: 'Data request policy',
      record_end_date: null
    }));

    const stubStatusChange = (currentStatus: PolicyStatus, newStatus: PolicyStatus) => ({
      getStub: sinon
        .stub(DataRequestRepository.prototype, 'getDataRequestById')
        .onFirstCall()
        .resolves({ ...mockDataRequest, status: currentStatus })
        .onSecondCall()
        .resolves({ ...mockDataRequest, status: newStatus }),
      lockStub: sinon.stub(PolicyService.prototype, 'getPolicyWithLock').resolves(lockedPolicy(currentStatus)),
      // The policy's active statements: one allow statement unless a test says otherwise.
      getStatementsStub: sinon
        .stub(PolicyStatementService.prototype, 'getPolicyStatements')
        .resolves([policyStatement(PolicyEffect.ALLOW)]),
      updateStatusStub: sinon.stub(PolicyService.prototype, 'updatePolicyStatus').resolves(lockedPolicy(newStatus)),
      // A request approved before requests were fulfilled through downloads: its policy is linked to two teams.
      getTeamsStub: sinon.stub(TeamPolicyService.prototype, 'getTeamsByPolicyId').resolves(linkedTeams),
      deleteTeamPolicyStub: sinon.stub(TeamPolicyService.prototype, 'deleteTeamPolicy').resolves(),
      rerunStub: sinon.stub(DownloadService.prototype, 'rerunDownload').resolves(versionRecord),
      lockScheduleStub: sinon.stub(DownloadScheduleService.prototype, 'lockActiveSchedule').resolves(),
      withdrawStub: sinon.stub(DownloadService.prototype, 'withdrawDownloadVersions').resolves()
    });

    it('reviewed -> approved sets the policy status, then stages one pending release on the request’s ticket', async () => {
      const { getStub, lockStub, updateStatusStub, rerunStub } = stubStatusChange('reviewed', 'approved');
      const service = new DataRequestService(getMockDBConnection());

      const result = await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'approved');

      expect(result).to.eql({ ...mockDataRequest, status: 'approved' });
      expect(getStub).to.have.been.calledTwice;
      expect(getStub).to.have.always.been.calledWith(mockDataRequest.data_request_id);
      expect(lockStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id);
      expect(updateStatusStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id, 'approved');
      expect(rerunStub).to.have.been.calledOnceWithExactly(
        mockDataRequest.download_id,
        mockDataRequest.ticket_id,
        'pending'
      );
      // The status is read under the lock before it is written, and the release follows the write.
      expect(lockStub).to.have.been.calledBefore(updateStatusStub);
      expect(updateStatusStub).to.have.been.calledBefore(rerunStub);
    });

    it('reviewed -> approved is refused with a conflict when the policy has a deny statement, before anything is written', async () => {
      const { lockStub, getStatementsStub, updateStatusStub, rerunStub } = stubStatusChange('reviewed', 'approved');
      getStatementsStub.resolves([policyStatement(PolicyEffect.ALLOW), policyStatement(PolicyEffect.DENY)]);
      const service = new DataRequestService(getMockDBConnection());

      try {
        await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'approved');
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal(
          "This request's policy has a deny statement, which a data release does not apply. Remove it, or replace it with allow statements and expressions, before approving."
        );
      }

      // The statements are read under the policy lock.
      expect(getStatementsStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id);
      expect(lockStub).to.have.been.calledBefore(getStatementsStub);
      expect(updateStatusStub).not.to.have.been.called;
      expect(rerunStub).not.to.have.been.called;
    });

    it('reviewed -> approved is refused with a conflict when the policy has no allow statement, before anything is written', async () => {
      // Verifies: a request created without feature types cannot stage an empty release
      const { lockStub, getStatementsStub, updateStatusStub, rerunStub } = stubStatusChange('reviewed', 'approved');
      getStatementsStub.resolves([]);
      const service = new DataRequestService(getMockDBConnection());

      try {
        await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'approved');
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal(
          "This request's policy has no allow statement, so its data release would be empty. Add a statement for each requested feature type before approving."
        );
      }

      expect(lockStub).to.have.been.calledBefore(getStatementsStub);
      expect(updateStatusStub).not.to.have.been.called;
      expect(rerunStub).not.to.have.been.called;
    });

    for (const urn of ['urn:42:survey:*', 'urn:*:survey:7', 'urn:42:survey:7']) {
      it(`reviewed -> approved is refused with a conflict when the policy has an allow statement for ${urn}, before anything is written`, async () => {
        const { lockStub, getStatementsStub, updateStatusStub, rerunStub } = stubStatusChange('reviewed', 'approved');
        getStatementsStub.resolves([
          policyStatement(PolicyEffect.ALLOW),
          { ...policyStatement(PolicyEffect.ALLOW), submission_feature_urn: urn }
        ]);
        const service = new DataRequestService(getMockDBConnection());

        try {
          await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'approved');
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(
            "This request's policy has a statement narrowed to a submission or a feature, which a data release does not apply. Replace it with urn:*:<feature type>:* and an expression before approving."
          );
        }

        // The statements are read under the policy lock.
        expect(getStatementsStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id);
        expect(lockStub).to.have.been.calledBefore(getStatementsStub);
        expect(updateStatusStub).not.to.have.been.called;
        expect(rerunStub).not.to.have.been.called;
      });
    }

    it('reviewed -> approved is not refused when every statement is an allow statement of a feature type only', async () => {
      const { getStatementsStub, rerunStub } = stubStatusChange('reviewed', 'approved');
      getStatementsStub.resolves([
        policyStatement(PolicyEffect.ALLOW),
        { ...policyStatement(PolicyEffect.ALLOW), submission_feature_urn: 'urn:*:*:*' }
      ]);
      const service = new DataRequestService(getMockDBConnection());

      const result = await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'approved');

      expect(result.status).to.equal('approved');
      expect(rerunStub).to.have.been.calledOnce;
    });

    for (const currentStatus of ['requested', 'denied'] as const) {
      it(`${currentStatus} -> approved is refused before anything is written`, async () => {
        const { lockStub, updateStatusStub, getTeamsStub, rerunStub } = stubStatusChange(currentStatus, 'approved');
        const service = new DataRequestService(getMockDBConnection());

        try {
          await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'approved');
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
        }

        expect(lockStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id);
        expect(updateStatusStub).not.to.have.been.called;
        expect(getTeamsStub).not.to.have.been.called;
        expect(rerunStub).not.to.have.been.called;
      });
    }

    for (const currentStatus of ['requested', 'reviewed', 'approved', 'denied'] as const) {
      it(`${currentStatus} -> denied locks the download’s schedule, then withdraws the releases of the request’s download, after the status is set`, async () => {
        const { lockStub, updateStatusStub, lockScheduleStub, withdrawStub } = stubStatusChange(
          currentStatus,
          'denied'
        );
        const service = new DataRequestService(getMockDBConnection());

        await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'denied');

        expect(lockScheduleStub).to.have.been.calledOnceWithExactly(mockDataRequest.download_id);
        expect(withdrawStub).to.have.been.calledOnceWithExactly(mockDataRequest.download_id);
        // The schedule's lock comes before the withdrawal, so a scheduler tick in flight has committed its version.
        sinon.assert.callOrder(lockStub, updateStatusStub, lockScheduleStub, withdrawStub);
      });
    }

    const movesThatWithdrawNothing: [PolicyStatus, PolicyStatus][] = [
      ['requested', 'reviewed'],
      ['denied', 'reviewed'],
      ['approved', 'reviewed'],
      ['reviewed', 'approved'],
      ['approved', 'approved']
    ];

    for (const [currentStatus, newStatus] of movesThatWithdrawNothing) {
      it(`${currentStatus} -> ${newStatus} withdraws no release`, async () => {
        const { lockScheduleStub, withdrawStub } = stubStatusChange(currentStatus, newStatus);
        const service = new DataRequestService(getMockDBConnection());

        await service.updateDataRequestStatus(mockDataRequest.data_request_id, newStatus);

        expect(lockScheduleStub).not.to.have.been.called;
        expect(withdrawStub).not.to.have.been.called;
      });
    }

    const movesThatStageNothing: [PolicyStatus, PolicyStatus][] = [
      ['requested', 'reviewed'],
      ['denied', 'reviewed'],
      ['approved', 'approved'],
      ['reviewed', 'denied'],
      ['reviewed', 'reviewed'],
      ['approved', 'reviewed'],
      ['approved', 'denied']
    ];

    for (const [currentStatus, newStatus] of movesThatStageNothing) {
      it(`${currentStatus} -> ${newStatus} sets the policy status and stages no release`, async () => {
        const { updateStatusStub, rerunStub } = stubStatusChange(currentStatus, newStatus);
        const service = new DataRequestService(getMockDBConnection());

        const result = await service.updateDataRequestStatus(mockDataRequest.data_request_id, newStatus);

        expect(result.status).to.equal(newStatus);
        expect(updateStatusStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id, newStatus);
        expect(rerunStub).not.to.have.been.called;
      });
    }

    for (const [currentStatus, newStatus] of movesThatStageNothing) {
      it(`${currentStatus} -> ${newStatus} is not refused when the policy has a deny statement`, async () => {
        const { getStatementsStub, updateStatusStub } = stubStatusChange(currentStatus, newStatus);
        getStatementsStub.resolves([policyStatement(PolicyEffect.DENY)]);
        const service = new DataRequestService(getMockDBConnection());

        const result = await service.updateDataRequestStatus(mockDataRequest.data_request_id, newStatus);

        expect(result.status).to.equal(newStatus);
        expect(getStatementsStub).not.to.have.been.called;
        expect(updateStatusStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id, newStatus);
      });
    }

    for (const newStatus of ['reviewed', 'denied', 'requested'] as const) {
      it(`approved -> ${newStatus} ends every team link of the policy, after the status change withdrew the grants`, async () => {
        const { updateStatusStub, getTeamsStub, deleteTeamPolicyStub } = stubStatusChange('approved', newStatus);
        const service = new DataRequestService(getMockDBConnection());

        await service.updateDataRequestStatus(mockDataRequest.data_request_id, newStatus);

        expect(getTeamsStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id);
        expect(deleteTeamPolicyStub).to.have.been.calledTwice;
        expect(deleteTeamPolicyStub.firstCall).to.have.been.calledWithExactly(linkedTeams[0].team_policy_id);
        expect(deleteTeamPolicyStub.secondCall).to.have.been.calledWithExactly(linkedTeams[1].team_policy_id);
        sinon.assert.callOrder(updateStatusStub, getTeamsStub, deleteTeamPolicyStub);
      });
    }

    const movesThatKeepTeamLinks: [PolicyStatus, PolicyStatus][] = [
      ['requested', 'reviewed'],
      ['reviewed', 'approved'],
      ['approved', 'approved'],
      ['reviewed', 'denied']
    ];

    for (const [currentStatus, newStatus] of movesThatKeepTeamLinks) {
      it(`${currentStatus} -> ${newStatus} ends no team link of the policy`, async () => {
        const { getTeamsStub, deleteTeamPolicyStub } = stubStatusChange(currentStatus, newStatus);
        const service = new DataRequestService(getMockDBConnection());

        await service.updateDataRequestStatus(mockDataRequest.data_request_id, newStatus);

        expect(getTeamsStub).not.to.have.been.called;
        expect(deleteTeamPolicyStub).not.to.have.been.called;
      });
    }

    it('locks nothing and writes nothing when the request does not exist', async () => {
      sinon
        .stub(DataRequestRepository.prototype, 'getDataRequestById')
        .rejects(new ApiNotFoundError('Data request not found'));
      const lockStub = sinon.stub(PolicyService.prototype, 'getPolicyWithLock');
      const updateStatusStub = sinon.stub(PolicyService.prototype, 'updatePolicyStatus');
      const rerunStub = sinon.stub(DownloadService.prototype, 'rerunDownload');
      const service = new DataRequestService(getMockDBConnection());

      try {
        await service.updateDataRequestStatus(mockDataRequest.data_request_id, 'approved');
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }

      expect(lockStub).not.to.have.been.called;
      expect(updateStatusStub).not.to.have.been.called;
      expect(rerunStub).not.to.have.been.called;
    });
  });

  describe('deleteDataRequest', () => {
    const stubDelete = () => ({
      getStub: sinon.stub(DataRequestRepository.prototype, 'getDataRequestById').resolves(mockDataRequest),
      policyLockStub: sinon.stub(PolicyService.prototype, 'getPolicyWithLock').resolves({
        policy_id: mockDataRequest.policy_id,
        name: 'Data request policy',
        description: null,
        status: 'approved'
      }),
      withdrawStub: sinon.stub(DownloadService.prototype, 'withdrawDownloadVersions').resolves(),
      endScheduleStub: sinon.stub(DownloadScheduleService.prototype, 'endActiveSchedule').resolves(),
      deleteRequestStub: sinon.stub(DataRequestRepository.prototype, 'deleteDataRequest').resolves(),
      deletePolicyStub: sinon.stub(PolicyService.prototype, 'deletePolicy').resolves()
    });

    it('withdraws the releases of the request’s download, ends its schedule, soft deletes the request and deletes its policy', async () => {
      const { getStub, withdrawStub, endScheduleStub, deleteRequestStub, deletePolicyStub } = stubDelete();
      const service = new DataRequestService(getMockDBConnection());

      await service.deleteDataRequest(mockDataRequest.data_request_id);

      expect(getStub).to.have.been.calledOnceWith(mockDataRequest.data_request_id);
      expect(withdrawStub).to.have.been.calledOnceWithExactly(mockDataRequest.download_id);
      expect(endScheduleStub).to.have.been.calledOnceWithExactly(mockDataRequest.download_id);
      expect(deleteRequestStub).to.have.been.calledOnceWith(mockDataRequest.data_request_id);
      expect(deletePolicyStub).to.have.been.calledOnceWith(mockDataRequest.policy_id);
    });

    it('takes the policy lock before it withdraws, ends or deletes anything', async () => {
      const { policyLockStub, withdrawStub, endScheduleStub, deleteRequestStub, deletePolicyStub } = stubDelete();
      const service = new DataRequestService(getMockDBConnection());

      await service.deleteDataRequest(mockDataRequest.data_request_id);

      expect(policyLockStub).to.have.been.calledOnceWithExactly(mockDataRequest.policy_id);
      sinon.assert.callOrder(policyLockStub, endScheduleStub, withdrawStub, deleteRequestStub, deletePolicyStub);
    });

    it('withdraws, ends and deletes nothing when the policy lock finds no active policy', async () => {
      const { policyLockStub, withdrawStub, endScheduleStub, deleteRequestStub, deletePolicyStub } = stubDelete();
      policyLockStub.rejects(new ApiNotFoundError('Policy not found'));
      const service = new DataRequestService(getMockDBConnection());

      try {
        await service.deleteDataRequest(mockDataRequest.data_request_id);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }

      expect(withdrawStub).not.to.have.been.called;
      expect(endScheduleStub).not.to.have.been.called;
      expect(deleteRequestStub).not.to.have.been.called;
      expect(deletePolicyStub).not.to.have.been.called;
    });
  });
});
