import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import { DOWNLOAD_VERSION_DECISION_BUTTON_COLORS, DOWNLOAD_VERSION_DECISION_LABELS } from 'constants/download';
import { ITicketDataReleaseDecisionRowProps } from './TicketTimelineDataReleaseItem.interface';

/**
 * Displays the data release decision actions, or the decision made, which resets to pending when selected. Approve
 * is disabled until the release is built.
 *
 * @param {ITicketDataReleaseDecisionRowProps} props
 * @return {*}
 */
export const TicketDataReleaseDecisionRow = (props: ITicketDataReleaseDecisionRowProps) => {
  const { downloadVersion, onApprove, onDeny, onResetDecision } = props;
  // A release is approved only once it is built: until then its contents are not fixed, and the API refuses it.
  const isBuilt = downloadVersion.status === 'ready' || downloadVersion.status === 'downloaded';

  return (
    <Box
      sx={{
        px: 2,
        pt: 2,
        borderTop: 1,
        borderColor: 'divider'
      }}>
      {downloadVersion.decision === 'pending' ? (
        <Stack direction="row" spacing={1}>
          <Button
            size="small"
            color="success"
            variant="contained"
            disabled={!isBuilt}
            onClick={() => onApprove(downloadVersion)}>
            Approve
          </Button>
          <Button size="small" color="error" variant="contained" onClick={() => onDeny(downloadVersion)}>
            Deny
          </Button>
        </Stack>
      ) : (
        <Button
          size="small"
          variant="contained"
          color={DOWNLOAD_VERSION_DECISION_BUTTON_COLORS[downloadVersion.decision]}
          onClick={() => onResetDecision(downloadVersion)}>
          {DOWNLOAD_VERSION_DECISION_LABELS[downloadVersion.decision]}
        </Button>
      )}
    </Box>
  );
};
