import { useApi } from 'hooks/useApi';
import { ICreateAdminSeries, ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { createTestQueryClient, spyOnInvalidatedQueryKeys } from 'test-helpers/query-client';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { useCreateAdminSeriesMutation } from './useCreateAdminSeriesMutation';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const request: ICreateAdminSeries = { contributorId: 3, name: 'Moose', description: null, parentSeriesId: null };
const response: ISeriesDetailResponse = {
  series: {
    series_id: 7,
    parent_series_id: null,
    contributor_id: 3,
    contributor_name: 'SIMS',
    name: 'Moose',
    description: null,
    depth: 1,
    can_have_subseries: true,
    path: [{ series_id: 7, name: 'Moose' }]
  }
};

describe('useCreateAdminSeriesMutation', () => {
  const createAdminSeries = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (useApi as Mock).mockReturnValue({ series: { createAdminSeries } });
  });

  it('creates the series and refreshes every series query and the teams lists', async () => {
    createAdminSeries.mockResolvedValue(response);
    const queryClient = createTestQueryClient();
    const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
    const { result } = renderHook(() => useCreateAdminSeriesMutation(), { queryClient });

    act(() => result.current.mutation.mutate(request));

    await waitFor(() => expect(result.current.mutation.data).toEqual(response));
    expect(createAdminSeries.mock.calls).toEqual([[request]]);
    expect(invalidatedQueryKeys()).toEqual([['series'], ['team', 'list']]);
  });

  it('refreshes nothing and reports the error when the create fails', async () => {
    createAdminSeries.mockRejectedValue(
      Object.assign(new Error('A series with this name already exists'), { status: 409 })
    );
    const queryClient = createTestQueryClient();
    const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
    const { result } = renderHook(() => useCreateAdminSeriesMutation(), { queryClient });

    act(() => result.current.mutation.mutate(request));

    await waitFor(() => expect(result.current.mutation.error?.message).toBe('A series with this name already exists'));
    expect(invalidatedQueryKeys()).toEqual([]);
  });

  it('reports a create as in flight from the moment it starts until it settles', async () => {
    let resolveCreate: (value: ISeriesDetailResponse) => void = () => {};
    createAdminSeries.mockReturnValue(
      new Promise<ISeriesDetailResponse>((resolve) => {
        resolveCreate = resolve;
      })
    );
    const { result } = renderHook(() => useCreateAdminSeriesMutation());
    const inFlight: boolean[] = [result.current.isCreating()];

    act(() => {
      result.current.mutation.mutate(request);
      // Read in the same tick as the mutate, before any render.
      inFlight.push(result.current.isCreating());
    });
    await act(async () => resolveCreate(response));
    await waitFor(() => expect(result.current.mutation.isSuccess).toBe(true));
    inFlight.push(result.current.isCreating());

    expect(inFlight).toEqual([false, true, false]);
  });

  it('does not count a create started by another instance of the hook', async () => {
    createAdminSeries.mockReturnValue(new Promise<ISeriesDetailResponse>(() => {}));
    const queryClient = createTestQueryClient();
    const first = renderHook(() => useCreateAdminSeriesMutation(), { queryClient });
    const second = renderHook(() => useCreateAdminSeriesMutation(), { queryClient });

    await act(async () => first.result.current.mutation.mutate(request));

    expect([first.result.current.isCreating(), second.result.current.isCreating()]).toEqual([true, false]);
  });
});
