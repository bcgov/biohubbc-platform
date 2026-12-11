import Button from '@mui/material/Button';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { DOWNLOAD_BASE_PATH } from 'constants/download';
import { POLICY_STATUS_LABELS } from 'constants/policy';
import { SYSTEM_ROLE } from 'constants/roles';
import { useApi } from 'hooks/useApi';
import { useAuthStateContext } from 'hooks/useAuthStateContext';
import { useDialogContext } from 'hooks/useContext';
import { DataRequestListItem, UpdateDataRequestStatusRequest } from 'interfaces/useDataRequestApi.interface';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { Link as RouterLink } from 'react-router-dom';
import { hasAtLeastOneValidValue } from 'utils/authUtils';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';

interface AdminDataRequestDecisionActionsProps {
  dataRequest: DataRequestListItem;
}

/**
 * Decision actions in the header of the administrative data request page, matching the ticket timeline's data request
 * card. A request is reviewed before it is approved: a requested one offers Mark Reviewed and Deny, a reviewed one
 * Approve and Deny. A decided request shows its decision as a single button, which moves it back to reviewed. Every
 * change is confirmed first, and is made through the data request's own status route.
 *
 * Approving a reviewed request stages a data release on its ticket. An approved request with a release also offers
 * View Release, which opens the newest version of the request's download. Only a system administrator is offered it:
 * the newest version may not be approved yet, and no one else can open a version that is not approved.
 *
 * Only a system administrator can change the status, so the status buttons are disabled for anyone else the page
 * admits.
 *
 * @param {AdminDataRequestDecisionActionsProps} props The data request to decide.
 * @returns {JSX.Element} The buttons for the request's status.
 */
export const AdminDataRequestDecisionActions = ({ dataRequest }: AdminDataRequestDecisionActionsProps) => {
  const biohubApi = useApi();
  const queryClient = useQueryClient();
  const dialogContext = useDialogContext();
  const authStateContext = useAuthStateContext();
  const isSystemAdministrator = hasAtLeastOneValidValue(
    [SYSTEM_ROLE.SYSTEM_ADMIN],
    authStateContext.biohubUserWrapper.roleNames
  );

  const statusMutation = useMutation({
    mutationFn: (status: UpdateDataRequestStatusRequest['status']) =>
      biohubApi.dataRequest.updateDataRequestStatus(dataRequest.data_request_id, { status }),
    // The status is changed through the data request's status route. It is shown on this page, the data requests and
    // policies lists, and the ticket. An approval also stages a release on the ticket, under the request's download.
    onSuccess: () => refreshChangedQueries(queryClient, changedQueryKeys.dataRequest(dataRequest.ticket_id)),
    onError: (error) => dialogContext.setSnackbar({ open: true, snackbarMessage: error.message })
  });

  /**
   * Asks for confirmation, then changes the decision.
   *
   * @param {UpdateDataRequestStatusRequest['status']} status The status to move the request to.
   * @param {string} dialogTitle Title of the confirmation dialog.
   * @param {string} dialogText Question the confirmation dialog asks.
   * @param {string} yesButtonLabel Label of the confirming button.
   * @returns {void}
   */
  const confirmStatusChange = (
    status: UpdateDataRequestStatusRequest['status'],
    dialogTitle: string,
    dialogText: string,
    yesButtonLabel: string
  ) => {
    const closeDialog = () => dialogContext.setYesNoDialog({ open: false });

    dialogContext.setYesNoDialog({
      open: true,
      dialogTitle,
      dialogText,
      yesButtonLabel,
      noButtonLabel: 'Cancel',
      onClose: closeDialog,
      onNo: closeDialog,
      onYes: () => {
        closeDialog();
        statusMutation.mutate(status);
      }
    });
  };

  const isDecided = dataRequest.status === PolicyStatus.APPROVED || dataRequest.status === PolicyStatus.DENIED;

  if (isDecided) {
    const decisionLabel = POLICY_STATUS_LABELS[dataRequest.status];

    return (
      <>
        {isSystemAdministrator &&
        dataRequest.status === PolicyStatus.APPROVED &&
        dataRequest.latest_download_version_id !== null ? (
          <Button
            component={RouterLink}
            to={`${DOWNLOAD_BASE_PATH}/${dataRequest.download_id}/version/${dataRequest.latest_download_version_id}`}
            size="small"
            variant="outlined"
            data-testid="data-request-release-link">
            View Release
          </Button>
        ) : null}
        <Button
          size="small"
          variant="contained"
          color={dataRequest.status === PolicyStatus.APPROVED ? 'success' : 'error'}
          disabled={!isSystemAdministrator || statusMutation.isPending}
          data-testid="data-request-decision-button"
          onClick={() =>
            confirmStatusChange(
              PolicyStatus.REVIEWED,
              `Reset ${decisionLabel} to Reviewed`,
              `Are you sure you want to change this status from ${decisionLabel} back to Reviewed? Its data releases keep their decisions, so an approved release stays downloadable.`,
              'Yes'
            )
          }>
          {decisionLabel}
        </Button>
      </>
    );
  }

  return (
    <>
      {dataRequest.status === PolicyStatus.REQUESTED ? (
        <Button
          size="small"
          variant="contained"
          disabled={!isSystemAdministrator || statusMutation.isPending}
          onClick={() =>
            confirmStatusChange(
              PolicyStatus.REVIEWED,
              'Mark as Reviewed',
              'Are you sure you want to mark this data request as reviewed?',
              'Mark Reviewed'
            )
          }>
          Mark Reviewed
        </Button>
      ) : (
        <Button
          size="small"
          variant="contained"
          color="success"
          disabled={!isSystemAdministrator || statusMutation.isPending}
          onClick={() =>
            confirmStatusChange(
              PolicyStatus.APPROVED,
              'Confirm Approval',
              'Are you sure you want to approve this data request?',
              'Approve'
            )
          }>
          Approve
        </Button>
      )}
      <Button
        size="small"
        variant="contained"
        color="error"
        disabled={!isSystemAdministrator || statusMutation.isPending}
        onClick={() =>
          confirmStatusChange(
            PolicyStatus.DENIED,
            'Confirm Denial',
            'Are you sure you want to deny this data request?',
            'Deny'
          )
        }>
        Deny
      </Button>
    </>
  );
};
