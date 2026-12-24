import { act, renderHook } from 'test-helpers/test-utils';
import { useOptionSearch } from './useOptionSearch';

const sims = { value: 3, label: 'SIMS' };

describe('useOptionSearch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('changes the keyword to the trimmed last text once typing settles', async () => {
    const { result } = renderHook(() => useOptionSearch(true));

    act(() => {
      result.current.onSearch('m');
      result.current.onSearch(' mo ');
    });
    await act(() => vi.advanceTimersByTimeAsync(299));
    expect(result.current.keyword).toBe('');

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.keyword).toBe('mo');
  });

  it('cuts the keyword to the longest the endpoint accepts', async () => {
    const { result } = renderHook(() => useOptionSearch(true, 3));

    act(() => result.current.onSearch(' moose'));
    await act(() => vi.advanceTimersByTimeAsync(300));

    expect(result.current.keyword).toBe('moo');
  });

  it('holds the selected option as the object it was given', () => {
    const { result } = renderHook(() => useOptionSearch(true));

    act(() => result.current.onSelect(sims));

    expect(result.current.selectedOption).toBe(sims);
  });

  it('starts again without a keyword or a selection, and drops a pending search, when the field is hidden', async () => {
    const { result, rerender } = renderHook(({ enabled }) => useOptionSearch(enabled), {
      initialProps: { enabled: true }
    });
    act(() => {
      result.current.onSelect(sims);
      result.current.onSearch('mo');
    });
    await act(() => vi.advanceTimersByTimeAsync(300));
    act(() => result.current.onSearch('moose'));

    rerender({ enabled: false });
    await act(() => vi.advanceTimersByTimeAsync(300));

    expect([result.current.keyword, result.current.selectedOption]).toEqual(['', null]);
  });
});
