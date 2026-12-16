import { mdiArrowTopRight } from '@mdi/js';
import Icon from '@mdi/react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { DOWNLOAD_BASE_PATH, DOWNLOAD_STATUS_CHIP_PROPS } from 'constants/download';
import { Link as RouterLink } from 'react-router-dom';
import { getFeatureTypeDisplayLabel } from 'utils/feature-type';
import { TicketTimelineItem } from '../layout/TicketTimelineItem';
import { TicketDataReleaseDecisionRow } from './TicketDataReleaseDecisionRow';
import { ITicketTimelineDataReleaseItemProps } from './TicketTimelineDataReleaseItem.interface';

/**
 * Ticket timeline event card for a data release: a download version linked to the ticket, which a system
 * administrator approves or denies before its users can reach it.
 *
 * Shows the download's name as a link to the version, the feature count of each feature type the build has written,
 * the version's build status, and the decision row.
 *
 * @param {ITicketTimelineDataReleaseItemProps} props - Component props.
 * @returns {JSX.Element} Ticket timeline item for a data release.
 */
export const TicketTimelineDataReleaseItem = (props: ITicketTimelineDataReleaseItemProps) => {
  const { downloadVersion, isNewestRelease, hasDataRequestOnTicket, dateLabel, onApprove, onDeny, onResetDecision } =
    props;
  const statusChipProps = DOWNLOAD_STATUS_CHIP_PROPS[downloadVersion.status];

  return (
    <TicketTimelineItem title="Data Release" dateLabel={dateLabel}>
      <Box sx={{ mx: -2, my: -2 }}>
        <Box sx={{ px: 2, py: 1.5 }}>
          <Typography component="h3" fontWeight={700} sx={{ overflowWrap: 'anywhere' }}>
            <Link
              component={RouterLink}
              to={`${DOWNLOAD_BASE_PATH}/${downloadVersion.download_id}/version/${downloadVersion.download_version_id}`}
              underline="always"
              sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.5,
                textDecoration: 'underline dashed',
                textUnderlineOffset: '5px',
                '&:hover': { textDecoration: 'underline dashed' }
              }}>
              {downloadVersion.name}
              <Icon path={mdiArrowTopRight} size={0.7} style={{ flexShrink: 0 }} />
            </Link>
          </Typography>
          {downloadVersion.status === 'ready' && downloadVersion.feature_type_counts.length > 0 && (
            <>
              <Divider sx={{ my: 2 }} />
              {downloadVersion.feature_type_counts.map((featureTypeCount) => (
                <Typography key={featureTypeCount.feature_type_name} color="text.secondary" variant="body2">
                  {`${getFeatureTypeDisplayLabel(featureTypeCount.feature_type_name)}: ${featureTypeCount.feature_count} ${
                    featureTypeCount.feature_count === 1 ? 'feature' : 'features'
                  }`}
                </Typography>
              ))}
            </>
          )}
        </Box>

        <Box sx={{ display: 'flex', px: 2, py: 1.5, borderTop: 1, borderColor: 'divider', bgcolor: 'grey.50' }}>
          <Chip label={statusChipProps.label} size="small" color={statusChipProps.color} />
        </Box>

        <TicketDataReleaseDecisionRow
          downloadVersion={downloadVersion}
          isNewestRelease={isNewestRelease}
          hasDataRequestOnTicket={hasDataRequestOnTicket}
          onApprove={onApprove}
          onDeny={onDeny}
          onResetDecision={onResetDecision}
        />
      </Box>
    </TicketTimelineItem>
  );
};
