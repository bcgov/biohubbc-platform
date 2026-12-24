import { useMutation, useQueryClient } from '@tanstack/react-query';
import { QUERY_KEY_ROOT } from 'constants/query-keys';
import { useApi } from 'hooks/useApi';
import { ICreateSeries, ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { useId } from 'react';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';

/** The guarded create function, and the state of its last call. */
export interface ICreateSeriesMutation {
  /** Creates a series and hands the created series to `onCreated`; ignored while a create is being saved. */
  createSeries: (series: ICreateSeries, onCreated: (response: ISeriesDetailResponse) => void) => void;
  isPending: boolean;
  /** The failure of the last create; null once another create starts or `reset` is called. */
  error: Error | null;
  /** Clears the state of the last create. */
  reset: () => void;
}

/**
 * Creates a series for one of the signed-in user's contributors. Once the series is saved, every cached series query and
 * the teams lists, which the series' own team joins, are refreshed, and then `onCreated` runs.
 *
 * A call made while a create from this hook instance is still being saved is ignored, so a double submit creates one
 * series.
 *
 * @returns {ICreateSeriesMutation} The guarded create function, and the state of its last call.
 */
export const useCreateSeriesMutation = (): ICreateSeriesMutation => {
  const api = useApi();
  const queryClient = useQueryClient();
  // Scopes the in-flight check below to this hook instance.
  const mutationKey = [QUERY_KEY_ROOT.SERIES, 'user', 'create', useId()];

  const mutation = useMutation<ISeriesDetailResponse, Error, ICreateSeries>({
    mutationKey,
    mutationFn: (series) => api.series.createSeries(series),
    onSuccess: () => refreshChangedQueries(queryClient, changedQueryKeys.series())
  });

  /**
   * Creates a series unless a create from this hook instance is still being saved. The check reads the client rather
   * than render state, so a second submit in the same tick as the first is seen.
   *
   * @param {ICreateSeries} series The series to create.
   * @param {(response: ISeriesDetailResponse) => void} onCreated Called with the created series.
   * @returns {void}
   */
  const createSeries = (series: ICreateSeries, onCreated: (response: ISeriesDetailResponse) => void) => {
    if (queryClient.isMutating({ mutationKey }) > 0) {
      return;
    }

    mutation.mutate(series, { onSuccess: (response) => onCreated(response) });
  };

  return { createSeries, isPending: mutation.isPending, error: mutation.error, reset: mutation.reset };
};
