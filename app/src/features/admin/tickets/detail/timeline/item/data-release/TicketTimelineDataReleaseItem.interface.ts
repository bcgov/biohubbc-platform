import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';

export interface ITicketTimelineDataReleaseItemProps {
  downloadVersion: TicketDownloadVersion;
  dateLabel: string;
  /** Whether the viewer can decide the release and open a version that is not approved. */
  canDecide: boolean;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}

export interface ITicketDataReleaseDecisionRowProps {
  downloadVersion: TicketDownloadVersion;
  /** Whether the viewer can decide the release; every other viewer sees the decision alone. */
  canDecide: boolean;
  onApprove: (downloadVersion: TicketDownloadVersion) => void;
  onDeny: (downloadVersion: TicketDownloadVersion) => void;
  onResetDecision: (downloadVersion: TicketDownloadVersion) => void;
}
