import { ErrorResponse, ErrorTimeout } from 'oidc-client-ts';
import { AuthContextProps } from 'react-oidc-context';
import { getMockAuthState, SystemUserAuthState, UnauthenticatedUserAuthState } from 'test-helpers/auth-helpers';
import { cleanup, render, waitFor } from 'test-helpers/test-utils';
import { AuthStateContext, AuthStateContextProvider } from './authStateContext';

let auth: AuthContextProps;
let raiseSilentRenewError: (error: Error) => void;
const removeSilentRenewError = vi.fn();

vi.mock('react-oidc-context', () => ({
  useAuth: () => auth
}));
vi.mock('hooks/useBiohubUserWrapper', () => ({ default: () => ({ isLoading: false, systemUserId: 1 }) }));

describe('AuthStateContext', () => {
  afterAll(() => {
    cleanup();
  });

  it('renders with default value', async () => {
    const captureAuthStateValue = vi.fn();

    const authState = getMockAuthState({ base: UnauthenticatedUserAuthState });

    render(
      <AuthStateContext.Provider value={authState}>
        <AuthStateContext.Consumer>
          {(value) => {
            captureAuthStateValue(value);
            return <></>;
          }}
        </AuthStateContext.Consumer>
      </AuthStateContext.Provider>
    );

    await waitFor(() => {
      expect(captureAuthStateValue).toHaveBeenCalledWith(authState);
    });
  });

  it('renders with provided value', () => {
    const captureAuthStateValue = vi.fn();

    const authState = getMockAuthState({ base: SystemUserAuthState });

    render(
      <AuthStateContext.Provider value={authState}>
        <AuthStateContext.Consumer>
          {(value) => {
            captureAuthStateValue(value);
            return <></>;
          }}
        </AuthStateContext.Consumer>
      </AuthStateContext.Provider>
    );

    expect(captureAuthStateValue).toHaveBeenCalledWith(authState);
  });
});

describe('AuthStateContextProvider', () => {
  beforeEach(() => {
    removeSilentRenewError.mockClear();
    auth = {
      events: {
        addSilentRenewError: (callback: (error: Error) => void) => {
          raiseSilentRenewError = callback;
          return removeSilentRenewError;
        }
      },
      signinRedirect: vi.fn().mockResolvedValue(undefined)
    } as unknown as AuthContextProps;
  });

  it('sends the user to the login page when Keycloak refuses the token renewal', () => {
    render(<AuthStateContextProvider />);

    raiseSilentRenewError(new ErrorResponse({ error: 'invalid_grant' }));

    expect(auth.signinRedirect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a network failure', new TypeError('Failed to fetch')],
    ['a timeout', new ErrorTimeout('IFrame timed out without a response')]
  ])('keeps the session when the renewal fails with %s', (_, error) => {
    render(<AuthStateContextProvider />);

    raiseSilentRenewError(error);

    expect(auth.signinRedirect).not.toHaveBeenCalled();
  });

  it('stops listening for renewal errors on unmount', () => {
    const { unmount } = render(<AuthStateContextProvider />);

    unmount();

    expect(removeSilentRenewError).toHaveBeenCalledTimes(1);
  });
});
