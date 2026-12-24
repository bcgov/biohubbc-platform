import { useMutation, UseMutationResult, useQueryClient } from '@tanstack/react-query';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISeriesSubmission } from 'interfaces/useSeriesApi.interface';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';

/**
 * Takes a submission out of its series. Removals of different submissions can overlap, so the hook itself reports the
 * outcome of each one in a snackbar. Every cached series query is refreshed once a removal settles, whether or not it
 * succeeded: a removal can fail because the list it was made from is out of date.
 *
 * @returns {UseMutationResult<void, Error, ISeriesSubmission>} The mutation; call `mutate` with the submission to
 * remove.
 */
export const useRemoveSeriesSubmissionMutation = (): UseMutationResult<void, Error, ISeriesSubmission> => {
  const api = useApi();
  const queryClient = useQueryClient();
  const dialogContext = useDialogContext();

  return useMutation<void, Error, ISeriesSubmission>({
    mutationFn: (submission) => api.series.updateSubmissionSeries(submission.submission_id, null),
    onSuccess: (_data, submission) =>
      dialogContext.setSnackbar({
        open: true,
        snackbarMessage: `Removed submission ${submission.name} from the series`
      }),
    onError: (error) => dialogContext.setSnackbar({ open: true, snackbarMessage: error.message }),
    onSettled: () => refreshChangedQueries(queryClient, changedQueryKeys.seriesSubmission())
  });
};
