const SUBJECT_PREFIX = 'Scheduled download release: ';

/** The length of the `ticket.subject` column. */
const SUBJECT_MAX_LENGTH = 100;

const DATA_REQUEST_RELEASE_NOTE =
  "This download belongs to a data request: the release holds everything the request selects, including secured features the requester has not been granted. Approving it releases that data to the request's recipients.";

/**
 * The download, its schedule and the time of one scheduled run.
 */
export interface ScheduledReleaseRun {
  downloadName: string;
  downloadId: string;
  cronExpression: string;
  timezone: string;
  runDate: Date;
  /** Whether the download belongs to a data request, so its release is built with no access filter. */
  isDataRequestDownload: boolean;
}

/**
 * The subject and description of the ticket a scheduled run opens for its release.
 */
export interface ScheduledReleaseTicketText {
  subject: string;
  description: string;
}

/**
 * Generates the subject and description of the ticket a scheduled download run opens for its release.
 *
 * The subject names the download and the run (its date and time, in UTC), with the name cut so the
 * subject fits the ticket's subject column: two runs of one download have different subjects. The
 * description carries the full name, the download ID, the schedule and the time of the run. For
 * a data request's download it also tells the reviewer that the release is not limited to what the
 * requester can already access, because approving it is what grants that data.
 *
 * @param {ScheduledReleaseRun} run - The download, its schedule and the time of the run.
 * @returns {ScheduledReleaseTicketText} The ticket's subject and description.
 */
export const _generateScheduledReleaseTicketText = (run: ScheduledReleaseRun): ScheduledReleaseTicketText => {
  const description = `Scheduled release of download "${run.downloadName}" (${run.downloadId}). Schedule: ${
    run.cronExpression
  } (${run.timezone}). Run: ${run.runDate.toISOString()}.`;

  // The run's time to the minute, e.g. " (2026-12-09 10:00 UTC)".
  const subjectRun = ` (${run.runDate.toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
  const subjectName = run.downloadName.slice(0, SUBJECT_MAX_LENGTH - SUBJECT_PREFIX.length - subjectRun.length);

  return {
    subject: `${SUBJECT_PREFIX}${subjectName}${subjectRun}`,
    description: run.isDataRequestDownload ? `${description} ${DATA_REQUEST_RELEASE_NOTE}` : description
  };
};
