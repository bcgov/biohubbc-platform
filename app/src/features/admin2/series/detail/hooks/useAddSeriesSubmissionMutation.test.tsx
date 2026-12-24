import { useApi } from 'hooks/useApi';
import { createTestQueryClient } from 'test-helpers/query-client';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { searchQueryKeys } from 'utils/query-keys/search-query-keys';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { submissionQueryKeys } from 'utils/query-keys/submission-query-keys';
import { Mock } from 'vitest';
import { useAddSeriesSubmissionMutation } from './useAddSeriesSubmissionMutation';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const submissionsKey = seriesQueryKeys.adminSubmissions(3, { page: 1, limit: 10 });
const seriesSearchKey = searchQueryKeys.featureCount('survey', undefined, null, 3);
const featureKey = submissionQueryKeys.featureDetail(2);

describe('useAddSeriesSubmissionMutation', () => {
  const updateSubmissionSeries = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (useApi as Mock).mockReturnValue({ series: { updateSubmissionSeries } });
  });

  it('files the submission in the series and drops the cached series queries, feature searches and public feature details', async () => {
    updateSubmissionSeries.mockResolvedValue(undefined);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(submissionsKey, 'old');
    queryClient.setQueryData(seriesSearchKey, 'old');
    queryClient.setQueryData(featureKey, 'old');
    const { result } = renderHook(() => useAddSeriesSubmissionMutation(3), { queryClient });

    act(() => result.current.mutation.mutate(12));

    await waitFor(() => expect(result.current.mutation.isSuccess).toBe(true));
    expect(updateSubmissionSeries.mock.calls).toEqual([[12, 3]]);
    expect(queryClient.getQueryData(submissionsKey)).toBeUndefined();
    expect(queryClient.getQueryData(seriesSearchKey)).toBeUndefined();
    expect(queryClient.getQueryData(featureKey)).toBeUndefined();
  });

  it('keeps the cache and reports the error when the save fails', async () => {
    updateSubmissionSeries.mockRejectedValue(
      Object.assign(new Error('Series belongs to another contributor'), { status: 409 })
    );
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(submissionsKey, 'old');
    queryClient.setQueryData(seriesSearchKey, 'old');
    queryClient.setQueryData(featureKey, 'old');
    const { result } = renderHook(() => useAddSeriesSubmissionMutation(3), { queryClient });

    act(() => result.current.mutation.mutate(12));

    await waitFor(() => expect(result.current.mutation.error?.message).toBe('Series belongs to another contributor'));
    expect(queryClient.getQueryData(submissionsKey)).toBe('old');
    expect(queryClient.getQueryData(seriesSearchKey)).toBe('old');
    expect(queryClient.getQueryData(featureKey)).toBe('old');
  });

  it('reports an add as in flight from the moment it starts until it settles', async () => {
    let resolveAdd: () => void = () => {};
    updateSubmissionSeries.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveAdd = resolve;
      })
    );
    const { result } = renderHook(() => useAddSeriesSubmissionMutation(3));
    const inFlight: boolean[] = [result.current.isAdding()];

    act(() => {
      result.current.mutation.mutate(12);
      // Read in the same tick as the mutate, before any render.
      inFlight.push(result.current.isAdding());
    });
    await act(async () => resolveAdd());
    await waitFor(() => expect(result.current.mutation.isSuccess).toBe(true));
    inFlight.push(result.current.isAdding());

    expect(inFlight).toEqual([false, true, false]);
  });

  it('counts only the adds of its own hook instance', async () => {
    updateSubmissionSeries.mockReturnValue(new Promise<void>(() => {}));
    const queryClient = createTestQueryClient();
    const first = renderHook(() => useAddSeriesSubmissionMutation(3), { queryClient });
    const second = renderHook(() => useAddSeriesSubmissionMutation(3), { queryClient });

    await act(async () => first.result.current.mutation.mutate(12));

    expect([first.result.current.isAdding(), second.result.current.isAdding()]).toEqual([true, false]);
  });
});
