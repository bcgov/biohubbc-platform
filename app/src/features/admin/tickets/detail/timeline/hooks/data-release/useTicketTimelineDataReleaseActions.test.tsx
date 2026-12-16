import { QueryObserver } from '@tanstack/react-query';
import { useApi } from 'hooks/useApi';
import { useDialogContext, useTicketContext } from 'hooks/useContext';
import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';
import { createTestQueryClient } from 'test-helpers/query-client';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { downloadQueryKeys } from 'utils/query-keys/download-query-keys';
import { ticketQueryKeys } from 'utils/query-keys/ticket-query-keys';
import { Mock } from 'vitest';
import { useTicketTimelineDataReleaseActions } from './useTicketTimelineDataReleaseActions';

vi.mock('hooks/useApi', () => ({
  useApi: vi.fn()
}));

vi.mock('hooks/useContext', () => ({
  useDialogContext: vi.fn(),
  useTicketContext: vi.fn()
}));

const ticketId = '33333333-3333-4333-8333-333333333333';
const downloadId = '11111111-1111-4111-8111-111111111111';
const otherDownloadId = '44444444-4444-4444-8444-444444444444';
const downloadVersionId = '22222222-2222-4222-8222-222222222222';
const ticketQueryKey = ticketQueryKeys.detail('admin', ticketId);

const downloadVersion: TicketDownloadVersion = {
  download_version_id: downloadVersionId,
  download_id: downloadId,
  name: 'Caribou telemetry release',
  status: 'ready',
  decision: 'pending',
  create_date: '2026-11-20T12:00:00.000Z',
  feature_type_counts: []
};

describe('useTicketTimelineDataReleaseActions', () => {
  const setSnackbar = vi.fn();
  const setYesNoDialog = vi.fn();
  const updateDownloadVersionDecision = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (useApi as Mock).mockReturnValue({ download: { updateDownloadVersionDecision } });
    (useDialogContext as Mock).mockReturnValue({ setSnackbar, setYesNoDialog });
    (useTicketContext as Mock).mockReturnValue({ ticketId, ticketQueryKey });
  });

  it('saves nothing until the approval is confirmed, then reloads the ticket and drops the cached download', async () => {
    const queryClient = createTestQueryClient();
    const original = { download_versions: [downloadVersion] };
    const saved = { download_versions: [{ ...downloadVersion, decision: 'approved' }] };
    queryClient.setQueryData(ticketQueryKey, original);
    queryClient.setQueryData(downloadQueryKeys.version(downloadId, downloadVersionId), 'before the decision');
    queryClient.setQueryData(downloadQueryKeys.detail(otherDownloadId), 'another download');
    const read = vi.fn().mockResolvedValue(saved);
    const unsubscribe = new QueryObserver(queryClient, {
      queryKey: ticketQueryKey,
      queryFn: read,
      staleTime: Infinity
    }).subscribe(() => undefined);
    updateDownloadVersionDecision.mockResolvedValue({ download_version_id: downloadVersionId, decision: 'approved' });
    const { result } = renderHook(() => useTicketTimelineDataReleaseActions(), { queryClient });

    act(() => result.current.handleConfirmDownloadVersionDecisionUpdate(downloadVersion, 'approved'));

    const dialog = setYesNoDialog.mock.lastCall![0];
    expect(dialog).toMatchObject({ open: true, dialogTitle: 'Confirm Approval', yesButtonLabel: 'Approve' });
    expect(updateDownloadVersionDecision).not.toHaveBeenCalled();

    await act(async () => dialog.onYes());

    expect(updateDownloadVersionDecision).toHaveBeenCalledWith(downloadId, downloadVersionId, { decision: 'approved' });
    await waitFor(() => expect(queryClient.getQueryData(ticketQueryKey)).toEqual(saved));
    expect(queryClient.getQueryData(downloadQueryKeys.version(downloadId, downloadVersionId))).toBeUndefined();
    expect(queryClient.getQueryData(downloadQueryKeys.detail(otherDownloadId))).toBe('another download');
    expect(setSnackbar).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('confirms a denial under its own title and saves the denied decision', async () => {
    updateDownloadVersionDecision.mockResolvedValue({ download_version_id: downloadVersionId, decision: 'denied' });
    const { result } = renderHook(() => useTicketTimelineDataReleaseActions());

    act(() => result.current.handleConfirmDownloadVersionDecisionUpdate(downloadVersion, 'denied'));
    const dialog = setYesNoDialog.mock.lastCall![0];
    expect(dialog).toMatchObject({ dialogTitle: 'Confirm Denial', yesButtonLabel: 'Deny' });
    await act(async () => dialog.onYes());

    expect(updateDownloadVersionDecision).toHaveBeenCalledWith(downloadId, downloadVersionId, { decision: 'denied' });
  });

  it('resets a decided release to pending once the reset is confirmed', async () => {
    updateDownloadVersionDecision.mockResolvedValue({ download_version_id: downloadVersionId, decision: 'pending' });
    const { result } = renderHook(() => useTicketTimelineDataReleaseActions());

    act(() => result.current.handleConfirmDownloadVersionDecisionReset({ ...downloadVersion, decision: 'approved' }));
    const dialog = setYesNoDialog.mock.lastCall![0];
    expect(dialog).toMatchObject({ dialogTitle: 'Reset Decision', yesButtonLabel: 'Reset' });
    await act(async () => dialog.onYes());

    expect(updateDownloadVersionDecision).toHaveBeenCalledWith(downloadId, downloadVersionId, { decision: 'pending' });
  });

  it('saves nothing when the confirmation is cancelled', () => {
    const { result } = renderHook(() => useTicketTimelineDataReleaseActions());

    act(() => result.current.handleConfirmDownloadVersionDecisionUpdate(downloadVersion, 'approved'));
    act(() => setYesNoDialog.mock.lastCall![0].onNo());

    expect(updateDownloadVersionDecision).not.toHaveBeenCalled();
    expect(setYesNoDialog).toHaveBeenLastCalledWith({ open: false });
  });

  it('reports a refused decision in the snackbar and leaves the cached ticket alone', async () => {
    const queryClient = createTestQueryClient();
    const original = { download_versions: [downloadVersion] };
    queryClient.setQueryData(ticketQueryKey, original);
    updateDownloadVersionDecision.mockRejectedValue(new Error('Access Denied'));
    const { result } = renderHook(() => useTicketTimelineDataReleaseActions(), { queryClient });

    act(() => result.current.handleConfirmDownloadVersionDecisionUpdate(downloadVersion, 'approved'));
    await act(async () => setYesNoDialog.mock.lastCall![0].onYes());

    expect(setSnackbar).toHaveBeenCalledWith({ open: true, snackbarMessage: 'Access Denied' });
    expect(queryClient.getQueryData(ticketQueryKey)).toEqual(original);
  });
});
