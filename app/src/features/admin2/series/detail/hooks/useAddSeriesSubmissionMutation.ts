import { useMutation, UseMutationResult, useQueryClient } from '@tanstack/react-query';
import { QUERY_KEY_ROOT } from 'constants/query-keys';
import { useApi } from 'hooks/useApi';
import { useId } from 'react';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';

/** The add submission mutation, and the check that keeps a double submit from sending it twice. */
export interface IAddSeriesSubmissionMutation {
  /** The mutation; call `mutate` with the id of the submission to file in the series. */
  mutation: UseMutationResult<void, Error, number>;
  /** Whether an add started through this hook instance is still being saved. */
  isAdding: () => boolean;
}

/**
 * Files a submission in a series, moving it out of any other series it is in. Once the change is saved, every cached
 * series query is refreshed, so the series' table has reloaded by the time `mutate`'s own `onSuccess` runs.
 *
 * Callers check `isAdding` before `mutate`, and show the mutation's `error` in their dialog.
 *
 * @param {number} seriesId The series to file submissions in.
 * @returns {IAddSeriesSubmissionMutation} The mutation and its in-flight check.
 */
export const useAddSeriesSubmissionMutation = (seriesId: number): IAddSeriesSubmissionMutation => {
  const api = useApi();
  const queryClient = useQueryClient();
  // Scopes the in-flight check below to this hook instance.
  const mutationKey = [QUERY_KEY_ROOT.SERIES, 'admin', 'add-submission', useId()];

  const mutation = useMutation<void, Error, number>({
    mutationKey,
    mutationFn: (submissionId) => api.series.updateSubmissionSeries(submissionId, seriesId),
    onSuccess: () => refreshChangedQueries(queryClient, changedQueryKeys.seriesSubmission())
  });

  /**
   * Whether an add started through this hook instance is still being saved. Read from the client rather than from
   * render state, so a second submit in the same tick as the first is seen.
   *
   * @returns {boolean} True while an add from this hook instance is running.
   */
  const isAdding = (): boolean => queryClient.isMutating({ mutationKey }) > 0;

  return { mutation, isAdding };
};
