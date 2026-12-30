import { Request } from 'express';

/**
 * Resolve the contributor client a request acts for: the client the request names, or the client of the caller's token
 * when it names none.
 *
 * A client the request names is returned as it is, even when it is empty, so the Contributor rule refuses an invalid
 * selection instead of authorizing the token's client in its place.
 *
 * @param {Request} req - The request carrying the caller's token.
 * @param {(string | undefined)} requestedClientId - The client id the request names, if any.
 * @returns {string} The client id to authorize; empty when neither the request nor the token names one.
 */
export function resolveContributorClientId(req: Request, requestedClientId: string | undefined): string {
  if (requestedClientId !== undefined) {
    return requestedClientId;
  }

  return req.keycloak_token?.clientId ?? req.keycloak_token?.azp ?? '';
}
