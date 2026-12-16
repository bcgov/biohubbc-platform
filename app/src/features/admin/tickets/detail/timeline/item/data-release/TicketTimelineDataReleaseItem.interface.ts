import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';

export interface ITicketTimelineDataReleaseItemProps {
  downloadVersion: TicketDownloadVersion;
  /** Whether this is the newest release of its download. */
  isNewestRelease: boolean;
  /** Whether a data request on this ticket has the release's download; false on a scheduled run's ticket. */
  hasDataRequestOnTicket: boolean;
  dateLabel: string;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}

export interface ITicketDataReleaseDecisionRowProps {
  downloadVersion: TicketDownloadVersion;
  /** Whether this is the newest release of its download: an older one has already been replaced. */
  isNewestRelease: boolean;
  /** Whether a data request on this ticket has the release's download; false on a scheduled run's ticket. */
  hasDataRequestOnTicket: boolean;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}
