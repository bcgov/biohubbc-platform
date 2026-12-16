import { AuthStateContext, IAuthState } from 'contexts/authStateContext';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { getMockAuthState, SystemUserAuthState, UnauthenticatedUserAuthState } from 'test-helpers/auth-helpers';
import { render } from 'test-helpers/test-utils';
import { AuthenticatedRouteGuard } from './RouteGuards';

/**
 * Renders a child behind AuthenticatedRouteGuard with the given auth state.
 *
 * @param {IAuthState} authState The auth state to provide.
 * @return {*} The render result.
 */
const renderGuard = (authState: IAuthState) =>
  render(
    <MemoryRouter initialEntries={['/portal']}>
      <AuthStateContext.Provider value={authState}>
        <Routes>
          <Route
            path="/portal"
            element={
              <AuthenticatedRouteGuard>
                <div data-testid="child-component" />
              </AuthenticatedRouteGuard>
            }
          />
          <Route path="/forbidden" element={<div data-testid="forbidden-page" />} />
        </Routes>
      </AuthStateContext.Provider>
    </MemoryRouter>
  );

describe('AuthenticatedRouteGuard', () => {
  it('renders the child for a registered, signed-in user', () => {
    const { getByTestId } = renderGuard(getMockAuthState({ base: SystemUserAuthState }));

    expect(getByTestId('child-component')).toBeInTheDocument();
  });

  it('shows a spinner while the session is being established', () => {
    const { getByTestId, queryByTestId } = renderGuard(
      getMockAuthState({ base: SystemUserAuthState, overrides: { auth: { isLoading: true } } })
    );

    expect(getByTestId('authenticated-route-guard-spinner')).toBeInTheDocument();
    expect(queryByTestId('child-component')).not.toBeInTheDocument();
  });

  it('keeps the child rendered while the token is refreshed', () => {
    const { getByTestId } = renderGuard(
      getMockAuthState({
        base: SystemUserAuthState,
        overrides: { auth: { isLoading: true, activeNavigator: 'signinSilent' } }
      })
    );

    expect(getByTestId('child-component')).toBeInTheDocument();
  });

  it('sends an unauthenticated user to the login page', () => {
    const signinRedirect = vi.fn();

    const { getByTestId } = renderGuard(
      getMockAuthState({ base: UnauthenticatedUserAuthState, overrides: { auth: { signinRedirect } } })
    );

    expect(getByTestId('authenticated-route-guard-spinner')).toBeInTheDocument();
    expect(signinRedirect).toHaveBeenCalledTimes(1);
  });

  it('sends a signed-in user with no BioHub account to the forbidden page', () => {
    const { getByTestId } = renderGuard(
      getMockAuthState({ base: SystemUserAuthState, overrides: { biohubUserWrapper: { systemUserId: undefined } } })
    );

    expect(getByTestId('forbidden-page')).toBeInTheDocument();
  });
});
