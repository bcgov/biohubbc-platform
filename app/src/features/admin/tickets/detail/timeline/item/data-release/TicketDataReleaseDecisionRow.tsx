import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { DOWNLOAD_VERSION_DECISION_BUTTON_COLORS, DOWNLOAD_VERSION_DECISION_LABELS } from 'constants/download';
import { ITicketDataReleaseDecisionRowProps } from './TicketTimelineDataReleaseItem.interface';

/**
 * Displays the data release decision actions, or the decision made, which resets to pending when selected. Approve
 * is disabled until the release is built. A failed build says how to replace it, on the newest release only: an older
 * one has already been replaced.
 *
 * @param {ITicketDataReleaseDecisionRowProps} props
 * @return {*}
 */
export const TicketDataReleaseDecisionRow = (props: ITicketDataReleaseDecisionRowProps) => {
  const { downloadVersion, isNewestRelease, onApprove, onDeny, onResetDecision } = props;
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
        <Stack direction="row" spacing={1} alignItems="center">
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
          {downloadVersion.status === 'failed' && isNewestRelease && (
            <Typography variant="body2" color="text.secondary">
              Build failed. Reset the data request to Reviewed and approve it again.
            </Typography>
          )}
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
