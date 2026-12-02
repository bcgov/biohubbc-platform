import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import {
  DOWNLOAD_VERSION_DECISION_BUTTON_COLORS,
  DOWNLOAD_VERSION_DECISION_CHIP_COLORS,
  DOWNLOAD_VERSION_DECISION_LABELS
} from 'constants/download';
import { ITicketDataReleaseDecisionRowProps } from './TicketTimelineDataReleaseItem.interface';

/**
 * Displays the data release decision actions, or the decision made, which resets to pending when selected.
 * A viewer who cannot decide sees the decision alone.
 *
 * @param {ITicketDataReleaseDecisionRowProps} props
 * @return {*}
 */
export const TicketDataReleaseDecisionRow = (props: ITicketDataReleaseDecisionRowProps) => {
  const { downloadVersion, canDecide, onApprove, onDeny, onResetDecision } = props;

  if (!canDecide) {
    return (
      <Box sx={{ display: 'flex', px: 2, pt: 2, borderTop: 1, borderColor: 'divider' }}>
        <Chip
          label={DOWNLOAD_VERSION_DECISION_LABELS[downloadVersion.decision]}
          size="small"
          color={DOWNLOAD_VERSION_DECISION_CHIP_COLORS[downloadVersion.decision]}
        />
      </Box>
    );
  }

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
          <Button size="small" color="success" variant="contained" onClick={() => onApprove(downloadVersion)}>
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
