import { IDBConnection } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { PolicyRepository } from '../../repositories/authorization/policy-repository';
import { DBService } from '../db-service';

/**
 * Guards a policy that a data request owns.
 *
 * A request's policy is changed only through the request: its status is the request's status, it
 * lives as long as the request, it takes no team, and it holds only statements a release can
 * apply. The policy, statement and team policy services each refuse their own write on such a
 * policy through this check.
 */
export class PolicyOwnershipService extends DBService {
  policyRepository: PolicyRepository;

  constructor(connection: IDBConnection) {
    super(connection);
    this.policyRepository = new PolicyRepository(connection);
  }

  /**
   * Assert that a policy does not belong to an active data request.
   *
   * @param {string} policyId - Policy UUID.
   * @param {string} message - The refusal shown to the caller, naming what to do instead.
   * @return {Promise<void>}
   * @throws {ApiConflictError} If the policy belongs to an active data request.
   * @memberof PolicyOwnershipService
   */
  async assertPolicyNotOwnedByDataRequest(policyId: string, message: string): Promise<void> {
    const dataRequest = await this.policyRepository.findPolicyDataRequest(policyId);

    if (!dataRequest) {
      return;
    }

    throw new ApiConflictError(message, [
      'PolicyOwnershipService->assertPolicyNotOwnedByDataRequest',
      { policyId, dataRequestId: dataRequest.data_request_id }
    ]);
  }
}
