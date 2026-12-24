import { AuthStateContext } from 'contexts/authStateContext';
import { MemoryRouter } from 'react-router-dom';
import { getMockAuthState, UnauthenticatedUserAuthState } from 'test-helpers/auth-helpers';
import { render, screen } from 'test-helpers/test-utils';
import { AppRouter } from './AppRouter';

// Under Vitest the two packages load as separate copies, each with its own router context; the app bundle has one.
vi.mock('react-router', () => vi.importActual('react-router-dom'));

vi.mock('features/series/SeriesPage', () => ({
  SeriesPage: () => <div data-testid="series-page">Series</div>
}));

vi.mock('features/404/NotFoundPage', () => ({
  default: () => <div data-testid="not-found-page">Not Found</div>
}));

vi.mock('layouts/BaseLayout', () => ({
  default: ({ children }: { children: unknown }) => <>{children}</>
}));

vi.mock('utils/RouteWithMeta', () => ({
  PageTitle: () => null
}));

describe('AppRouter routes', () => {
  const signinRedirect = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Renders the app's routes for a signed-out visitor.
   *
   * @param {string} path The path to open.
   * @returns The RTL render result.
   */
  const renderSignedOut = (path: string) =>
    render(
      <AuthStateContext.Provider
        value={getMockAuthState({ base: UnauthenticatedUserAuthState, overrides: { auth: { signinRedirect } } })}>
        <MemoryRouter initialEntries={[path]}>
          <AppRouter />
        </MemoryRouter>
      </AuthStateContext.Provider>
    );

  it('opens the public page of a series to a signed-out visitor', async () => {
    renderSignedOut('/series/7');

    expect(await screen.findByTestId('series-page')).toBeVisible();
    expect(signinRedirect).toHaveBeenCalledTimes(0);
  });

  it('sends a signed-out visitor to sign in from a Portal page', async () => {
    renderSignedOut('/portal/series/7');

    expect(await screen.findByTestId('authenticated-route-guard-spinner')).toBeVisible();
    expect(signinRedirect).toHaveBeenCalledTimes(1);
  });

  it('leads an unknown path to the not-found page', async () => {
    renderSignedOut('/series/7/unknown');

    expect(await screen.findByTestId('not-found-page')).toBeVisible();
  });
});
