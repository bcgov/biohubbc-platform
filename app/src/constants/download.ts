import { ChipProps } from '@mui/material';
import {
  type DownloadRecord,
  type DownloadStatus,
  type DownloadVersionDecision
} from 'interfaces/useDownloadApi.interface';
import { type DownloadExportStatus } from 'interfaces/useDownloadExportApi.interface';

/** Base route of the open download pages, where an anonymous download's UUID is the credential. */
export const DOWNLOAD_BASE_PATH = '/download';

/** Base route of the Portal download pages, for downloads shared with the user's teams. */
export const PORTAL_DOWNLOAD_BASE_PATH = '/portal/download';

/** Time between checks of a download version or export that is still being built. */
export const DOWNLOAD_BUILD_POLL_INTERVAL_MS = 5000;

/** How long a download version or export that is still being built keeps being checked before the checks stop. */
export const DOWNLOAD_BUILD_POLL_TIMEOUT_MS = 30000;

type DownloadStatusChipProps = { color: ChipProps['color']; label: string };

export const DOWNLOAD_STATUS_CHIP_PROPS: Record<DownloadRecord['download_status'], DownloadStatusChipProps> = {
  pending: { color: 'default', label: 'Pending' },
  processing: { color: 'info', label: 'Processing' },
  ready: { color: 'success', label: 'Ready' },
  downloaded: { color: 'success', label: 'Downloaded' },
  failed: { color: 'error', label: 'Failed' }
};

/**
 * Status-to-body-copy mapping shown beside the download status chip on the
 * download page. `pending` and `processing` share copy because the
 * distinction is internal to the worker; `ready` and `downloaded` share copy
 * because both mean the parquet is available.
 */
export const DOWNLOAD_STATUS_BODY_COPY: Record<DownloadRecord['download_status'], string> = {
  pending: 'Preparing your download…',
  processing: 'Preparing your download…',
  ready: 'Your download is ready.',
  downloaded: 'Your download is ready.',
  failed: 'This download failed. Please try again from search.'
};

export const DOWNLOAD_TABLE_STATUS_CHIP_COLORS: Record<
  DownloadStatus | DownloadExportStatus,
  DownloadStatusChipProps['color']
> = {
  pending: 'warning',
  processing: 'info',
  ready: 'success',
  downloaded: 'default',
  failed: 'error'
};

export const DOWNLOAD_VERSION_DECISION_LABELS: Record<DownloadVersionDecision, string> = {
  pending: 'Pending review',
  approved: 'Approved',
  denied: 'Denied',
  revoked: 'Revoked'
};

export const DOWNLOAD_VERSION_DECISION_BUTTON_COLORS: Record<DownloadVersionDecision, 'primary' | 'success' | 'error'> =
  {
    pending: 'primary',
    approved: 'success',
    denied: 'error',
    revoked: 'error'
  };

export const DOWNLOAD_VERSION_DECISION_CHIP_COLORS: Record<DownloadVersionDecision, ChipProps['color']> = {
  pending: 'default',
  approved: 'success',
  denied: 'error',
  revoked: 'error'
};
