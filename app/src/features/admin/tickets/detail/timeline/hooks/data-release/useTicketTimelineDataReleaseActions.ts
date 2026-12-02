import { useQueryClient } from '@tanstack/react-query';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useDialogContext, useTicketContext } from 'hooks/useContext';
import { reconcileAfterMutations } from 'hooks/useCoordinatedMutation';
import { DownloadVersionDecision } from 'interfaces/useDownloadApi.interface';
import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';
import { useTicketTimelineConfirmationDialog } from '../useTicketTimelineConfirmationDialog';

/**
 * Data release decision handlers for the ticket timeline.
 *
 * @returns Timeline data release action handlers.
 */
export const useTicketTimelineDataReleaseActions = () => {
  const api = useApi();
  const dialogContext = useDialogContext();
  const queryClient = useQueryClient();
  const { ticketId, ticketQueryKey } = useTicketContext();
  const { openConfirmationDialog } = useTicketTimelineConfirmationDialog();

  /**
   * Persists a decision on a data release and refreshes the ticket after pending optimistic changes settle. Everything
   * cached for the version's download is refreshed too, since a decision changes which versions its users can reach.
   * Use this only from the confirmation dialog callback, after the administrator has confirmed the decision.
   *
   * @param {TicketDownloadVersion} downloadVersion Download version receiving the decision.
   * @param {DownloadVersionDecision} nextDecision Decision to persist.
   * @returns {Promise<void>} Resolves after the decision is saved and its affected queries are scheduled to refresh.
   */
  const handleDownloadVersionDecisionUpdate = async (
    downloadVersion: TicketDownloadVersion,
    nextDecision: DownloadVersionDecision
  ): Promise<void> => {
    try {
      await api.download.updateDownloadVersionDecision(
        downloadVersion.download_id,
        downloadVersion.download_version_id,
        { decision: nextDecision }
      );

      await queryClient.cancelQueries({ queryKey: ticketQueryKey, exact: true });
      await reconcileAfterMutations(queryClient, ticketQueryKey, ticketQueryKey);
      void refreshChangedQueries(
        queryClient,
        changedQueryKeys.downloadVersionDecision(ticketId, downloadVersion.download_id),
        ticketQueryKey
      );
    } catch (error) {
      const apiError = error as APIError;
      dialogContext.setSnackbar({
        open: true,
        snackbarMessage: apiError.message
      });
    }
  };

  /**
   * Opens the confirmation dialog for approving or denying a data release.
   * The dialog callback is the only place that calls the decision handler so accidental button clicks do not persist.
   *
   * @param {TicketDownloadVersion} downloadVersion Download version receiving the decision.
   * @param {Exclude<DownloadVersionDecision, 'pending'>} nextDecision Decision that will be persisted if confirmed.
   * @returns {void}
   */
  const handleConfirmDownloadVersionDecisionUpdate = (
    downloadVersion: TicketDownloadVersion,
    nextDecision: Exclude<DownloadVersionDecision, 'pending'>
  ): void => {
    const isApproval = nextDecision === 'approved';

    openConfirmationDialog({
      dialogTitle: isApproval ? 'Confirm Approval' : 'Confirm Denial',
      dialogText: isApproval
        ? 'Are you sure you want to approve this data release?'
        : 'Are you sure you want to deny this data release?',
      yesButtonLabel: isApproval ? 'Approve' : 'Deny',
      onConfirm: async () => {
        await handleDownloadVersionDecisionUpdate(downloadVersion, nextDecision);
      }
    });
  };

  /**
   * Opens the confirmation dialog for clearing an approved or denied data release decision.
   * Confirming writes the `pending` decision, which returns the release to awaiting a decision.
   *
   * @param {TicketDownloadVersion} downloadVersion Download version whose decision should be reset.
   * @returns {void}
   */
  const handleConfirmDownloadVersionDecisionReset = (downloadVersion: TicketDownloadVersion): void => {
    openConfirmationDialog({
      dialogTitle: 'Reset Decision',
      dialogText: 'Are you sure you want to reset this data release decision to pending?',
      yesButtonLabel: 'Reset',
      onConfirm: async () => {
        await handleDownloadVersionDecisionUpdate(downloadVersion, 'pending');
      }
    });
  };

  return {
    handleConfirmDownloadVersionDecisionUpdate,
    handleConfirmDownloadVersionDecisionReset
  };
};
