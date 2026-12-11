import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../../__mocks__/db';
import { ApiConflictError, ApiValidationError } from '../../errors/api-error';
import {
  CreatePolicyStatement,
  PolicyEffect,
  PolicyStatement,
  UpdatePolicyStatement
} from '../../models/policy-statement';
import { PolicyRepository } from '../../repositories/authorization/policy-repository';
import { PolicyStatementRepository } from '../../repositories/authorization/policy-statement-repository';
import { TeamPolicyRepository } from '../../repositories/authorization/team-policy-repository';
import { PolicyExpressionRepository } from '../../repositories/policy-expression-repository';
import { PolicyStatementService } from './policy-statement-service';
import { SecurityScopeService } from './security-scope-service';

chai.use(sinonChai);

describe('PolicyStatementService', () => {
  let mockDBConnection: any;
  let service: PolicyStatementService;

  beforeEach(() => {
    mockDBConnection = getMockDBConnection();
    service = new PolicyStatementService(mockDBConnection);
    sinon.stub(SecurityScopeService.prototype, 'ensureSecurityScope').resolves({
      security_scope_id: '55555555-5555-5555-5555-555555555555',
      scope_hash: 'scope-hash',
      urn_submission_id: '1',
      urn_feature_type: 'survey',
      urn_feature_id: '1'
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  const DENY_REFUSAL =
    "A data request's policy cannot have a deny statement. Narrow it with allow statements and expressions.";
  const policyDataRequest = { data_request_id: '66666666-6666-6666-6666-666666666666' };

  describe('deny statements on a data request’s policy', () => {
    const policyId = '22222222-2222-2222-2222-222222222222';
    const statementOf = (effect: PolicyEffect): PolicyStatement => ({
      policy_statement_id: '11111111-1111-1111-1111-111111111111',
      policy_id: policyId,
      effect,
      submission_feature_urn: 'urn:1:survey:1',
      security_scope_id: '55555555-5555-5555-5555-555555555555',
      policy_expression_id: null
    });

    it('createPolicyStatement refuses a deny statement before anything is written', async () => {
      const findDataRequestStub = sinon
        .stub(PolicyRepository.prototype, 'findPolicyDataRequest')
        .resolves(policyDataRequest);
      const insertStub = sinon.stub(PolicyStatementRepository.prototype, 'insertPolicyStatement');
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy');

      try {
        await service.createPolicyStatement({
          policy_id: policyId,
          effect: PolicyEffect.DENY,
          submission_feature_urn: 'urn:1:survey:1'
        });
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal(DENY_REFUSAL);
      }

      expect(findDataRequestStub).to.have.been.calledOnceWithExactly(policyId);
      expect(insertStub).not.to.have.been.called;
      expect(refreshStub).not.to.have.been.called;
    });

    it('createPolicyStatement stores a deny statement on a policy no data request owns', async () => {
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      const insertStub = sinon
        .stub(PolicyStatementRepository.prototype, 'insertPolicyStatement')
        .resolves(statementOf(PolicyEffect.DENY));
      sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const result = await service.createPolicyStatement({
        policy_id: policyId,
        effect: PolicyEffect.DENY,
        submission_feature_urn: 'urn:1:survey:1'
      });

      expect(result.effect).to.equal(PolicyEffect.DENY);
      expect(insertStub).to.have.been.calledOnce;
    });

    it('createPolicyStatement does not look for a data request when the effect is allow', async () => {
      const findDataRequestStub = sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest');
      sinon
        .stub(PolicyStatementRepository.prototype, 'insertPolicyStatement')
        .resolves(statementOf(PolicyEffect.ALLOW));
      sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      await service.createPolicyStatement({
        policy_id: policyId,
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:*:survey:*'
      });

      expect(findDataRequestStub).not.to.have.been.called;
    });

    for (const storedEffect of [PolicyEffect.ALLOW, PolicyEffect.DENY]) {
      it(`updatePolicyStatement refuses a payload that sets deny on a stored ${storedEffect} statement, before anything is written`, async () => {
        sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(statementOf(storedEffect));
        const findDataRequestStub = sinon
          .stub(PolicyRepository.prototype, 'findPolicyDataRequest')
          .resolves(policyDataRequest);
        const updateStub = sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement');
        const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy');

        try {
          await service.updatePolicyStatement('11111111-1111-1111-1111-111111111111', { effect: PolicyEffect.DENY });
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(DENY_REFUSAL);
        }

        expect(findDataRequestStub).to.have.been.calledOnceWithExactly(policyId);
        expect(updateStub).not.to.have.been.called;
        expect(refreshStub).not.to.have.been.called;
      });
    }

    it('updatePolicyStatement saves an update that does not include the effect of a stored deny statement, without looking for a data request', async () => {
      const stored = statementOf(PolicyEffect.DENY);
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(stored);
      const findDataRequestStub = sinon
        .stub(PolicyRepository.prototype, 'findPolicyDataRequest')
        .resolves(policyDataRequest);
      const updateStub = sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement').resolves(stored);

      const result = await service.updatePolicyStatement(stored.policy_statement_id, { policy_expression_id: null });

      expect(result).to.eql(stored);
      expect(findDataRequestStub).not.to.have.been.called;
      expect(updateStub).to.have.been.calledOnce;
    });

    it('updatePolicyStatement does not look for a data request when the payload sets allow', async () => {
      const stored = statementOf(PolicyEffect.DENY);
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(stored);
      const findDataRequestStub = sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest');
      sinon
        .stub(PolicyStatementRepository.prototype, 'updatePolicyStatement')
        .resolves(statementOf(PolicyEffect.ALLOW));
      sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      await service.updatePolicyStatement(stored.policy_statement_id, { effect: PolicyEffect.ALLOW });

      expect(findDataRequestStub).not.to.have.been.called;
    });
  });

  describe('statements narrowed to a submission or a feature on a data request’s policy', () => {
    const NARROWED_REFUSAL =
      "A data request's policy applies statements by feature type only. Use urn:*:<feature type>:* and narrow it with an expression.";
    const policyId = '22222222-2222-2222-2222-222222222222';
    const statementOf = (urn: string): PolicyStatement => ({
      policy_statement_id: '11111111-1111-1111-1111-111111111111',
      policy_id: policyId,
      effect: PolicyEffect.ALLOW,
      submission_feature_urn: urn,
      security_scope_id: '55555555-5555-5555-5555-555555555555',
      policy_expression_id: null
    });
    const narrowedUrns = ['urn:42:survey:*', 'urn:*:survey:7', 'urn:42:survey:7'];

    for (const urn of narrowedUrns) {
      it(`createPolicyStatement refuses an allow statement for ${urn} before anything is written`, async () => {
        const findDataRequestStub = sinon
          .stub(PolicyRepository.prototype, 'findPolicyDataRequest')
          .resolves(policyDataRequest);
        const insertStub = sinon.stub(PolicyStatementRepository.prototype, 'insertPolicyStatement');
        const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy');

        try {
          await service.createPolicyStatement({
            policy_id: policyId,
            effect: PolicyEffect.ALLOW,
            submission_feature_urn: urn
          });
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(NARROWED_REFUSAL);
        }

        expect(findDataRequestStub).to.have.been.calledOnceWithExactly(policyId);
        expect(insertStub).not.to.have.been.called;
        expect(refreshStub).not.to.have.been.called;
      });

      it(`updatePolicyStatement refuses a payload that sets the URN to ${urn}, before anything is written`, async () => {
        sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(statementOf('urn:*:survey:*'));
        const findDataRequestStub = sinon
          .stub(PolicyRepository.prototype, 'findPolicyDataRequest')
          .resolves(policyDataRequest);
        const updateStub = sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement');
        const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy');

        try {
          await service.updatePolicyStatement('11111111-1111-1111-1111-111111111111', {
            submission_feature_urn: urn
          });
          expect.fail();
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal(NARROWED_REFUSAL);
        }

        expect(findDataRequestStub).to.have.been.calledOnceWithExactly(policyId);
        expect(updateStub).not.to.have.been.called;
        expect(refreshStub).not.to.have.been.called;
      });
    }

    it('createPolicyStatement gives the deny refusal when the statement is both deny and narrowed', async () => {
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(policyDataRequest);

      try {
        await service.createPolicyStatement({
          policy_id: policyId,
          effect: PolicyEffect.DENY,
          submission_feature_urn: 'urn:42:survey:7'
        });
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal(DENY_REFUSAL);
      }
    });

    it('createPolicyStatement stores a narrowed statement on a policy no data request owns', async () => {
      const findDataRequestStub = sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      const insertStub = sinon
        .stub(PolicyStatementRepository.prototype, 'insertPolicyStatement')
        .resolves(statementOf('urn:42:survey:7'));
      sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const result = await service.createPolicyStatement({
        policy_id: policyId,
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:42:survey:7'
      });

      expect(result.submission_feature_urn).to.equal('urn:42:survey:7');
      expect(findDataRequestStub).to.have.been.calledOnceWithExactly(policyId);
      expect(insertStub).to.have.been.calledOnce;
    });

    it('updatePolicyStatement saves a narrowed URN on a policy no data request owns', async () => {
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(statementOf('urn:*:survey:*'));
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      const updateStub = sinon
        .stub(PolicyStatementRepository.prototype, 'updatePolicyStatement')
        .resolves(statementOf('urn:42:survey:*'));
      sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const result = await service.updatePolicyStatement('11111111-1111-1111-1111-111111111111', {
        submission_feature_urn: 'urn:42:survey:*'
      });

      expect(result.submission_feature_urn).to.equal('urn:42:survey:*');
      expect(updateStub).to.have.been.calledOnce;
    });

    it('updatePolicyStatement does not look for a data request when the payload sets a URN of a feature type only', async () => {
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(statementOf('urn:*:survey:*'));
      const findDataRequestStub = sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest');
      sinon
        .stub(PolicyStatementRepository.prototype, 'updatePolicyStatement')
        .resolves(statementOf('urn:*:telemetry:*'));
      sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      await service.updatePolicyStatement('11111111-1111-1111-1111-111111111111', {
        submission_feature_urn: 'urn:*:telemetry:*'
      });

      expect(findDataRequestStub).not.to.have.been.called;
    });

    it('updatePolicyStatement saves an update that does not include the URN of a stored narrowed statement, without looking for a data request', async () => {
      const stored = statementOf('urn:42:survey:7');
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(stored);
      const findDataRequestStub = sinon
        .stub(PolicyRepository.prototype, 'findPolicyDataRequest')
        .resolves(policyDataRequest);
      const updateStub = sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement').resolves(stored);

      const result = await service.updatePolicyStatement(stored.policy_statement_id, { policy_expression_id: null });

      expect(result).to.eql(stored);
      expect(findDataRequestStub).not.to.have.been.called;
      expect(updateStub).to.have.been.calledOnce;
    });
  });

  describe('createPolicyStatement', () => {
    it('should call repository.insertPolicyStatement and return the created record', async () => {
      const mockStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:1:survey:1',
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        policy_expression_id: null
      };
      // The URN names a submission and a feature, so the service looks for an owning data request.
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      const stub = sinon.stub(PolicyStatementRepository.prototype, 'insertPolicyStatement').resolves(mockStatement);
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const input: CreatePolicyStatement = {
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:1:survey:1'
      };

      const result = await service.createPolicyStatement(input);

      expect(stub).to.have.been.calledWith({
        policy_id: input.policy_id,
        effect: input.effect,
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        policy_expression_id: undefined
      });
      expect(refreshStub).to.have.been.calledOnceWith('22222222-2222-2222-2222-222222222222');
      expect(result).to.eql(mockStatement);
    });

    it('validates and persists policy_expression_id when provided', async () => {
      const linkedStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:1:survey:1',
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        policy_expression_id: '33333333-3333-3333-3333-333333333333'
      };
      // The URN names a submission and a feature, so the service looks for an owning data request.
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      const insertStub = sinon
        .stub(PolicyStatementRepository.prototype, 'insertPolicyStatement')
        .resolves(linkedStatement);
      sinon.stub(PolicyExpressionRepository.prototype, 'getPolicyExpressionById').resolves({
        policy_expression_id: '33333333-3333-3333-3333-333333333333',
        policy_id: '22222222-2222-2222-2222-222222222222',
        expression_id: '44444444-4444-4444-4444-444444444444',
        name: null,
        description: null
      });
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const input: CreatePolicyStatement = {
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:1:survey:1',
        policy_expression_id: '33333333-3333-3333-3333-333333333333'
      };
      const result = await service.createPolicyStatement(input);

      expect(insertStub).to.have.been.calledOnceWithExactly({
        policy_id: input.policy_id,
        effect: input.effect,
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        policy_expression_id: input.policy_expression_id
      });
      expect(refreshStub).to.have.been.calledOnceWith('22222222-2222-2222-2222-222222222222');
      expect(result).to.eql(linkedStatement);
    });
  });
  describe('getPolicyStatements', () => {
    it('should call repository.getPolicyStatements and return the records', async () => {
      const mockStatements: PolicyStatement[] = [
        {
          policy_statement_id: '11111111-1111-1111-1111-111111111111',
          policy_id: '22222222-2222-2222-2222-222222222222',
          effect: PolicyEffect.DENY,
          submission_feature_urn: 'urn:1:survey:1',
          security_scope_id: '55555555-5555-5555-5555-555555555555',
          policy_expression_id: null
        },
        {
          policy_statement_id: '33333333-3333-3333-3333-333333333333',
          policy_id: '22222222-2222-2222-2222-222222222222',
          effect: PolicyEffect.ALLOW,
          submission_feature_urn: 'urn:1:survey:3',
          security_scope_id: '55555555-5555-5555-5555-555555555555',
          policy_expression_id: null
        }
      ];

      const stub = sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatements').resolves(mockStatements);

      const result = await service.getPolicyStatements('22222222-2222-2222-2222-222222222222');

      expect(stub).to.have.been.calledWith('22222222-2222-2222-2222-222222222222');
      expect(result).to.eql(mockStatements);
    });
  });

  describe('getActiveStatementsWithExpressionByPolicyId', () => {
    it('passes through to the repository and returns the result unchanged', async () => {
      const mockRows = [
        {
          policy_statement_id: '11111111-1111-1111-1111-111111111111',
          urn_submission_id: '*',
          urn_feature_type: 'survey',
          effect: PolicyEffect.ALLOW,
          expression_id: null
        },
        {
          policy_statement_id: '22222222-2222-2222-2222-222222222222',
          urn_submission_id: '*',
          urn_feature_type: 'observation',
          effect: PolicyEffect.ALLOW,
          expression_id: '33333333-3333-3333-3333-333333333333'
        }
      ];
      const stub = sinon
        .stub(PolicyStatementRepository.prototype, 'getActiveStatementsWithExpressionByPolicyId')
        .resolves(mockRows);

      const result = await service.getActiveStatementsWithExpressionByPolicyId('44444444-4444-4444-4444-444444444444');

      expect(stub).to.have.been.calledOnceWith('44444444-4444-4444-4444-444444444444');
      expect(result).to.eql(mockRows);
    });
  });

  describe('updatePolicyStatement', () => {
    it('should call repository.updatePolicyStatement and return the updated record', async () => {
      const mockStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.DENY,
        submission_feature_urn: 'urn:1:survey:1',
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        policy_expression_id: null
      };
      const stub = sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement').resolves(mockStatement);
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(mockStatement);
      // No data request owns the policy, so a deny effect is not refused.
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const updateData: UpdatePolicyStatement = {
        effect: PolicyEffect.DENY,
        submission_feature_urn: 'urn:1:survey:1'
      };

      const result = await service.updatePolicyStatement('11111111-1111-1111-1111-111111111111', updateData);

      expect(stub).to.have.been.calledWith('11111111-1111-1111-1111-111111111111', {
        policy_id: undefined,
        effect: updateData.effect,
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        policy_expression_id: undefined,
        record_end_date: undefined
      });
      expect(refreshStub).to.not.have.been.called;
      expect(result).to.eql(mockStatement);
    });

    it('updates policy_expression_id without refreshing URN-derived access scopes', async () => {
      const updatedStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.DENY,
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        submission_feature_urn: 'urn:1:survey:1',
        policy_expression_id: null
      };
      const linkedStatement: PolicyStatement = {
        ...updatedStatement,
        policy_expression_id: '33333333-3333-3333-3333-333333333333'
      };
      const updateStub = sinon
        .stub(PolicyStatementRepository.prototype, 'updatePolicyStatement')
        .resolves(linkedStatement);
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(updatedStatement);
      sinon.stub(PolicyExpressionRepository.prototype, 'getPolicyExpressionById').resolves({
        policy_expression_id: '33333333-3333-3333-3333-333333333333',
        policy_id: '22222222-2222-2222-2222-222222222222',
        expression_id: '44444444-4444-4444-4444-444444444444',
        name: null,
        description: null
      });
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const updateData = {
        policy_expression_id: '33333333-3333-3333-3333-333333333333'
      };
      const result = await service.updatePolicyStatement('11111111-1111-1111-1111-111111111111', updateData);

      expect(updateStub).to.have.been.calledOnceWithExactly('11111111-1111-1111-1111-111111111111', {
        policy_id: undefined,
        effect: undefined,
        security_scope_id: undefined,
        policy_expression_id: updateData.policy_expression_id,
        record_end_date: undefined
      });
      expect(refreshStub).to.not.have.been.called;
      expect(result).to.eql(linkedStatement);
    });

    it('clears policy_expression_id without refreshing URN-derived access scopes', async () => {
      const updatedStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.DENY,
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        submission_feature_urn: 'urn:1:survey:1',
        policy_expression_id: '33333333-3333-3333-3333-333333333333'
      };
      const unlinkedStatement: PolicyStatement = { ...updatedStatement, policy_expression_id: null };
      sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement').resolves(unlinkedStatement);
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(updatedStatement);
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      const result = await service.updatePolicyStatement('11111111-1111-1111-1111-111111111111', {
        policy_expression_id: null
      });

      expect(refreshStub).to.not.have.been.called;
      expect(result).to.eql(unlinkedStatement);
    });

    it('refreshes access when the URN changes', async () => {
      const existingStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.ALLOW,
        security_scope_id: '44444444-4444-4444-4444-444444444444',
        submission_feature_urn: 'urn:1:survey:1',
        policy_expression_id: null
      };
      const updatedStatement: PolicyStatement = {
        ...existingStatement,
        submission_feature_urn: 'urn:1:survey:2'
      };
      // The new URN names a submission and a feature, so the service looks for an owning data request.
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(existingStatement);
      sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement').resolves(updatedStatement);
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      await service.updatePolicyStatement(existingStatement.policy_statement_id, {
        submission_feature_urn: 'urn:1:survey:2'
      });

      expect(refreshStub).to.have.been.calledOnceWith(existingStatement.policy_id);
    });

    it('rejects moving an existing statement to another policy', async () => {
      const existingStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.ALLOW,
        submission_feature_urn: 'urn:1:survey:1',
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        policy_expression_id: '33333333-3333-3333-3333-333333333333'
      };
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(existingStatement);
      const updateStub = sinon.stub(PolicyStatementRepository.prototype, 'updatePolicyStatement');
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      try {
        await service.updatePolicyStatement(existingStatement.policy_statement_id, {
          policy_id: '44444444-4444-4444-4444-444444444444'
        });
        expect.fail('expected updatePolicyStatement to reject policy moves');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal(
          'Policy statement cannot be moved to a different policy'
        );
      }

      expect(updateStub).to.not.have.been.called;
      expect(refreshStub).to.not.have.been.called;
    });
  });

  describe('deletePolicyStatement', () => {
    it('should call repository.deletePolicyStatement', async () => {
      const mockStatement: PolicyStatement = {
        policy_statement_id: '11111111-1111-1111-1111-111111111111',
        policy_id: '22222222-2222-2222-2222-222222222222',
        effect: PolicyEffect.DENY,
        security_scope_id: '55555555-5555-5555-5555-555555555555',
        submission_feature_urn: 'urn:1:survey:1',
        policy_expression_id: null
      };
      sinon.stub(PolicyStatementRepository.prototype, 'getPolicyStatement').resolves(mockStatement);
      sinon
        .stub(TeamPolicyRepository.prototype, 'getTeamPolicies')
        .resolves([{ team_policy_id: 'tp-1', team_id: 'team-1', policy_id: mockStatement.policy_id } as any]);
      const stub = sinon.stub(PolicyStatementRepository.prototype, 'deletePolicyStatement').resolves();
      const rebuildStub = sinon.stub(SecurityScopeService.prototype, 'rebuildTeamSecurityScopesForTeams').resolves();
      const refreshStub = sinon.stub(SecurityScopeService.prototype, 'refreshAccessForPolicy').resolves();

      await service.deletePolicyStatement('11111111-1111-1111-1111-111111111111');

      expect(stub).to.have.been.calledWith('11111111-1111-1111-1111-111111111111');
      expect(rebuildStub).to.have.been.calledOnceWith(['team-1']);
      expect(refreshStub).to.not.have.been.called;
    });
  });
});
