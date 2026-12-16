import { SYSTEM_IDENTITY_SOURCE } from 'constants/auth';
import { User } from 'oidc-client-ts';
import { AuthContextProps } from 'react-oidc-context';

/**
 * Coerces a string into a user identity source, e.g. BCEID, IDIR, etc.
 *
 * @example coerceIdentitySource('idir'); // => SYSTEM_IDENTITY_SOURCE.IDIR
 *
 * @param userIdentitySource The user identity source string
 * @returns {*} {SYSTEM_IDENTITY_SOURCE | null}
 */
export const coerceIdentitySource = (userIdentitySource: string | undefined): SYSTEM_IDENTITY_SOURCE | null => {
  switch (userIdentitySource) {
    case SYSTEM_IDENTITY_SOURCE.BCEID_BASIC:
      return SYSTEM_IDENTITY_SOURCE.BCEID_BASIC;

    case SYSTEM_IDENTITY_SOURCE.BCEID_BUSINESS:
      return SYSTEM_IDENTITY_SOURCE.BCEID_BUSINESS;

    case SYSTEM_IDENTITY_SOURCE.IDIR:
      return SYSTEM_IDENTITY_SOURCE.IDIR;

    default:
      return null;
  }
};

/**
 * Compares an array of incoming values against an array of valid values.
 *
 * @param {(string | string[])} [validValues] valid values to match against
 * @param {(string | string[])} [incomingValues] incoming values to check against the valid values
 * @return {*} {boolean} true if the incomingValues has at least 1 of the validValues or no valid values are
 * specified, false otherwise
 */
export const hasAtLeastOneValidValue = function (
  validValues?: string | string[],
  incomingValues?: string | string[]
): boolean {
  if (!validValues?.length) {
    // No valid roles defined
    return true;
  }

  if (!incomingValues?.length) {
    // At least one valid role defined, but user has no roles
    return false;
  }

  if (!Array.isArray(validValues)) {
    validValues = [validValues];
  }

  if (!Array.isArray(incomingValues)) {
    incomingValues = [incomingValues];
  }

  for (const validRole of validValues) {
    if (incomingValues.includes(validRole)) {
      return true;
    }
  }

  return false;
};

/**
 * Returns whether the OIDC provider is still establishing the session: loading the stored user, or completing the
 * sign-in callback. The app renders nothing that depends on authentication until this is false.
 *
 * react-oidc-context also sets `isLoading` for the duration of every navigator call (`signinSilent`,
 * `signinRedirect`, ...) and names the call in `activeNavigator`. Those run against a session that is already
 * established, so they are not initialization: treating them as such unmounts every page for the length of a token
 * refresh.
 *
 * @param {Pick<AuthContextProps, 'isLoading' | 'activeNavigator'>} auth The OIDC auth state.
 * @return {*} {boolean} true while the session is being established, false otherwise.
 */
export const isAuthInitializing = (auth: Pick<AuthContextProps, 'isLoading' | 'activeNavigator'>): boolean => {
  return auth.isLoading && !auth.activeNavigator;
};

// The refresh in flight, shared by every caller until it settles.
let sessionRefresh: Promise<User | null> | null = null;

/**
 * Refreshes the access token, sharing one refresh between every caller that asks while it is in flight.
 *
 * Each refresh spends the stored refresh token. Concurrent refreshes would each present the same refresh token, and
 * where Keycloak rotates refresh tokens all but the first are rejected, which ends a session that was still valid.
 *
 * @param {Pick<AuthContextProps, 'signinSilent'>} auth The OIDC auth state.
 * @return {*} {Promise<User | null>} The refreshed user, or null if the session could not be refreshed.
 */
export const refreshSession = (auth: Pick<AuthContextProps, 'signinSilent'>): Promise<User | null> => {
  sessionRefresh ??= auth.signinSilent().finally(() => {
    sessionRefresh = null;
  });

  return sessionRefresh;
};

// The sign-in redirect in flight. It stays pending while the page navigates away.
let reauthentication: Promise<void> | null = null;

/**
 * Sends the user to the Keycloak login page, to return to the current page once they have signed in again. Used once
 * the session can no longer be refreshed. Only the first call while a redirect is in flight starts one.
 *
 * The return location travels in the OIDC `state` rather than a dynamic `redirect_uri`, which the SSO service rejects;
 * `onSigninCallback` reads it back through `getPostLoginReturnTo`. The stored user is replaced when the sign-in
 * completes, so it is not removed first: removing it would re-render the app as anonymous while the redirect starts.
 *
 * @param {Pick<AuthContextProps, 'signinRedirect'>} auth The OIDC auth state.
 * @return {*} {Promise<void>} Settles only if the redirect fails or the page is restored from the back/forward cache.
 */
export const reauthenticate = (auth: Pick<AuthContextProps, 'signinRedirect'>): Promise<void> => {
  const returnTo = `${globalThis.location.pathname}${globalThis.location.search}`;

  reauthentication ??= auth.signinRedirect({ state: { returnTo } }).finally(() => {
    reauthentication = null;
  });

  return reauthentication;
};
