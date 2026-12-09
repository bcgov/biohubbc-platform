import { renderHook } from '@testing-library/react';
import { AxiosError } from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { AuthContextProps } from 'react-oidc-context';
import useAxios, { APIError } from './useAxios';

let auth: AuthContextProps;

vi.mock('react-oidc-context', () => ({
  useAuth: () => auth
}));

/**
 * Builds the auth state for a signed-in user holding the given access token.
 *
 * @param {string} accessToken The user's access token.
 * @return {*} {AuthContextProps} The mocked auth state.
 */
const signedIn = (accessToken: string): AuthContextProps =>
  ({
    user: { access_token: accessToken },
    signinSilent: vi.fn(),
    signinRedirect: vi.fn().mockResolvedValue(undefined)
  }) as unknown as AuthContextProps;

/**
 * Renders useAxios and attaches a mock adapter to the instance it returns.
 *
 * @return {*} The hook result, its rerender function and the mock adapter.
 */
const renderAxios = () => {
  const hook = renderHook(() => useAxios('http://localhost:6100'));
  const mock = new MockAdapter(hook.result.current);
  return { ...hook, mock };
};

/**
 * Returns the Authorization header each request handled by the mock adapter was sent with.
 *
 * @param {MockAdapter} mock The mock adapter.
 * @return {*} {unknown[]} The Authorization header of every GET, in the order they were sent.
 */
const sentTokens = (mock: MockAdapter): unknown[] => mock.history.get.map((request) => request.headers?.Authorization);

describe('APIError', () => {
  it('assigns all values correctly', () => {
    const error = {
      name: 'error name',
      message: 'error message',
      response: { status: 500, data: { errors: ['some errors'] } },
      config: {
        baseURL: 'localhost',
        url: '/test'
      }
    } as Partial<AxiosError>;

    const apiError = new APIError(error as unknown as AxiosError);

    expect(apiError).not.toBe(null);

    expect(apiError.name).toEqual('error name');
    expect(apiError.message).toEqual('error message');
    expect(apiError.status).toEqual(500);
    expect(apiError.errors).toEqual(['some errors']);
    expect(apiError.requestURL).toEqual('localhost/test');
  });
});

describe('useAxios', () => {
  beforeEach(() => {
    auth = signedIn('token-a');
  });

  it('sends the current access token and keeps the instance across token refreshes', async () => {
    const { result, rerender, mock } = renderAxios();
    const instance = result.current;
    mock.onGet('/thing').reply(200, 'ok');

    auth = signedIn('token-b');
    rerender();
    await result.current.get('/thing');

    expect(result.current).toBe(instance);
    expect(sentTokens(mock)).toEqual(['Bearer token-b']);
  });

  it('sends no Authorization header when no user is signed in', async () => {
    auth = { user: undefined } as unknown as AuthContextProps;
    const { result, mock } = renderAxios();
    mock.onGet('/thing').reply(200, 'ok');

    await result.current.get('/thing');

    expect(sentTokens(mock)).toEqual([undefined]);
  });

  it('refreshes the token on a 401 and re-sends the request with the new token', async () => {
    const { result, mock } = renderAxios();
    vi.mocked(auth.signinSilent).mockResolvedValue({ access_token: 'token-new' } as never);
    mock.onGet('/thing').replyOnce(401).onGet('/thing').replyOnce(200, 'ok');

    const response = await result.current.get('/thing');

    expect(response.data).toBe('ok');
    expect(sentTokens(mock)).toEqual(['Bearer token-a', 'Bearer token-new']);
    expect(auth.signinRedirect).not.toHaveBeenCalled();
  });

  it('shares one refresh between concurrent requests rejected with a 401', async () => {
    const { result, mock } = renderAxios();
    vi.mocked(auth.signinSilent).mockResolvedValue({ access_token: 'token-new' } as never);
    mock.onGet('/one').replyOnce(401).onGet('/one').replyOnce(200, 'one');
    mock.onGet('/two').replyOnce(401).onGet('/two').replyOnce(200, 'two');

    const responses = await Promise.all([result.current.get('/one'), result.current.get('/two')]);

    expect(responses.map((response) => response.data)).toEqual(['one', 'two']);
    expect(auth.signinSilent).toHaveBeenCalledTimes(1);
  });

  it('sends the user to the login page when the token cannot be refreshed', async () => {
    globalThis.history.replaceState({}, '', '/portal/tickets?page=2');
    const { result, mock } = renderAxios();
    vi.mocked(auth.signinSilent).mockResolvedValue(null);
    mock.onGet('/thing').reply(401, { message: 'Access Denied' });

    await expect(result.current.get('/thing')).rejects.toMatchObject({ name: 'Error', status: 401 });

    expect(auth.signinRedirect).toHaveBeenCalledTimes(1);
    expect(auth.signinRedirect).toHaveBeenCalledWith({ state: { returnTo: '/portal/tickets?page=2' } });
    expect(mock.history.get).toHaveLength(1);
  });

  it('returns a 401 on the re-sent request without refreshing again or leaving the page', async () => {
    const { result, mock } = renderAxios();
    vi.mocked(auth.signinSilent).mockResolvedValue({ access_token: 'token-new' } as never);
    mock.onGet('/thing').reply(401, { message: 'User account is inactive' });

    const request = result.current.get('/thing');

    await expect(request).rejects.toBeInstanceOf(APIError);
    await expect(request).rejects.toMatchObject({ message: 'User account is inactive', status: 401 });
    expect(auth.signinSilent).toHaveBeenCalledTimes(1);
    expect(auth.signinRedirect).not.toHaveBeenCalled();
    expect(mock.history.get).toHaveLength(2);
  });

  it('returns a 401 on an anonymous request without refreshing', async () => {
    auth = { ...signedIn('unused'), user: undefined } as unknown as AuthContextProps;
    const { result, mock } = renderAxios();
    mock.onGet('/thing').reply(401);

    await expect(result.current.get('/thing')).rejects.toBeInstanceOf(APIError);

    expect(auth.signinSilent).not.toHaveBeenCalled();
    expect(auth.signinRedirect).not.toHaveBeenCalled();
  });

  it('returns other errors without refreshing', async () => {
    const { result, mock } = renderAxios();
    mock.onGet('/thing').reply(403, { message: 'Forbidden' });

    await expect(result.current.get('/thing')).rejects.toMatchObject({ message: 'Forbidden', status: 403 });

    expect(auth.signinSilent).not.toHaveBeenCalled();
  });
});
