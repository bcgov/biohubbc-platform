import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../../__mocks__/db';
import { ApiConflictError, ApiExecuteSQLError, ApiValidationError } from '../../errors/api-error';
import { SecurityScopeRepository } from '../../repositories/authorization/security-scope-repository';
import { TeamPolicyRepository } from '../../repositories/authorization/team-policy-repository';
import { SecurityScopeService } from './security-scope-service';

chai.use(sinonChai);

/**
 * What the connection throws when a lock is not granted within `lock_timeout`.
 *
 * @return {*}  {ApiConflictError}
 */
const lockNotAvailableError = (): ApiConflictError =>
  new ApiConflictError('Another change to the same data is in progress. Try again in a moment.');

describe('SecurityScopeService', () => {
  let mockDBConnection: ReturnType<typeof getMockDBConnection>;
  let service: SecurityScopeService;

  beforeEach(() => {
    mockDBConnection = getMockDBConnection();
    service = new SecurityScopeService(mockDBConnection);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('rebuildTeamSecurityScopesForTeams', () => {
    it('rebuilds each affected team', async () => {
      const deleteTeamScopesStub = sinon.stub(SecurityScopeRepository.prototype, 'deleteTeamSecurityScopes').resolves();
      const insertFromChainStub = sinon
        .stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesFromPolicyChain')
        .resolves();

      await service.rebuildTeamSecurityScopesForTeams(['team-a', 'team-b']);

      expect(deleteTeamScopesStub).to.have.been.calledTwice;
      expect(deleteTeamScopesStub.firstCall).to.have.been.calledWith('team-a');
      expect(deleteTeamScopesStub.secondCall).to.have.been.calledWith('team-b');
      expect(insertFromChainStub).to.have.been.calledTwice;
    });
  });

  describe('rebuildTeamSecurityScopes', () => {
    it('deletes then re-derives team scopes from the policy chain', async () => {
      const deleteStub = sinon.stub(SecurityScopeRepository.prototype, 'deleteTeamSecurityScopes').resolves();
      const insertStub = sinon
        .stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesFromPolicyChain')
        .resolves();

      await service.rebuildTeamSecurityScopes('team-1');

      expect(deleteStub).to.have.been.calledOnceWith('team-1');
      expect(insertStub).to.have.been.calledOnceWith('team-1');
      expect(deleteStub).to.have.been.calledBefore(insertStub);
    });
  });

  describe('materializeStatementScopesAndTeamAccess', () => {
    const teamId = 'team-1';
    const policyId = 'policy-1';
    const scopeIdOne = '11111111-1111-1111-1111-111111111111';
    const scopeIdTwo = '22222222-2222-2222-2222-222222222222';

    beforeEach(() => {
      // Every statement scope is held, so no bitmap is cleared.
      sinon.stub(SecurityScopeRepository.prototype, 'lockUnheldSecurityScopesForFeatureIdsUpdate').resolves([]);
    });

    it('A1: materializes ALLOW statements then issues the team grant (effect gate + ordering)', async () => {
      const getStatementsStub = sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }, { security_scope_id: scopeIdTwo }]);

      const publishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'stub-job-id' });

      const insertTeamGrantStub = sinon
        .stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesForPolicy')
        .resolves();

      await service.materializeStatementScopesAndTeamAccess(teamId, policyId);

      expect(getStatementsStub).to.have.been.calledOnceWith(policyId);
      expect(publishStub).to.have.been.calledTwice;
      expect(publishStub.firstCall).to.have.been.calledWith(mockDBConnection, {
        securityScopeId: scopeIdOne,
        submissionId: null
      });
      expect(publishStub.secondCall).to.have.been.calledWith(mockDBConnection, {
        securityScopeId: scopeIdTwo,
        submissionId: null
      });
      expect(insertTeamGrantStub).to.have.been.calledOnceWith(teamId, policyId);
      expect(publishStub).to.have.been.calledBefore(insertTeamGrantStub);
    });

    it('A2: not approved → short-circuits before any materialization or team grant', async () => {
      sinon.stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy').resolves([]);

      const insertScopeStub = sinon.stub(SecurityScopeRepository.prototype, 'insertSecurityScope');
      const publishStub = sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob');
      const insertTeamGrantStub = sinon.stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesForPolicy');

      await service.materializeStatementScopesAndTeamAccess(teamId, policyId);

      expect(insertScopeStub).not.to.have.been.called;
      expect(publishStub).not.to.have.been.called;
      expect(insertTeamGrantStub).not.to.have.been.called;
    });

    it('A3: approved with zero ALLOW statements → same observable behavior as A2 (no team grant)', async () => {
      // The repository returns `[]` both when the policy is not approved AND when
      // the policy is approved but has no active ALLOW statements (the SQL filters
      // on both gates). At the service layer the two cases are indistinguishable
      // and both short-circuit before the team-grant insert. The integration test
      // suite covers the SQL-layer distinction.
      sinon.stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy').resolves([]);

      const insertScopeStub = sinon.stub(SecurityScopeRepository.prototype, 'insertSecurityScope');
      const insertTeamGrantStub = sinon.stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesForPolicy');

      await service.materializeStatementScopesAndTeamAccess(teamId, policyId);

      expect(insertScopeStub).not.to.have.been.called;
      expect(insertTeamGrantStub).not.to.have.been.called;
    });

    it('A4: ALLOW statement scope exists → anchor re-queued and team grant inserted', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }]);
      const publishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'stub-job-id' });
      const insertTeamGrantStub = sinon
        .stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesForPolicy')
        .resolves();

      await service.materializeStatementScopesAndTeamAccess(teamId, policyId);

      expect(publishStub).to.have.been.calledOnceWith(mockDBConnection, {
        securityScopeId: scopeIdOne,
        submissionId: null
      });
      expect(insertTeamGrantStub).to.have.been.calledOnceWith(teamId, policyId);
    });

    it('A5: called twice with the same args → both resolve (idempotency)', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }]);
      const publishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'stub-job-id' });
      const insertTeamGrantStub = sinon
        .stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesForPolicy')
        .resolves();

      await service.materializeStatementScopesAndTeamAccess(teamId, policyId);
      await service.materializeStatementScopesAndTeamAccess(teamId, policyId);

      // Idempotency at this layer means the service runs the same chain on each call
      // without early-exit or throw. SQL-level dedup (ON CONFLICT DO NOTHING) is the
      // production safety net; the integration test suite covers that.
      expect(publishStub).to.have.been.calledTwice;
      expect(insertTeamGrantStub).to.have.been.calledTwice;
    });

    it('A6: publish failure on the first statement aborts before the team grant runs', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }, { security_scope_id: scopeIdTwo }]);

      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .rejects(new Error('pg-boss unavailable'));
      const insertTeamGrantStub = sinon
        .stub(SecurityScopeRepository.prototype, 'insertTeamSecurityScopesForPolicy')
        .resolves();

      try {
        await service.materializeStatementScopesAndTeamAccess(teamId, policyId);
        expect.fail('expected materializeStatementScopesAndTeamAccess to throw');
      } catch (error) {
        expect((error as Error).message).to.equal('pg-boss unavailable');
      }

      // Sequential for-await — second statement never reached, team grant never runs.
      expect(insertTeamGrantStub).not.to.have.been.called;
    });
  });

  describe('materializePolicyStatementScopes', () => {
    const policyId = 'policy-1';
    const scopeIdOne = '11111111-1111-1111-1111-111111111111';
    const scopeIdTwo = '22222222-2222-2222-2222-222222222222';
    let lockUnheldStub: sinon.SinonStub;
    let clearUnheldStub: sinon.SinonStub;

    beforeEach(() => {
      lockUnheldStub = sinon
        .stub(SecurityScopeRepository.prototype, 'lockUnheldSecurityScopesForFeatureIdsUpdate')
        .resolves([]);
      clearUnheldStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateUnheldSecurityScopeFeatureIdsToNull')
        .resolves();
    });

    it('does not clear a bitmap when a team holds every statement scope', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }, { security_scope_id: scopeIdTwo }]);
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      await service.materializePolicyStatementScopes(policyId);

      expect(lockUnheldStub).to.have.been.calledOnceWithExactly([scopeIdOne, scopeIdTwo]);
      expect(clearUnheldStub).not.to.have.been.called;
    });

    it('locks the unheld statement scopes, then clears their bitmaps, before any job is published', async () => {
      lockUnheldStub.resolves([{ security_scope_id: scopeIdTwo }]);
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }, { security_scope_id: scopeIdTwo }]);
      const anchorPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      await service.materializePolicyStatementScopes(policyId);

      expect(lockUnheldStub).to.have.been.calledOnceWithExactly([scopeIdOne, scopeIdTwo]);
      expect(clearUnheldStub).to.have.been.calledOnceWithExactly([scopeIdTwo]);
      expect(lockUnheldStub).to.have.been.calledBefore(clearUnheldStub);
      expect(clearUnheldStub).to.have.been.calledBefore(anchorPublishStub);
    });

    it("publishes a bitmap job for each statement scope, after that scope's anchor job", async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }, { security_scope_id: scopeIdTwo }]);
      const anchorPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      const bitmapPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      const materialized = await service.materializePolicyStatementScopes(policyId);

      expect(materialized).to.be.true;
      expect(bitmapPublishStub).to.have.been.calledTwice;
      expect(bitmapPublishStub.firstCall).to.have.been.calledWithExactly(mockDBConnection, {
        securityScopeId: scopeIdOne,
        submissionId: null
      });
      expect(bitmapPublishStub.secondCall).to.have.been.calledWithExactly(mockDBConnection, {
        securityScopeId: scopeIdTwo,
        submissionId: null
      });
      expect(anchorPublishStub.firstCall).to.have.been.calledBefore(bitmapPublishStub.firstCall);
      expect(bitmapPublishStub.firstCall).to.have.been.calledBefore(anchorPublishStub.secondCall);
    });

    it('publishes neither job when the policy has no active ALLOW statements', async () => {
      sinon.stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy').resolves([]);
      const anchorPublishStub = sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob');
      const bitmapPublishStub = sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob');

      const materialized = await service.materializePolicyStatementScopes(policyId);

      expect(materialized).to.be.false;
      expect(anchorPublishStub).not.to.have.been.called;
      expect(bitmapPublishStub).not.to.have.been.called;
      expect(lockUnheldStub).not.to.have.been.called;
      expect(clearUnheldStub).not.to.have.been.called;
    });

    it('throws when the bitmap publish fails, before the next statement is reached', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }, { security_scope_id: scopeIdTwo }]);
      const anchorPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .rejects(new Error('pg-boss unavailable'));

      try {
        await service.materializePolicyStatementScopes(policyId);
        expect.fail('expected materializePolicyStatementScopes to throw');
      } catch (error) {
        expect((error as Error).message).to.equal('pg-boss unavailable');
      }

      expect(anchorPublishStub).to.have.been.calledOnce;
    });
  });

  describe('refreshAccessForPolicy', () => {
    it('skips materialization and grant rebuilds when no teams are linked to the policy', async () => {
      sinon.stub(TeamPolicyRepository.prototype, 'getTeamPolicies').resolves([]);
      const materializeStub = sinon.stub(service, 'materializePolicyStatementScopes').resolves(true);
      const rebuildStub = sinon.stub(service, 'rebuildTeamSecurityScopes').resolves();

      await service.refreshAccessForPolicy('policy-1');

      expect(materializeStub).to.not.have.been.called;
      expect(rebuildStub).to.not.have.been.called;
    });

    it('materializes current policy scopes once and rebuilds each linked team', async () => {
      sinon.stub(TeamPolicyRepository.prototype, 'getTeamPolicies').resolves([
        { team_policy_id: 'tp-1', team_id: 'team-1', policy_id: 'policy-1' },
        { team_policy_id: 'tp-2', team_id: 'team-2', policy_id: 'policy-1' }
      ] as any);
      const materializeStub = sinon.stub(service, 'materializePolicyStatementScopes').resolves(true);
      const rebuildStub = sinon.stub(service, 'rebuildTeamSecurityScopes').resolves();

      await service.refreshAccessForPolicy('policy-1');

      expect(materializeStub).to.have.been.calledOnceWith('policy-1');
      expect(rebuildStub).to.have.been.calledTwice;
      expect(rebuildStub.firstCall).to.have.been.calledWith('team-1');
      expect(rebuildStub.secondCall).to.have.been.calledWith('team-2');
      expect(materializeStub).to.have.been.calledBefore(rebuildStub);
    });
  });

  describe('triggerAnchorComputationForSubmission', () => {
    it('publishes anchor computation jobs for each matching scope', async () => {
      const findStub = sinon
        .stub(SecurityScopeRepository.prototype, 'findScopeIdsMatchingSubmission')
        .resolves([{ security_scope_id: 'scope-1' }, { security_scope_id: 'scope-2' }]);
      const publishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      await service.triggerAnchorComputationForSubmission(42);

      expect(findStub).to.have.been.calledOnceWith(42);
      expect(publishStub).to.have.been.calledTwice;
      expect(publishStub.firstCall).to.have.been.calledWith(mockDBConnection, {
        securityScopeId: 'scope-1',
        submissionId: 42
      });
      expect(publishStub.secondCall).to.have.been.calledWith(mockDBConnection, {
        securityScopeId: 'scope-2',
        submissionId: 42
      });
    });

    it("publishes a bitmap refresh job carrying the submission for each matching scope, after that scope's anchor job", async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findScopeIdsMatchingSubmission')
        .resolves([{ security_scope_id: 'scope-1' }, { security_scope_id: 'scope-2' }]);
      const anchorPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      const bitmapPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      await service.triggerAnchorComputationForSubmission(42);

      expect(bitmapPublishStub).to.have.been.calledTwice;
      expect(bitmapPublishStub.firstCall).to.have.been.calledWithExactly(mockDBConnection, {
        securityScopeId: 'scope-1',
        submissionId: 42
      });
      expect(bitmapPublishStub.secondCall).to.have.been.calledWithExactly(mockDBConnection, {
        securityScopeId: 'scope-2',
        submissionId: 42
      });
      expect(anchorPublishStub.firstCall).to.have.been.calledBefore(bitmapPublishStub.firstCall);
      expect(bitmapPublishStub.firstCall).to.have.been.calledBefore(anchorPublishStub.secondCall);
    });

    it('does not publish when no scopes match the submission', async () => {
      const findStub = sinon.stub(SecurityScopeRepository.prototype, 'findScopeIdsMatchingSubmission').resolves([]);
      const publishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      const bitmapPublishStub = sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob');

      await service.triggerAnchorComputationForSubmission(999);

      expect(findStub).to.have.been.calledOnceWith(999);
      expect(publishStub).not.to.have.been.called;
      expect(bitmapPublishStub).not.to.have.been.called;
    });

    it('throws when publishComputeScopeAnchorsJob throws (trigger loop)', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findScopeIdsMatchingSubmission')
        .resolves([{ security_scope_id: 'scope-1' }]);
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .rejects(new Error('pg-boss unavailable'));
      const bitmapPublishStub = sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob');

      try {
        await service.triggerAnchorComputationForSubmission(1);
        expect.fail('expected triggerAnchorComputationForSubmission to throw');
      } catch (error) {
        expect((error as Error).message).to.equal('pg-boss unavailable');
      }

      expect(bitmapPublishStub).not.to.have.been.called;
    });

    it('throws when the bitmap publish fails, before the next scope is reached', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findScopeIdsMatchingSubmission')
        .resolves([{ security_scope_id: 'scope-1' }, { security_scope_id: 'scope-2' }]);
      const anchorPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .rejects(new Error('pg-boss unavailable'));

      try {
        await service.triggerAnchorComputationForSubmission(1);
        expect.fail('expected triggerAnchorComputationForSubmission to throw');
      } catch (error) {
        expect((error as Error).message).to.equal('pg-boss unavailable');
      }

      expect(anchorPublishStub).to.have.been.calledOnce;
    });
  });

  describe('deleteStaleAnchorBatch', () => {
    it('delegates to repository and returns batch result', async () => {
      const stub = sinon
        .stub(SecurityScopeRepository.prototype, 'deleteStaleAnchorBatch')
        .resolves({ pageLastId: 5000 });

      const result = await service.deleteStaleAnchorBatch('scope-1', 0, 42);

      expect(stub).to.have.been.calledOnceWith('scope-1', 0, 42);
      expect(result).to.deep.equal({ pageLastId: 5000 });
    });

    it('returns null when no more anchors', async () => {
      sinon.stub(SecurityScopeRepository.prototype, 'deleteStaleAnchorBatch').resolves(null);

      const result = await service.deleteStaleAnchorBatch('scope-1', 5000, null);

      expect(result).to.be.null;
    });
  });

  describe('resolveUrnForScope', () => {
    it('returns URN from repository', async () => {
      const urn = { urn_submission_id: '*', urn_feature_type: 'telemetry', urn_feature_id: '*' };
      sinon.stub(SecurityScopeRepository.prototype, 'resolveUrnForScope').resolves(urn);

      const result = await service.resolveUrnForScope('scope-1');

      expect(result).to.deep.equal(urn);
    });

    it('returns null when no active policy statements', async () => {
      sinon.stub(SecurityScopeRepository.prototype, 'resolveUrnForScope').resolves(null);

      const result = await service.resolveUrnForScope('scope-1');

      expect(result).to.be.null;
    });
  });

  describe('computeAnchorBatch', () => {
    const urn = { urn_submission_id: '*', urn_feature_type: 'telemetry', urn_feature_id: '*' };

    it('delegates to repository and returns batch result', async () => {
      const stub = sinon.stub(SecurityScopeRepository.prototype, 'computeAnchorBatch').resolves({ pageLastId: 5000 });

      const result = await service.computeAnchorBatch('scope-1', urn, 0, 42);

      expect(stub).to.have.been.calledOnceWith('scope-1', urn, 0, 42);
      expect(result).to.deep.equal({ pageLastId: 5000 });
    });

    it('returns null when no more candidates', async () => {
      sinon.stub(SecurityScopeRepository.prototype, 'computeAnchorBatch').resolves(null);

      const result = await service.computeAnchorBatch('scope-1', urn, 5000, null);

      expect(result).to.be.null;
    });
  });

  describe('startScopeFeatureBitmapBuild', () => {
    it('gives the scope an empty bitmap if it has none', async () => {
      const stub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsToEmptyIfNull')
        .resolves();

      await service.startScopeFeatureBitmapBuild('scope-1');

      expect(stub).to.have.been.calledOnceWith('scope-1');
    });
  });

  describe('buildScopeFeatureBitmapBatch', () => {
    const wildcardUrn = { urn_submission_id: '*', urn_feature_type: 'telemetry', urn_feature_id: '*' };

    it("builds a wildcard scope's next page of submissions under the row lock and returns the last id", async () => {
      const findStub = sinon
        .stub(SecurityScopeRepository.prototype, 'findSubmissionIdsForFeatureIdsBuild')
        .resolves([{ submission_id: 3 }, { submission_id: 7 }]);
      const lockStub = sinon.stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate').resolves();
      const updateStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .resolves();

      const result = await service.buildScopeFeatureBitmapBatch('scope-1', wildcardUrn, 2);

      expect(findStub).to.have.been.calledOnceWith(2);
      expect(lockStub).to.have.been.calledOnceWith('scope-1');
      expect(updateStub).to.have.been.calledOnceWith('scope-1', wildcardUrn, [3, 7]);
      expect(lockStub).to.have.been.calledBefore(updateStub);
      expect(result).to.equal(7);
    });

    it('returns null without locking when no submissions remain', async () => {
      sinon.stub(SecurityScopeRepository.prototype, 'findSubmissionIdsForFeatureIdsBuild').resolves([]);
      const lockStub = sinon.stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate').resolves();
      const updateStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .resolves();

      const result = await service.buildScopeFeatureBitmapBatch('scope-1', wildcardUrn, 7);

      expect(result).to.be.null;
      expect(lockStub).not.to.have.been.called;
      expect(updateStub).not.to.have.been.called;
    });

    it('builds a scope naming one submission in one batch, without paging submissions', async () => {
      const namedUrn = { ...wildcardUrn, urn_submission_id: '7' };
      const findStub = sinon
        .stub(SecurityScopeRepository.prototype, 'findSubmissionIdsForFeatureIdsBuild')
        .resolves([]);
      sinon.stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate').resolves();
      const updateStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .resolves();

      const first = await service.buildScopeFeatureBitmapBatch('scope-1', namedUrn, 0);
      const second = await service.buildScopeFeatureBitmapBatch('scope-1', namedUrn, first ?? 0);

      expect(first).to.equal(7);
      expect(second).to.be.null;
      expect(updateStub).to.have.been.calledOnceWith('scope-1', namedUrn, [7]);
      expect(findStub).not.to.have.been.called;
    });

    it('does not write the batch when the lock fails', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findSubmissionIdsForFeatureIdsBuild')
        .resolves([{ submission_id: 3 }]);
      sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate')
        .rejects(new Error('lock failed'));
      const updateStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .resolves();

      try {
        await service.buildScopeFeatureBitmapBatch('scope-1', wildcardUrn, 0);
        expect.fail('Should have thrown');
      } catch (error) {
        expect((error as Error).message).to.equal('lock failed');
      }

      expect(updateStub).not.to.have.been.called;
    });
  });

  describe('refreshScopeFeatureBitmapForSubmission', () => {
    const urn = { urn_submission_id: '*', urn_feature_type: 'telemetry', urn_feature_id: '*' };

    it("locks the scope's row, then refreshes the submission's part of the bitmap", async () => {
      const lockStub = sinon.stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate').resolves();
      const refreshStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .resolves();

      await service.refreshScopeFeatureBitmapForSubmission('scope-1', urn, 42);

      expect(lockStub).to.have.been.calledOnceWith('scope-1');
      expect(refreshStub).to.have.been.calledOnceWith('scope-1', urn, [42]);
      expect(lockStub).to.have.been.calledBefore(refreshStub);
    });

    it('refreshes the triggering submission, not the one a scope URN names', async () => {
      const namedUrn = { ...urn, urn_submission_id: '7' };
      sinon.stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate').resolves();
      const refreshStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .resolves();

      await service.refreshScopeFeatureBitmapForSubmission('scope-1', namedUrn, 42);

      expect(refreshStub).to.have.been.calledOnceWith('scope-1', namedUrn, [42]);
    });

    it('does not refresh the bitmap when the lock fails', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate')
        .rejects(new Error('lock failed'));
      const refreshStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .resolves();

      try {
        await service.refreshScopeFeatureBitmapForSubmission('scope-1', urn, 42);
        expect.fail('Should have thrown');
      } catch (error) {
        expect((error as Error).message).to.equal('lock failed');
      }

      expect(refreshStub).not.to.have.been.called;
    });

    it('propagates a repository failure', async () => {
      sinon.stub(SecurityScopeRepository.prototype, 'lockSecurityScopeForFeatureIdsUpdate').resolves();
      sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsForSubmissions')
        .rejects(new Error('update failed'));

      try {
        await service.refreshScopeFeatureBitmapForSubmission('scope-1', urn, 42);
        expect.fail('Should have thrown');
      } catch (error) {
        expect((error as Error).message).to.equal('update failed');
      }
    });
  });

  describe('materializeStatementScopesForPolicies', () => {
    const scopeIdOne = '11111111-1111-1111-1111-111111111111';
    const scopeIdTwo = '22222222-2222-2222-2222-222222222222';
    const scopeIdThree = '33333333-3333-3333-3333-333333333333';

    beforeEach(() => {
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
        .resolves({ status: 'published', jobId: 'job-1' });
    });

    it('locks the scopes of every policy in one statement, a shared scope once', async () => {
      const statementsStub = sinon.stub(
        SecurityScopeRepository.prototype,
        'findActiveAllowStatementsForApprovedPolicy'
      );
      statementsStub
        .withArgs('policy-a')
        .resolves([{ security_scope_id: scopeIdTwo }, { security_scope_id: scopeIdOne }]);
      statementsStub
        .withArgs('policy-b')
        .resolves([{ security_scope_id: scopeIdOne }, { security_scope_id: scopeIdThree }]);
      const lockUnheldStub = sinon
        .stub(SecurityScopeRepository.prototype, 'lockUnheldSecurityScopesForFeatureIdsUpdate')
        .resolves([]);
      const bitmapPublishStub = sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      const materialized = await service.materializeStatementScopesForPolicies(['policy-a', 'policy-b']);

      expect(lockUnheldStub).to.have.been.calledOnceWithExactly([scopeIdTwo, scopeIdOne, scopeIdThree]);
      expect(bitmapPublishStub).to.have.been.calledThrice;
      expect([...materialized]).to.eql(['policy-a', 'policy-b']);
    });

    it('returns only the policies that have an active ALLOW statement', async () => {
      const statementsStub = sinon.stub(
        SecurityScopeRepository.prototype,
        'findActiveAllowStatementsForApprovedPolicy'
      );
      statementsStub.withArgs('policy-a').resolves([]);
      statementsStub.withArgs('policy-b').resolves([{ security_scope_id: scopeIdOne }]);
      sinon.stub(SecurityScopeRepository.prototype, 'lockUnheldSecurityScopesForFeatureIdsUpdate').resolves([]);
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      const materialized = await service.materializeStatementScopesForPolicies(['policy-a', 'policy-b']);

      expect([...materialized]).to.eql(['policy-b']);
    });

    it('sets the lock timeout before it locks', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }]);
      const timeoutStub = sinon.stub(SecurityScopeRepository.prototype, 'setScopeLockTimeout').resolves();
      const lockUnheldStub = sinon
        .stub(SecurityScopeRepository.prototype, 'lockUnheldSecurityScopesForFeatureIdsUpdate')
        .resolves([]);
      sinon
        .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
        .resolves({ status: 'published', jobId: 'job-2' });

      await service.materializeStatementScopesForPolicies(['policy-a']);

      expect(timeoutStub).to.have.been.calledOnce;
      expect(timeoutStub).to.have.been.calledBefore(lockUnheldStub);
    });

    it('clears and queues nothing when a scope lock is not granted in time', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'findActiveAllowStatementsForApprovedPolicy')
        .resolves([{ security_scope_id: scopeIdOne }]);
      sinon.stub(SecurityScopeRepository.prototype, 'setScopeLockTimeout').resolves();
      sinon
        .stub(SecurityScopeRepository.prototype, 'lockUnheldSecurityScopesForFeatureIdsUpdate')
        .rejects(lockNotAvailableError());
      const clearUnheldStub = sinon.stub(
        SecurityScopeRepository.prototype,
        'updateUnheldSecurityScopeFeatureIdsToNull'
      );
      const bitmapPublishStub = sinon.stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob');

      try {
        await service.materializeStatementScopesForPolicies(['policy-a']);
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
      }

      expect(clearUnheldStub).not.to.have.been.called;
      expect(bitmapPublishStub).not.to.have.been.called;
    });
  });

  describe('revokeSubmissionFromScopeFeatureBitmaps', () => {
    it("locks the matching scopes, clears the submission's ids, then queues recomputation", async () => {
      const lockStub = sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopesForSubmissionFeatureIdsUpdate')
        .resolves([{ security_scope_id: 'scope-1' }, { security_scope_id: 'scope-2' }]);
      const clearStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsWithoutSubmission')
        .resolves();
      const triggerStub = sinon.stub(service, 'triggerAnchorComputationForSubmission').resolves();

      await service.revokeSubmissionFromScopeFeatureBitmaps(42);

      expect(lockStub).to.always.have.been.calledWithExactly(42);
      expect(clearStub).to.have.been.calledOnceWithExactly(42);
      expect(triggerStub).to.have.been.calledOnceWithExactly(42);
      expect(lockStub).to.have.been.calledBefore(clearStub);
      expect(clearStub).to.have.been.calledBefore(triggerStub);
    });

    it('repeats the lock until a pass locks no scope it had not already locked', async () => {
      const lockStub = sinon.stub(SecurityScopeRepository.prototype, 'lockSecurityScopesForSubmissionFeatureIdsUpdate');
      lockStub.onFirstCall().resolves([{ security_scope_id: 'scope-1' }]);
      // A scope committed while the first pass was waiting shows up in the second.
      lockStub.onSecondCall().resolves([{ security_scope_id: 'scope-1' }, { security_scope_id: 'scope-2' }]);
      lockStub.onThirdCall().resolves([{ security_scope_id: 'scope-1' }, { security_scope_id: 'scope-2' }]);
      const clearStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsWithoutSubmission')
        .resolves();
      sinon.stub(service, 'triggerAnchorComputationForSubmission').resolves();

      await service.revokeSubmissionFromScopeFeatureBitmaps(42);

      expect(lockStub).to.have.been.calledThrice;
      expect(clearStub).to.have.been.calledOnce;
      expect(lockStub.thirdCall).to.have.been.calledBefore(clearStub.firstCall);
    });

    it('locks twice when the second pass returns the scopes of the first', async () => {
      const lockStub = sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopesForSubmissionFeatureIdsUpdate')
        .resolves([{ security_scope_id: 'scope-1' }]);
      sinon.stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsWithoutSubmission').resolves();
      sinon.stub(service, 'triggerAnchorComputationForSubmission').resolves();

      await service.revokeSubmissionFromScopeFeatureBitmaps(42);

      expect(lockStub).to.have.been.calledTwice;
    });

    it('locks once, skips the clear and still queues, when no scope matches', async () => {
      const lockStub = sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopesForSubmissionFeatureIdsUpdate')
        .resolves([]);
      const clearStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsWithoutSubmission')
        .resolves();
      const triggerStub = sinon.stub(service, 'triggerAnchorComputationForSubmission').resolves();

      await service.revokeSubmissionFromScopeFeatureBitmaps(42);

      expect(lockStub).to.have.been.calledOnce;
      expect(clearStub).to.not.have.been.called;
      expect(triggerStub).to.have.been.calledOnceWithExactly(42);
    });

    it('does not clear or queue when the lock fails', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopesForSubmissionFeatureIdsUpdate')
        .rejects(new Error('lock failed'));
      const clearStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsWithoutSubmission')
        .resolves();
      const triggerStub = sinon.stub(service, 'triggerAnchorComputationForSubmission').resolves();

      try {
        await service.revokeSubmissionFromScopeFeatureBitmaps(42);
        expect.fail('Should have thrown');
      } catch (error) {
        expect((error as Error).message).to.equal('lock failed');
      }

      expect(clearStub).not.to.have.been.called;
      expect(triggerStub).not.to.have.been.called;
    });

    it('sets the lock timeout first, and clears nothing when a scope lock is not granted in time', async () => {
      const timeoutStub = sinon.stub(SecurityScopeRepository.prototype, 'setScopeLockTimeout').resolves();
      const lockStub = sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopesForSubmissionFeatureIdsUpdate')
        .rejects(lockNotAvailableError());
      const clearStub = sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsWithoutSubmission')
        .resolves();
      const triggerStub = sinon.stub(service, 'triggerAnchorComputationForSubmission').resolves();

      try {
        await service.revokeSubmissionFromScopeFeatureBitmaps(42);
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
      }

      expect(timeoutStub).to.have.been.calledBefore(lockStub);
      expect(clearStub).not.to.have.been.called;
      expect(triggerStub).not.to.have.been.called;
    });

    it('does not queue recomputation when the clear fails', async () => {
      sinon
        .stub(SecurityScopeRepository.prototype, 'lockSecurityScopesForSubmissionFeatureIdsUpdate')
        .resolves([{ security_scope_id: 'scope-1' }]);
      sinon
        .stub(SecurityScopeRepository.prototype, 'updateSecurityScopeFeatureIdsWithoutSubmission')
        .rejects(new Error('update failed'));
      const triggerStub = sinon.stub(service, 'triggerAnchorComputationForSubmission').resolves();

      try {
        await service.revokeSubmissionFromScopeFeatureBitmaps(42);
        expect.fail('Should have thrown');
      } catch (error) {
        expect((error as Error).message).to.equal('update failed');
      }

      expect(triggerStub).not.to.have.been.called;
    });
  });

  describe('getAnchorSubmissionId', () => {
    const wildcard = { urn_submission_id: '*', urn_feature_type: '*', urn_feature_id: '*' };

    it('limits a wildcard scope to the triggering submission', () => {
      expect(SecurityScopeService.getAnchorSubmissionId(wildcard, 42)).to.equal(42);
    });

    it('scans every submission for a wildcard scope recomputed by a policy change', () => {
      expect(SecurityScopeService.getAnchorSubmissionId(wildcard, null)).to.be.null;
    });

    it('limits a concrete scope URN to its own submission', () => {
      const urn = { ...wildcard, urn_submission_id: '7' };

      expect(SecurityScopeService.getAnchorSubmissionId(urn, null)).to.equal(7);
      expect(SecurityScopeService.getAnchorSubmissionId(urn, 7)).to.equal(7);
    });

    it('falls back to the triggering submission when the URN submission id is not an integer', () => {
      const urn = { ...wildcard, urn_submission_id: 'not-a-number' };

      expect(SecurityScopeService.getAnchorSubmissionId(urn, null)).to.be.null;
    });
  });

  describe('ensureSecurityScope URN refusal', () => {
    /**
     * Run `ensureSecurityScope` against a scope insert that fails with the given error, and return what it throws.
     *
     * @param {unknown} insertError - The error the repository throws.
     * @return {Promise<unknown>} The error the service throws.
     */
    const ensureWithFailingInsert = async (insertError: unknown): Promise<unknown> => {
      sinon.stub(SecurityScopeRepository.prototype, 'ensureSecurityScope').rejects(insertError);

      try {
        await new SecurityScopeService(getMockDBConnection()).ensureSecurityScope('urn:42:Survey:*');
      } catch (error) {
        return error;
      }

      return undefined;
    };

    it('answers a URN the trigger refuses as a validation error carrying its reason', async () => {
      // Verifies: the trigger's own message reaches the caller, without its prefix
      const error = await ensureWithFailingInsert(
        new ApiExecuteSQLError('Failed to execute SQL', [
          new Error('Invalid security_scope URN: submission_id 42 does not exist')
        ])
      );

      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal(
        'The URN urn:42:survey:* cannot be saved: submission_id 42 does not exist.'
      );
    });

    it('answers an id too large for the database as a validation error', async () => {
      // Verifies: the trigger's failed integer cast is the caller's input too
      const error = await ensureWithFailingInsert(
        new ApiExecuteSQLError('Failed to execute SQL', [
          new Error('value "99999999999" is out of range for type integer')
        ])
      );

      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal(
        'The URN urn:42:survey:* cannot be saved: its submission or feature id is too large.'
      );
    });

    it('rethrows any other failed query unchanged', async () => {
      // Verifies: only a URN refusal is translated
      const insertError = new ApiExecuteSQLError('Failed to execute SQL', [new Error('connection terminated')]);

      const error = await ensureWithFailingInsert(insertError);

      expect(error).to.equal(insertError);
    });
  });

  describe('ensureSecurityScope id parts', () => {
    for (const urn of [
      'urn:05:survey:*',
      'urn:*:survey:05',
      'urn:abc:survey:*',
      'urn:1_000:survey:*',
      'urn:+5:survey:*',
      'urn:0:survey:*',
      'urn: 5:survey:*',
      'urn:*:survey:1.5'
    ]) {
      it(`refuses ${urn} before anything is stored`, async () => {
        // Verifies: an id part that is not `*` or plain digits is a validation error, and no insert is made
        const ensureStub = sinon.stub(SecurityScopeRepository.prototype, 'ensureSecurityScope');

        let error: unknown;
        try {
          await new SecurityScopeService(getMockDBConnection()).ensureSecurityScope(urn);
        } catch (caught) {
          error = caught;
        }

        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal(
          `The URN ${urn} cannot be saved: its submission and feature parts must each be * or a number with no leading zero.`
        );
        expect(ensureStub).to.not.have.been.called;
      });
    }
  });

  describe('ensureSecurityScope feature type case', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('hashes and stores the URN with its feature type normalized', async () => {
      const hashStub = sinon.stub(SecurityScopeService.dependencies, 'computeScopeHash').returns('hash');
      const ensureStub = sinon.stub(SecurityScopeRepository.prototype, 'ensureSecurityScope').resolves({
        security_scope_id: 'scope-1',
        scope_hash: 'hash',
        urn_submission_id: '*',
        urn_feature_type: 'telemetry',
        urn_feature_id: '*'
      });

      await new SecurityScopeService(getMockDBConnection()).ensureSecurityScope('urn:*:Telemetry:*');

      expect(hashStub).to.have.been.calledOnceWithExactly('urn:*:telemetry:*');
      expect(ensureStub).to.have.been.calledOnceWithExactly('hash', {
        urn_submission_id: '*',
        urn_feature_type: 'telemetry',
        urn_feature_id: '*'
      });
    });
  });
});
