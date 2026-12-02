import { Button, Stack, Typography } from '@mui/material';
import { ComponentSwitch } from 'components/switch/ComponentSwitch';
import { DOWNLOAD_BASE_PATH } from 'constants/download';
import { DataRequestResponse } from 'interfaces/useDataRequestApi.interface';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { Link as RouterLink } from 'react-router-dom';
import { TicketTimelineItem } from '../layout/TicketTimelineItem';

interface ITicketTimelineDataRequestItemProps {
  dataRequest: DataRequestResponse;
  dateLabel: string;
  isUpdating: boolean;
  /**
   * The data release to link an approved request to: the newest version of the request's download that the viewer can
   * open. Null or omitted when there is none.
   */
  release?: { download_id: string; download_version_id: string } | null;
  onViewRequest: (dataRequestId: string) => void;
  onApprove: (dataRequestId: string) => void;
  onDeny: (dataRequestId: string) => void;
  onResetToReviewed: (dataRequestId: string) => void;
}

/**
 * Ticket timeline event card for data requests.
 *
 * An approved request that is given a release also offers View Release, which opens that download version's page.
 *
 * @param {ITicketTimelineDataRequestItemProps} props
 * @return {*}
 */
export const TicketTimelineDataRequestItem = (props: ITicketTimelineDataRequestItemProps) => {
  const { dataRequest, dateLabel, isUpdating, release, onViewRequest, onApprove, onDeny, onResetToReviewed } = props;
  const requestStatus = dataRequest.status;
  const finalizedLabel = `${requestStatus.charAt(0).toUpperCase()}${requestStatus.slice(1)}`;
  const finalizedButtonColor = requestStatus === PolicyStatus.APPROVED ? 'success' : 'error';
  const finalizedActions = (
    <>
      <Button
        size="small"
        color="primary"
        variant="outlined"
        onClick={() => onViewRequest(dataRequest.data_request_id)}
        disabled={isUpdating}>
        View Request
      </Button>
      {requestStatus === PolicyStatus.APPROVED && release ? (
        <Button
          component={RouterLink}
          to={`${DOWNLOAD_BASE_PATH}/${release.download_id}/version/${release.download_version_id}`}
          size="small"
          variant="outlined"
          data-testid="data-request-release-link">
          View Release
        </Button>
      ) : null}
      <Button
        size="small"
        color={finalizedButtonColor}
        variant="contained"
        onClick={() => onResetToReviewed(dataRequest.data_request_id)}
        disabled={isUpdating}>
        {finalizedLabel}
      </Button>
    </>
  );

  return (
    <TicketTimelineItem
      title="Data Request"
      dateLabel={dateLabel}
      actions={
        <Stack direction="row" spacing={1}>
          <ComponentSwitch<PolicyStatus>
            switch={requestStatus}
            components={{
              [PolicyStatus.REQUESTED]: (
                <Button
                  size="small"
                  color="primary"
                  variant="contained"
                  onClick={() => onViewRequest(dataRequest.data_request_id)}
                  disabled={isUpdating}>
                  Review Request
                </Button>
              ),
              [PolicyStatus.REVIEWED]: (
                <>
                  <Button
                    size="small"
                    color="primary"
                    variant="outlined"
                    onClick={() => onViewRequest(dataRequest.data_request_id)}
                    disabled={isUpdating}>
                    View Request
                  </Button>
                  <Button
                    size="small"
                    color="success"
                    variant="contained"
                    onClick={() => onApprove(dataRequest.data_request_id)}
                    disabled={isUpdating}>
                    Approve
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    variant="contained"
                    onClick={() => onDeny(dataRequest.data_request_id)}
                    disabled={isUpdating}>
                    Deny
                  </Button>
                </>
              ),
              [PolicyStatus.APPROVED]: finalizedActions,
              [PolicyStatus.DENIED]: finalizedActions
            }}
          />
        </Stack>
      }>
      <Typography variant="body2">{dataRequest.reason}</Typography>
    </TicketTimelineItem>
  );
};
