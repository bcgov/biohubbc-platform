import { expect } from 'chai';
import { Operation } from 'express-openapi';
import sinon from 'sinon';
import { HTTP403 } from '../errors/http-error';
import { SystemUserExtended } from '../models/system-user';
import { ContributorRepository } from '../repositories/contributor-repository';
import { authorizationDependencies } from '../request-handlers/security/authorization';
import { getMockDBConnection, getRequestHandlerMocks } from './db';
import { getOperationHandler } from './operation';

/**
 * Prepare a request to the Contributor rule from system user 5, who may be an active member of contributor 77.
 *
 * @param {object} body - The request body.
 * @param {object} token - The caller's token.
 * @param {boolean} isMember - Whether the caller is an active member of the contributor.
 * @return The request handler mocks and the stub of the membership lookup.
 */
export function prepareContributorAuthorization(body: object, token: object, isMember: boolean) {
  const mocks = getRequestHandlerMocks();
  mocks.mockReq.body = body;
  mocks.mockReq.keycloak_token = token;
  mocks.mockReq.system_user = { system_user_id: 5, role_names: [] } as unknown as SystemUserExtended;

  sinon.stub(authorizationDependencies, 'getAPIUserDBConnection').returns(getMockDBConnection());
  const membership = sinon
    .stub(ContributorRepository.prototype, 'findContributorMembershipByClientId')
    .resolves({ contributor_id: 77, is_member: isMember });

  return { ...mocks, membership };
}

/**
 * Assert that the authorization step of an operation refuses a request with a 403, so its handler never runs.
 *
 * @param {Operation} operation - The exported operation (e.g. `POST`).
 * @param {ReturnType<typeof prepareContributorAuthorization>} request - The prepared request.
 * @return {Promise<void>}
 */
export async function expectForbidden(
  operation: Operation,
  request: ReturnType<typeof prepareContributorAuthorization>
): Promise<void> {
  try {
    await getOperationHandler(operation, 0)(request.mockReq, request.mockRes, request.mockNext);
    expect.fail('Expected forbidden');
  } catch (error) {
    expect(error).to.be.instanceOf(HTTP403);
    expect((error as HTTP403).message).to.equal('Access Denied');
  }

  expect(request.mockNext.callCount).to.equal(0);
}
