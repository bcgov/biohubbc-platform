import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';

export interface ITicketTimelineDataReleaseItemProps {
  downloadVersion: TicketDownloadVersion;
  dateLabel: string;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}

export interface ITicketDataReleaseDecisionRowProps {
  downloadVersion: TicketDownloadVersion;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}
