import { useApi } from 'hooks/useApi';
import { ISubmissionWithSeriesPath } from 'interfaces/useSeriesApi.interface';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { useAssignableSubmissionOptions } from './useAssignableSubmissionOptions';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const filedSubmission: ISubmissionWithSeriesPath = {
  submission_id: 12,
  name: 'Moose 2025',
  series_id: 8,
  series_path: [
    { series_id: 7, name: 'Wolf Survey' },
    { series_id: 8, name: '2024' }
  ]
};
const unfiledSubmission: ISubmissionWithSeriesPath = {
  submission_id: 13,
  name: 'Moose 2026',
  series_id: null,
  series_path: null
};

const filedOption = { value: 12, label: '12 Moose 2025', description: 'Wolf Survey / 2024' };
const unfiledOption = { value: 13, label: '13 Moose 2026', description: 'No series' };

describe('useAssignableSubmissionOptions', () => {
  const searchAssignableSubmissions = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    // Every keyword but the empty one matches the unfiled submission alone.
    searchAssignableSubmissions.mockImplementation(async (_seriesId: number, keyword: string) => ({
      submissions: keyword ? [unfiledSubmission] : [filedSubmission, unfiledSubmission]
    }));
    (useApi as Mock).mockReturnValue({ series: { searchAssignableSubmissions } });
  });

  /**
   * Renders the hook for series 3 and waits for its unfiltered search.
   *
   * @returns The rendered hook.
   */
  const renderLoadedHook = async () => {
    const hook = renderHook(({ enabled }) => useAssignableSubmissionOptions(3, enabled), {
      initialProps: { enabled: true }
    });
    await waitFor(() => expect(hook.result.current.searchOptions).toEqual([filedOption, unfiledOption]));
    return hook;
  };

  it("labels each submission with its id and name, and describes it by its series' path or as in no series", async () => {
    const { result } = await renderLoadedHook();

    expect(result.current.options).toEqual([filedOption, unfiledOption]);
    expect(result.current.error).toBe('');
    expect(searchAssignableSubmissions.mock.calls).toEqual([[3, '', { signal: expect.any(AbortSignal) }]]);
  });

  it('searches by the trimmed text once typing settles, with one request for the last text', async () => {
    const { result } = await renderLoadedHook();

    act(() => result.current.onSearch(' m'));
    act(() => result.current.onSearch('  moo '));

    await waitFor(() => expect(result.current.searchOptions).toEqual([unfiledOption]));
    expect(searchAssignableSubmissions.mock.calls.map(([, keyword]) => keyword)).toEqual(['', 'moo']);
  });

  it('sends at most the 200 characters the endpoint accepts', async () => {
    const { result } = await renderLoadedHook();

    act(() => result.current.onSearch('m'.repeat(201)));

    await waitFor(() => expect(result.current.searchOptions).toEqual([unfiledOption]));
    expect(searchAssignableSubmissions.mock.calls.map(([, keyword]) => keyword)).toEqual(['', 'm'.repeat(200)]);
  });

  it('keeps the current results listed while a new search loads', async () => {
    const { result } = await renderLoadedHook();
    searchAssignableSubmissions.mockReturnValue(new Promise(() => {}));

    act(() => result.current.onSearch('moo'));

    await waitFor(() => expect(searchAssignableSubmissions).toHaveBeenCalledTimes(2));
    expect(result.current.loading).toBe(true);
    expect(result.current.searchOptions).toEqual([filedOption, unfiledOption]);
  });

  it('keeps the selected submission among the options when a later search does not return it', async () => {
    const { result } = await renderLoadedHook();

    act(() => {
      result.current.onSelect(filedOption);
      result.current.onSearch('2026');
    });

    await waitFor(() => expect(result.current.searchOptions).toEqual([unfiledOption]));
    expect(result.current.options).toEqual([unfiledOption, filedOption]);
  });

  it('offers the selected submission as the same object whether or not the search returns it', async () => {
    const { result } = await renderLoadedHook();

    act(() => result.current.onSelect(filedOption));
    expect(result.current.options.find((option) => option.value === 12)).toBe(filedOption);

    act(() => result.current.onSearch('2026'));
    await waitFor(() => expect(result.current.searchOptions).toEqual([unfiledOption]));
    expect(result.current.options.find((option) => option.value === 12)).toBe(filedOption);
  });

  it('requests nothing while its field is hidden', () => {
    const { result } = renderHook(() => useAssignableSubmissionOptions(3, false));

    expect(result.current.options).toEqual([]);
    expect(searchAssignableSubmissions.mock.calls).toEqual([]);
  });

  it('starts again from an empty search and no selection when its field is shown again', async () => {
    const { result, rerender } = await renderLoadedHook();
    act(() => {
      result.current.onSelect(filedOption);
      result.current.onSearch('2026');
    });
    await waitFor(() => expect(result.current.options).toEqual([unfiledOption, filedOption]));

    rerender({ enabled: false });
    rerender({ enabled: true });

    // In the server's order, so the selection made before is no longer moved to the end.
    await waitFor(() => expect(result.current.options).toEqual([filedOption, unfiledOption]));
  });

  it('reports the message of a failed search and offers no submissions', async () => {
    searchAssignableSubmissions.mockRejectedValue(Object.assign(new Error('Series not found'), { status: 404 }));

    const { result } = renderHook(() => useAssignableSubmissionOptions(3, true));

    await waitFor(() => expect(result.current.error).toBe('Series not found'));
    expect(result.current.options).toEqual([]);
  });
});
