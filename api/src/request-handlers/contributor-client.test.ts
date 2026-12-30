import { expect } from 'chai';
import { ExtendedMockReq, getRequestHandlerMocks } from '../__mocks__/db';
import { resolveContributorClientId } from './contributor-client';

/**
 * Build a request that carries a token.
 *
 * @param {object} [token] - The caller's token.
 * @return {ExtendedMockReq} The request.
 */
function buildRequest(token?: object): ExtendedMockReq {
  const { mockReq } = getRequestHandlerMocks();
  mockReq.keycloak_token = token;

  return mockReq;
}

describe('resolveContributorClientId', () => {
  it('returns the client the request names', () => {
    expect(resolveContributorClientId(buildRequest({ clientId: 'token-client' }), 'selected-client')).to.equal(
      'selected-client'
    );
  });

  it("returns the token's clientId when the request names none", () => {
    const request = buildRequest({ clientId: 'token-client', azp: 'other-client' });

    expect(resolveContributorClientId(request, undefined)).to.equal('token-client');
  });

  it("returns the token's azp when the token has no clientId", () => {
    expect(resolveContributorClientId(buildRequest({ azp: 'token-client' }), undefined)).to.equal('token-client');
  });

  it('returns an empty client when neither the request nor the token names one', () => {
    expect(resolveContributorClientId(buildRequest({}), undefined)).to.equal('');
    expect(resolveContributorClientId(buildRequest(), undefined)).to.equal('');
  });

  it('returns an empty requested client as it is', () => {
    expect(resolveContributorClientId(buildRequest({ clientId: 'token-client' }), '')).to.equal('');
  });
});
