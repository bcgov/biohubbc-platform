import { expect } from 'chai';
import { describe } from 'mocha';
import { _generateScheduledReleaseTicketText } from './scheduled-release';

describe('scheduled-release', () => {
  describe('_generateScheduledReleaseTicketText', () => {
    const run = {
      downloadName: 'Moose surveys',
      downloadId: 'aaaa0000-0000-0000-0000-000000000001',
      cronExpression: '0 2 * * *',
      timezone: 'America/Vancouver',
      runDate: new Date('2026-12-09T10:00:00.000Z'),
      isDataRequestDownload: false
    };

    it('names the download and the run in the subject', () => {
      expect(_generateScheduledReleaseTicketText(run).subject).to.equal(
        'Scheduled download release: Moose surveys (2026-12-09 10:00 UTC)'
      );
    });

    it('gives two runs of one download different subjects', () => {
      const later = { ...run, runDate: new Date('2026-12-09T11:00:00.000Z') };

      expect(_generateScheduledReleaseTicketText(later).subject).to.not.equal(
        _generateScheduledReleaseTicketText(run).subject
      );
    });

    it('names the download, the schedule and the run in the description', () => {
      expect(_generateScheduledReleaseTicketText(run).description).to.equal(
        'Scheduled release of download "Moose surveys" (aaaa0000-0000-0000-0000-000000000001). Schedule: 0 2 * * * (America/Vancouver). Run: 2026-12-09T10:00:00.000Z.'
      );
    });

    it("tells the reviewer of a data request download that the release is not limited to the requester's access", () => {
      const { description } = _generateScheduledReleaseTicketText({ ...run, isDataRequestDownload: true });

      expect(description).to.equal(
        'Scheduled release of download "Moose surveys" (aaaa0000-0000-0000-0000-000000000001). Schedule: 0 2 * * * (America/Vancouver). Run: 2026-12-09T10:00:00.000Z. This download belongs to a data request: the release holds everything the request selects, including secured features the requester has not been granted. Approving it releases that data to the request\'s recipients.'
      );
    });

    it('cuts a long name so the subject is 100 characters with the run kept, and keeps the full name in the description', () => {
      const downloadName = 'n'.repeat(100);

      const { subject, description } = _generateScheduledReleaseTicketText({ ...run, downloadName });

      expect(subject).to.equal(`Scheduled download release: ${'n'.repeat(49)} (2026-12-09 10:00 UTC)`);
      expect(subject).to.have.length(100);
      expect(description).to.include(`"${downloadName}"`);
    });
  });
});
