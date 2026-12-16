import useBiohubUserWrapper from 'hooks/useBiohubUserWrapper';
import { ErrorResponse } from 'oidc-client-ts';
import React, { useEffect, useMemo } from 'react';
import { AuthContextProps, useAuth } from 'react-oidc-context';
import { reauthenticate } from 'utils/authUtils';

export interface IAuthState {
  auth: AuthContextProps;
  biohubUserWrapper: ReturnType<typeof useBiohubUserWrapper>;
}

export const AuthStateContext = React.createContext<IAuthState | undefined>(undefined);

/**
 * Provides the OIDC auth state and the BioHub user, and ends the session in this tab once its automatic token renewal
 * is refused.
 *
 * @param {React.PropsWithChildren} props
 * @return {*} {JSX.Element}
 */
export const AuthStateContextProvider: React.FC<React.PropsWithChildren> = (props) => {
  const auth = useAuth();
  const biohubUserWrapper = useBiohubUserWrapper();

  const { events, signinRedirect } = auth;

  useEffect(() => {
    // The automatic renewal runs shortly before the access token expires, whether or not the page is making requests.
    // An ErrorResponse is Keycloak refusing the refresh token, so the session is over. Any other error (the network, a
    // timeout the renewal retries itself) says nothing about the session, and the next rejected request tries again.
    return events.addSilentRenewError((error) => {
      if (error instanceof ErrorResponse) {
        void reauthenticate({ signinRedirect });
      }
    });
  }, [events, signinRedirect]);

  const contextValue = useMemo(() => {
    return {
      auth,
      biohubUserWrapper
    };
  }, [auth, biohubUserWrapper]);

  return <AuthStateContext.Provider value={contextValue}>{props.children}</AuthStateContext.Provider>;
};
