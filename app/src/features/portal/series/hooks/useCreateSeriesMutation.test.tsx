import { useApi } from 'hooks/useApi';
import { ICreateSeries, ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { createTestQueryClient, spyOnInvalidatedQueryKeys } from 'test-helpers/query-client';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { useCreateSeriesMutation } from './useCreateSeriesMutation';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const request: ICreateSeries = {
  clientId: 'SIMS',
  name: 'Moose',
  description: null,
  parentSeriesId: null,
  submitters: []
};
const response: ISeriesDetailResponse = {
  series: {
    series_id: 31,
    parent_series_id: null,
    contributor_id: 3,
    contributor_name: 'SIMS',
    name: 'Moose',
    description: null,
    depth: 1,
    can_have_subseries: true,
    path: [{ series_id: 31, name: 'Moose' }]
  }
};

describe('useCreateSeriesMutation', () => {
  const createSeries = vi.fn();
  const onCreated = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (useApi as Mock).mockReturnValue({ series: { createSeries } });
  });

  it('creates the series, refreshes every series query and the teams lists, and hands over the created series', async () => {
    createSeries.mockResolvedValue(response);
    const queryClient = createTestQueryClient();
    const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
    const { result } = renderHook(() => useCreateSeriesMutation(), { queryClient });

    act(() => result.current.createSeries(request, onCreated));

    await waitFor(() => expect(onCreated.mock.calls).toEqual([[response]]));
    expect(createSeries.mock.calls).toEqual([[request]]);
    expect(invalidatedQueryKeys()).toEqual([['series'], ['team', 'list']]);
  });

  it('sends one request when it is called twice in the same tick, and takes another once that settles', async () => {
    let resolveCreate: (value: ISeriesDetailResponse) => void = () => {};
    createSeries.mockReturnValue(
      new Promise<ISeriesDetailResponse>((resolve) => {
        resolveCreate = resolve;
      })
    );
    const { result } = renderHook(() => useCreateSeriesMutation());

    act(() => {
      result.current.createSeries(request, onCreated);
      result.current.createSeries(request, onCreated);
    });
    await waitFor(() => expect(result.current.isPending).toBe(true));
    expect(createSeries).toHaveBeenCalledTimes(1);

    await act(async () => resolveCreate(response));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));

    act(() => result.current.createSeries(request, onCreated));
    await waitFor(() => expect(createSeries).toHaveBeenCalledTimes(2));
  });

  it('reports the error of a failed create until it is reset, and refreshes nothing', async () => {
    createSeries.mockRejectedValue(Object.assign(new Error('A series with this name already exists'), { status: 409 }));
    const queryClient = createTestQueryClient();
    const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
    const { result } = renderHook(() => useCreateSeriesMutation(), { queryClient });

    act(() => result.current.createSeries(request, onCreated));

    await waitFor(() => expect(result.current.error?.message).toBe('A series with this name already exists'));
    expect(onCreated).toHaveBeenCalledTimes(0);
    expect(invalidatedQueryKeys()).toEqual([]);

    act(() => result.current.reset());

    await waitFor(() => expect(result.current.error).toBeNull());
  });
});
