import axios, { AxiosError, AxiosHeaders, AxiosInstance, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { useAuth } from 'react-oidc-context';
import { reauthenticate, refreshSession } from 'utils/authUtils';
import { ensureProtocol } from 'utils/Utils';

export class APIError extends Error {
  status: number;
  errors?: (string | object)[];
  requestURL?: string;

  constructor(error: AxiosError<any, any>) {
    super(error.response?.data?.message || error.message);

    this.name = error.response?.data?.name || error.name;
    this.status = error.response?.data?.status || error.response?.status || 500;
    this.errors = error.response?.data?.errors || [];

    this.requestURL = `${error?.config?.baseURL}${error?.config?.url}`;
  }
}

/**
 * Request config that records whether the request has already been re-sent with a refreshed token.
 */
interface AuthRetryRequestConfig extends InternalAxiosRequestConfig {
  authRetried?: boolean;
}

/**
 * Returns an instance of axios with baseURL set, which sends the current user's access token with every request.
 *
 * The instance is stable for a given baseURL: the token is read when each request is sent, so a token refresh does not
 * replace the instance or anything memoized on it.
 *
 * A request rejected with a 401 is re-sent once after refreshing the token. If the token cannot be refreshed the session
 * has ended, and the user is sent to the login page. A 401 on the re-sent request is not a stale token (the token is
 * new), so it is returned to the caller as is.
 *
 * @param {string} [baseUrl] The base URL for every request. Must include a protocol (http:// or https://).
 * @return {*} {AxiosInstance} an instance of axios
 */
const useAxios = (baseUrl?: string): AxiosInstance => {
  const auth = useAuth();

  // Read by the interceptors, which outlive the render that created them. Updated in a layout effect so it is current
  // before any passive effect (a query starting, say) sends a request from the same commit.
  const authRef = useRef(auth);

  useLayoutEffect(() => {
    authRef.current = auth;
  });

  return useMemo(() => {
    const instance = axios.create({
      // Note: axios requires that the baseURL include a protocol (http:// or https://)
      baseURL: baseUrl && ensureProtocol(baseUrl)
    });

    instance.interceptors.request.use((config: AuthRetryRequestConfig) => {
      const accessToken = authRef.current.user?.access_token;

      // A re-sent request already carries the refreshed token, which may be newer than the user in authRef.
      if (!config.authRetried && accessToken) {
        config.headers.Authorization = `Bearer ${accessToken}`;
      }

      return config;
    });

    instance.interceptors.response.use(
      (response: AxiosResponse) => response,
      async (error: AxiosError) => {
        const config = error.config as AuthRetryRequestConfig | undefined;

        if (error.response?.status !== 401 || !config?.headers.Authorization || config.authRetried) {
          // Not a rejected token: the error is unrelated to authentication, the request was sent anonymously, or it
          // was already re-sent with a refreshed token.
          throw new APIError(error);
        }

        const user = await refreshSession(authRef.current);

        if (!user) {
          // The session can no longer be refreshed
          void reauthenticate(authRef.current);

          throw new APIError(error);
        }

        const retry: AuthRetryRequestConfig = {
          ...config,
          authRetried: true,
          headers: new AxiosHeaders(config.headers).set('Authorization', `Bearer ${user.access_token}`)
        };

        return instance.request(retry);
      }
    );

    return instance;
  }, [baseUrl]);
};

export default useAxios;
