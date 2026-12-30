import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISeriesSubmission } from 'interfaces/useSeriesApi.interface';
import { createTestQueryClient } from 'test-helpers/query-client';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { searchQueryKeys } from 'utils/query-keys/search-query-keys';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { submissionQueryKeys } from 'utils/query-keys/submission-query-keys';
import { Mock } from 'vitest';
import { useRemoveSeriesSubmissionMutation } from './useRemoveSeriesSubmissionMutation';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

const submission: ISeriesSubmission = {
  submission_id: 12,
  name: 'Moose 2025',
  submitted_timestamp: '2026-10-01T00:00:00.000Z',
  upload_count: 2
};
const otherSubmission: ISeriesSubmission = { ...submission, submission_id: 13, name: 'Moose 2026' };

describe('useRemoveSeriesSubmissionMutation', () => {
  const updateSubmissionSeries = vi.fn();
  const setSnackbar = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (useApi as Mock).mockReturnValue({ series: { updateSubmissionSeries } });
    (useDialogContext as Mock).mockReturnValue({ setSnackbar });
  });

  it('takes the submission out of the series it was listed in and says so', async () => {
    updateSubmissionSeries.mockResolvedValue(undefined);
    const { result } = renderHook(() => useRemoveSeriesSubmissionMutation(3));

    act(() => result.current.mutate(submission));

    await waitFor(() =>
      expect(setSnackbar.mock.calls).toEqual([
        [{ open: true, snackbarMessage: 'Removed submission Moose 2025 from the series' }]
      ])
    );
    expect(updateSubmissionSeries.mock.calls).toEqual([[12, null, 3]]);
  });

  it('reports every failure when two removals overlap', async () => {
    const rejections: ((error: Error) => void)[] = [];
    updateSubmissionSeries.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejections.push(reject);
        })
    );
    const { result } = renderHook(() => useRemoveSeriesSubmissionMutation(3));

    act(() => result.current.mutate(submission));
    act(() => result.current.mutate(otherSubmission));
    await waitFor(() => expect(rejections).toHaveLength(2));
    await act(async () => rejections[0](new Error('First failed')));
    await act(async () => rejections[1](new Error('Second failed')));

    await waitFor(() =>
      expect(setSnackbar.mock.calls).toEqual([
        [{ open: true, snackbarMessage: 'First failed' }],
        [{ open: true, snackbarMessage: 'Second failed' }]
      ])
    );
  });

  it.each([
    ['succeeds', () => Promise.resolve()],
    ['fails', () => Promise.reject(new Error('Submission not found'))]
  ])(
    'drops the cached series queries, feature searches and public feature details when a removal %s',
    async (_outcome, respond) => {
      updateSubmissionSeries.mockImplementation(respond);
      const queryClient = createTestQueryClient();
      const submissionsKey = seriesQueryKeys.adminSubmissions(3, { page: 1, limit: 10 });
      const seriesSearchKey = searchQueryKeys.featureCount('survey', undefined, null, 3);
      const featureKey = submissionQueryKeys.featureDetail(2);
      queryClient.setQueryData(submissionsKey, 'old');
      queryClient.setQueryData(seriesSearchKey, 'old');
      queryClient.setQueryData(featureKey, 'old');
      const { result } = renderHook(() => useRemoveSeriesSubmissionMutation(3), { queryClient });

      act(() => result.current.mutate(submission));

      await waitFor(() => expect(setSnackbar).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(queryClient.getQueryData(submissionsKey)).toBeUndefined());
      expect(queryClient.getQueryData(seriesSearchKey)).toBeUndefined();
      expect(queryClient.getQueryData(featureKey)).toBeUndefined();
    }
  );
});
