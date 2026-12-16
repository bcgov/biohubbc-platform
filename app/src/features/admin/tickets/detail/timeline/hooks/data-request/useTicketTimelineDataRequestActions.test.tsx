import { QueryObserver } from '@tanstack/react-query';
import { IYesNoDialogProps } from 'components/dialog/YesNoDialog';
import { useApi } from 'hooks/useApi';
import { useDialogContext, useTicketContext } from 'hooks/useContext';
import { DataRequestResponse } from 'interfaces/useDataRequestApi.interface';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { createTestQueryClient } from 'test-helpers/query-client';
import { act, renderHook, waitFor } from 'test-helpers/test-utils';
import { ticketQueryKeys } from 'utils/query-keys/ticket-query-keys';
import { Mock } from 'vitest';
import { useTicketTimelineDataRequestActions } from './useTicketTimelineDataRequestActions';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn()
}));

vi.mock('hooks/useApi', () => ({
  useApi: vi.fn()
}));

vi.mock('hooks/useContext', () => ({
  useDialogContext: vi.fn(),
  useTicketContext: vi.fn()
}));

vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<typeof import('react-router-dom')>('react-router-dom')),
  useNavigate: () => mocks.navigate
}));

const ticketId = '33333333-3333-4333-8333-333333333333';
const dataRequestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ticketQueryKey = ticketQueryKeys.detail('admin', ticketId);

const dataRequest: DataRequestResponse = {
  data_request_id: dataRequestId,
  reason: 'Need caribou telemetry for a habitat study',
  team_id: '44444444-4444-4444-8444-444444444444',
  requested_by: 1,
  ticket_id: ticketId,
  download_id: '77777777-7777-4777-8777-777777777777',
  policy_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  status: PolicyStatus.REVIEWED,
  create_date: '2026-11-19T13:00:00.000Z'
};

describe('useTicketTimelineDataRequestActions', () => {
  const setSnackbar = vi.fn();
  const setYesNoDialog = vi.fn<(dialog: Partial<IYesNoDialogProps>) => void>();

  /**
   * Returns the confirmation dialog the hook last opened, failing the test when it opened none.
   *
   * @returns The props the dialog was opened with, and its confirm and cancel handlers.
   */
  const getOpenedDialog = (): Partial<IYesNoDialogProps> & Pick<IYesNoDialogProps, 'onYes' | 'onNo'> => {
    const dialog = setYesNoDialog.mock.calls.at(-1)?.[0];

    if (!dialog?.onYes || !dialog.onNo) {
      throw new Error('The confirmation dialog was not opened');
    }

    return { ...dialog, onYes: dialog.onYes, onNo: dialog.onNo };
  };
  const updateDataRequestStatus = vi.fn();
  const updatePolicyStatus = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (useApi as Mock).mockReturnValue({
      dataRequest: { updateDataRequestStatus },
      policies: { updatePolicyStatus }
    });
    (useDialogContext as Mock).mockReturnValue({ setSnackbar, setYesNoDialog });
    (useTicketContext as Mock).mockReturnValue({ ticketId, ticketQueryKey });
  });

  it('saves nothing until the approval is confirmed, then calls the data request status route and reloads the ticket', async () => {
    const queryClient = createTestQueryClient();
    const original = { data_requests: [dataRequest], download_versions: [] };
    const saved = {
      data_requests: [{ ...dataRequest, status: PolicyStatus.APPROVED }],
      download_versions: [{ download_id: dataRequest.download_id, decision: 'pending' }]
    };
    queryClient.setQueryData(ticketQueryKey, original);
    const read = vi.fn().mockResolvedValue(saved);
    const unsubscribe = new QueryObserver(queryClient, {
      queryKey: ticketQueryKey,
      queryFn: read,
      staleTime: Infinity
    }).subscribe(() => undefined);
    updateDataRequestStatus.mockResolvedValue({ ...dataRequest, status: PolicyStatus.APPROVED });
    const { result } = renderHook(() => useTicketTimelineDataRequestActions(), { queryClient });

    act(() => result.current.handleConfirmDataRequestStatusUpdate(dataRequestId, PolicyStatus.APPROVED));

    const dialog = getOpenedDialog();
    expect(dialog).toMatchObject({ open: true, dialogTitle: 'Confirm Approval', yesButtonLabel: 'Approve' });
    expect(updateDataRequestStatus).not.toHaveBeenCalled();

    await act(async () => dialog.onYes());

    expect(updateDataRequestStatus).toHaveBeenCalledWith(dataRequestId, { status: PolicyStatus.APPROVED });
    expect(updatePolicyStatus).not.toHaveBeenCalled();
    // The ticket is read again, so the staged release reaches the timeline.
    await waitFor(() => expect(queryClient.getQueryData(ticketQueryKey)).toEqual(saved));
    expect(read).toHaveBeenCalled();
    expect(result.current.updatingDataRequestId).toBeNull();
    expect(setSnackbar).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('confirms a denial under its own title and saves the denied status', async () => {
    updateDataRequestStatus.mockResolvedValue({ ...dataRequest, status: PolicyStatus.DENIED });
    const { result } = renderHook(() => useTicketTimelineDataRequestActions());

    act(() => result.current.handleConfirmDataRequestStatusUpdate(dataRequestId, PolicyStatus.DENIED));
    const dialog = getOpenedDialog();
    expect(dialog).toMatchObject({ dialogTitle: 'Confirm Denial', yesButtonLabel: 'Deny' });
    await act(async () => dialog.onYes());

    expect(updateDataRequestStatus).toHaveBeenCalledWith(dataRequestId, { status: PolicyStatus.DENIED });
  });

  it('resets a decided request to reviewed once the reset is confirmed', async () => {
    updateDataRequestStatus.mockResolvedValue(dataRequest);
    const { result } = renderHook(() => useTicketTimelineDataRequestActions());

    act(() => result.current.handleConfirmResetToReviewed(dataRequestId, PolicyStatus.APPROVED));
    const dialog = getOpenedDialog();
    expect(dialog).toMatchObject({ dialogTitle: 'Reset Approved to Reviewed', yesButtonLabel: 'Yes' });
    await act(async () => dialog.onYes());

    expect(updateDataRequestStatus).toHaveBeenCalledWith(dataRequestId, { status: PolicyStatus.REVIEWED });
    expect(updatePolicyStatus).not.toHaveBeenCalled();
  });

  it('saves nothing when the confirmation is cancelled', () => {
    const { result } = renderHook(() => useTicketTimelineDataRequestActions());

    act(() => result.current.handleConfirmDataRequestStatusUpdate(dataRequestId, PolicyStatus.APPROVED));
    act(() => getOpenedDialog().onNo());

    expect(updateDataRequestStatus).not.toHaveBeenCalled();
    expect(setYesNoDialog).toHaveBeenLastCalledWith({ open: false });
  });

  it('reports a refused status change in the snackbar and leaves the cached ticket alone', async () => {
    const queryClient = createTestQueryClient();
    const original = { data_requests: [dataRequest], download_versions: [] };
    queryClient.setQueryData(ticketQueryKey, original);
    updateDataRequestStatus.mockRejectedValue(new Error('Access Denied'));
    const { result } = renderHook(() => useTicketTimelineDataRequestActions(), { queryClient });

    act(() => result.current.handleConfirmDataRequestStatusUpdate(dataRequestId, PolicyStatus.APPROVED));
    await act(async () => getOpenedDialog().onYes());

    expect(setSnackbar).toHaveBeenCalledWith({ open: true, snackbarMessage: 'Access Denied' });
    expect(queryClient.getQueryData(ticketQueryKey)).toEqual(original);
    expect(result.current.updatingDataRequestId).toBeNull();
  });
});
