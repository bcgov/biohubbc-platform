import { User } from 'oidc-client-ts';
import { isAuthInitializing, reauthenticate, refreshSession } from './authUtils';

describe('isAuthInitializing', () => {
  it('is true while the session is loading with no navigator running', () => {
    expect(isAuthInitializing({ isLoading: true, activeNavigator: undefined })).toBe(true);
  });

  it('is false while a navigator runs against an established session', () => {
    expect(isAuthInitializing({ isLoading: true, activeNavigator: 'signinSilent' })).toBe(false);
  });

  it('is false once the session has loaded', () => {
    expect(isAuthInitializing({ isLoading: false, activeNavigator: undefined })).toBe(false);
  });
});

describe('refreshSession', () => {
  it('shares one refresh between callers while it is in flight', async () => {
    const user = { access_token: 'refreshed' } as User;
    let finish!: (value: User) => void;
    const signinSilent = vi.fn(() => new Promise<User>((resolve) => (finish = resolve)));

    const first = refreshSession({ signinSilent });
    const second = refreshSession({ signinSilent });
    finish(user);

    expect(await first).toBe(user);
    expect(await second).toBe(user);
    expect(signinSilent).toHaveBeenCalledTimes(1);
  });

  it('starts a new refresh once the previous one has settled', async () => {
    const signinSilent = vi.fn().mockResolvedValue(null);

    await refreshSession({ signinSilent });
    await refreshSession({ signinSilent });

    expect(signinSilent).toHaveBeenCalledTimes(2);
  });
});

describe('reauthenticate', () => {
  it('starts one sign-in redirect, carrying the current page as the return location', async () => {
    globalThis.history.replaceState({}, '', '/search?expr=abc');
    let finish!: () => void;
    const signinRedirect = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));

    const first = reauthenticate({ signinRedirect });
    const second = reauthenticate({ signinRedirect });
    finish();
    await Promise.all([first, second]);

    expect(signinRedirect).toHaveBeenCalledTimes(1);
    expect(signinRedirect).toHaveBeenCalledWith({ state: { returnTo: '/search?expr=abc' } });
  });

  it('allows another redirect once the previous one has settled', async () => {
    const signinRedirect = vi.fn().mockResolvedValue(undefined);

    await reauthenticate({ signinRedirect });
    await reauthenticate({ signinRedirect });

    expect(signinRedirect).toHaveBeenCalledTimes(2);
  });
});
