import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';

export interface ITicketTimelineDataReleaseItemProps {
  downloadVersion: TicketDownloadVersion;
  /** Whether this is the newest release of its download. */
  isNewestRelease: boolean;
  dateLabel: string;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}

export interface ITicketDataReleaseDecisionRowProps {
  downloadVersion: TicketDownloadVersion;
  /** Whether this is the newest release of its download: only that one is replaced by approving the request again. */
  isNewestRelease: boolean;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}
