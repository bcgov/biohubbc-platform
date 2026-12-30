import { ISeriesOption } from 'interfaces/useSeriesApi.interface';
import { renderHook, waitFor } from 'test-helpers/test-utils';
import { useSeriesOptions } from './useSeriesOptions';

const mocks = vi.hoisted(() => ({ searchSeries: vi.fn() }));
vi.mock('hooks/useApi', () => ({ useApi: () => ({ series: { searchSeries: mocks.searchSeries } }) }));

const moose: ISeriesOption = { series_id: 1, name: 'Moose', path: [{ series_id: 1, name: 'Moose' }] };
const wolf: ISeriesOption = { series_id: 2, name: 'Wolf', path: [{ series_id: 2, name: 'Wolf' }] };

describe('useSeriesOptions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.searchSeries.mockResolvedValue({ series: [moose] });
  });

  /**
   * Renders the hook with no contributor and no keyword, and waits for its first search.
   *
   * @returns The rendered hook.
   */
  const renderLoadedHook = async () => {
    const hook = renderHook(({ clientId, keyword }) => useSeriesOptions(clientId, keyword), {
      initialProps: { clientId: '', keyword: '' }
    });
    await waitFor(() => expect(hook.result.current).toEqual({ options: [moose], loading: false, error: '' }));
    return hook;
  };

  it("searches the caller's own client when no contributor is entered", async () => {
    await renderLoadedHook();

    // Strict, because the endpoint refuses an empty client id: the key has to be left out.
    expect(mocks.searchSeries.mock.calls).toStrictEqual([[{ keyword: '' }, { signal: expect.any(AbortSignal) }]]);
  });

  it('searches the trimmed contributor and keyword once typing settles, with one request for the last text', async () => {
    const { rerender } = await renderLoadedHook();

    rerender({ clientId: ' sims', keyword: ' m' });
    rerender({ clientId: ' sims-svc-4464 ', keyword: ' moose ' });

    await waitFor(() => expect(mocks.searchSeries).toHaveBeenCalledTimes(2));
    expect(mocks.searchSeries).toHaveBeenLastCalledWith(
      { clientId: 'sims-svc-4464', keyword: 'moose' },
      { signal: expect.any(AbortSignal) }
    );
  });

  it('sends at most the 200 characters the endpoint accepts', async () => {
    const { rerender } = await renderLoadedHook();

    rerender({ clientId: '', keyword: 'm'.repeat(201) });

    await waitFor(() => expect(mocks.searchSeries).toHaveBeenCalledTimes(2));
    expect(mocks.searchSeries.mock.calls[1][0]).toEqual({ keyword: 'm'.repeat(200) });
  });

  it('is loading while a changed keyword waits to be searched', async () => {
    const { result, rerender } = await renderLoadedHook();

    rerender({ clientId: '', keyword: 'moose' });

    expect(result.current).toEqual({ options: [moose], loading: true, error: '' });
    await waitFor(() => expect(result.current).toEqual({ options: [moose], loading: false, error: '' }));
  });

  it('offers no series from the time the contributor changes until the new contributor has been searched', async () => {
    const { result, rerender } = await renderLoadedHook();
    mocks.searchSeries.mockResolvedValue({ series: [wolf] });

    rerender({ clientId: 'other-client', keyword: '' });

    expect(result.current).toEqual({ options: [], loading: true, error: '' });
    await waitFor(() => expect(result.current).toEqual({ options: [wolf], loading: false, error: '' }));
  });

  it('reports the message of a failed search until the contributor changes', async () => {
    mocks.searchSeries.mockRejectedValue(Object.assign(new Error('Access Denied'), { status: 403 }));
    const { result, rerender } = renderHook(({ clientId }) => useSeriesOptions(clientId, ''), {
      initialProps: { clientId: 'sims' }
    });
    await waitFor(() => expect(result.current).toEqual({ options: [], loading: false, error: 'Access Denied' }));

    rerender({ clientId: 'other-client' });

    expect(result.current).toEqual({ options: [], loading: true, error: '' });
  });
});
