import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../../__mocks__/db';
import { ApiConflictError } from '../../errors/api-error';
import { PolicyRepository } from '../../repositories/authorization/policy-repository';
import { PolicyOwnershipService } from './policy-ownership-service';

chai.use(sinonChai);

describe('PolicyOwnershipService', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('assertPolicyNotOwnedByDataRequest', () => {
    it('resolves when no active data request owns the policy', async () => {
      // Verifies: a policy with no request is left to the caller's write
      const findStub = sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves(null);
      const service = new PolicyOwnershipService(getMockDBConnection());

      await service.assertPolicyNotOwnedByDataRequest('policy-1', 'refused');

      expect(findStub).to.have.been.calledOnceWithExactly('policy-1');
    });

    it("throws ApiConflictError with the caller's message, naming the policy and the request, when a request owns it", async () => {
      // Verifies: the refusal carries the message each caller words for its own write
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequest').resolves({ data_request_id: 'request-1' });
      const service = new PolicyOwnershipService(getMockDBConnection());

      try {
        await service.assertPolicyNotOwnedByDataRequest('policy-1', 'Change its status from the data request.');
        expect.fail('Expected error');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal('Change its status from the data request.');
        expect((error as ApiConflictError).errors).to.deep.include({
          policyId: 'policy-1',
          dataRequestId: 'request-1'
        });
      }
    });
  });

  describe('assertPoliciesNotOwnedByDataRequest', () => {
    it('resolves after one read when no active data request owns any of the policies', async () => {
      // Verifies: the list is checked in one read, and a list with no request is left to the caller
      const findStub = sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequests').resolves([]);
      const service = new PolicyOwnershipService(getMockDBConnection());

      await service.assertPoliciesNotOwnedByDataRequest(['policy-1', 'policy-2'], 'refused');

      expect(findStub).to.have.been.calledOnceWithExactly(['policy-1', 'policy-2']);
    });

    it("throws ApiConflictError with the caller's message when a request owns any of the policies", async () => {
      // Verifies: one owned policy refuses the whole list
      sinon.stub(PolicyRepository.prototype, 'findPolicyDataRequests').resolves([{ data_request_id: 'request-1' }]);
      const service = new PolicyOwnershipService(getMockDBConnection());

      try {
        await service.assertPoliciesNotOwnedByDataRequest(['policy-1', 'policy-2'], 'Not through a team policy.');
        expect.fail('Expected error');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal('Not through a team policy.');
        expect((error as ApiConflictError).errors).to.deep.include({
          policyIds: ['policy-1', 'policy-2'],
          dataRequestId: 'request-1'
        });
      }
    });
  });
});
