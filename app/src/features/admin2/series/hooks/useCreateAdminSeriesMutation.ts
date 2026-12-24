import { useMutation, UseMutationResult, useQueryClient } from '@tanstack/react-query';
import { QUERY_KEY_ROOT } from 'constants/query-keys';
import { useApi } from 'hooks/useApi';
import { ICreateAdminSeries, ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { useId } from 'react';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';

/** The create series mutation, and the check that keeps a double submit from sending it twice. */
export interface ICreateAdminSeriesMutation {
  /** The mutation; call `mutate` with the series to create. */
  mutation: UseMutationResult<ISeriesDetailResponse, Error, ICreateAdminSeries>;
  /** Whether a create started through this hook instance is still being saved. */
  isCreating: () => boolean;
}

/**
 * Creates a series through the administrative endpoint. Once the series is saved, every cached series query and
 * the teams lists, which the series' own team joins, are refreshed.
 *
 * Callers check `isCreating` before `mutate`, close their dialog and open the new series with `mutate`'s own
 * `onSuccess`, and show the mutation's `error` in the dialog.
 *
 * @returns {ICreateAdminSeriesMutation} The mutation and its in-flight check.
 */
export const useCreateAdminSeriesMutation = (): ICreateAdminSeriesMutation => {
  const api = useApi();
  const queryClient = useQueryClient();
  // Scopes the in-flight check below to this hook instance.
  const mutationKey = [QUERY_KEY_ROOT.SERIES, 'admin', 'create', useId()];

  const mutation = useMutation<ISeriesDetailResponse, Error, ICreateAdminSeries>({
    mutationKey,
    mutationFn: (series) => api.series.createAdminSeries(series),
    onSuccess: () => refreshChangedQueries(queryClient, changedQueryKeys.series())
  });

  /**
   * Whether a create started through this hook instance is still being saved. Read from the client rather than from
   * render state, so a second submit in the same tick as the first is seen.
   *
   * @returns {boolean} True while a create from this hook instance is running.
   */
  const isCreating = (): boolean => queryClient.isMutating({ mutationKey }) > 0;

  return { mutation, isCreating };
};
