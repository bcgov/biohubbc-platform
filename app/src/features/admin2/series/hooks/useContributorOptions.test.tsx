import { useApi } from 'hooks/useApi';
import { IContributor } from 'interfaces/useContributorsApi.interface';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { useContributorOptions } from './useContributorOptions';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const sims: IContributor = { contributor_id: 3, client_id: 'SIMS', description: null, record_end_date: null };
const moe: IContributor = { contributor_id: 4, client_id: 'MOE', description: null, record_end_date: null };

/**
 * Builds a contributors response holding the given contributors.
 *
 * @param {IContributor[]} contributors The contributors on the page.
 * @returns The contributors response.
 */
const contributorsResponse = (contributors: IContributor[]) => ({
  contributors,
  pagination: { total: contributors.length, current_page: 1, last_page: 1, per_page: 10 }
});

describe('useContributorOptions', () => {
  const listContributors = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    listContributors.mockResolvedValue(contributorsResponse([sims, moe]));
    (useApi as Mock).mockReturnValue({ contributors: { listContributors } });
  });

  it('offers the first page of active contributors, each by id and labelled with its client id', async () => {
    const { result } = renderHook(() => useContributorOptions(true));

    await waitFor(() =>
      expect(result.current.options).toEqual([
        { value: 3, label: 'SIMS' },
        { value: 4, label: 'MOE' }
      ])
    );
    expect(result.current.searchOptions).toEqual(result.current.options);
    expect(listContributors.mock.calls).toEqual([
      [
        { keyword: '', active_only: true },
        { page: 1, limit: 10, sort: 'client_id', order: 'asc' },
        { signal: expect.any(AbortSignal) }
      ]
    ]);
  });

  it('requests nothing while its form is hidden', () => {
    const { result } = renderHook(() => useContributorOptions(false));

    expect(result.current.options).toEqual([]);
    expect(listContributors.mock.calls).toEqual([]);
  });

  it('searches the server by the trimmed keyword once typing settles, with one request for the last keyword', async () => {
    const { result } = renderHook(() => useContributorOptions(true));
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    listContributors.mockResolvedValue(contributorsResponse([moe]));

    act(() => {
      result.current.onSearch('m');
      result.current.onSearch(' mo ');
    });

    await waitFor(() => expect(result.current.searchOptions).toEqual([{ value: 4, label: 'MOE' }]));
    expect(listContributors.mock.calls.map(([filters]) => filters)).toEqual([
      { keyword: '', active_only: true },
      { keyword: 'mo', active_only: true }
    ]);
  });

  it('keeps the selected contributor among the options when a later search does not return it', async () => {
    const { result } = renderHook(() => useContributorOptions(true));
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    listContributors.mockResolvedValue(contributorsResponse([moe]));

    act(() => {
      result.current.onSelect({ value: 3, label: 'SIMS' });
      result.current.onSearch('mo');
    });

    await waitFor(() => expect(result.current.searchOptions).toEqual([{ value: 4, label: 'MOE' }]));
    expect(result.current.options).toEqual([
      { value: 4, label: 'MOE' },
      { value: 3, label: 'SIMS' }
    ]);
  });

  it('starts again from an empty search and no selection when its form is shown again', async () => {
    const { result, rerender } = renderHook(({ enabled }) => useContributorOptions(enabled), {
      initialProps: { enabled: true }
    });
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    listContributors.mockResolvedValue(contributorsResponse([moe]));
    act(() => {
      result.current.onSelect({ value: 3, label: 'SIMS' });
      result.current.onSearch('mo');
    });
    await waitFor(() => expect(result.current.searchOptions).toEqual([{ value: 4, label: 'MOE' }]));

    rerender({ enabled: false });
    rerender({ enabled: true });

    // The empty search is read from the cache; the selection made before is no longer appended.
    expect(result.current.options).toEqual([
      { value: 3, label: 'SIMS' },
      { value: 4, label: 'MOE' }
    ]);
  });

  it('reports the message of a failed search and offers no contributors', async () => {
    listContributors.mockRejectedValue(new Error('Failed to load contributors'));

    const { result } = renderHook(() => useContributorOptions(true));

    await waitFor(() => expect(result.current.error).toBe('Failed to load contributors'));
    expect(result.current.options).toEqual([]);
  });
});
