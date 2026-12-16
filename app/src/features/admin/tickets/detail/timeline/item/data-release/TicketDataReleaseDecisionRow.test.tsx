import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';
import { render } from 'test-helpers/test-utils';
import { TicketDataReleaseDecisionRow } from './TicketDataReleaseDecisionRow';

const downloadVersion: TicketDownloadVersion = {
  download_version_id: '22222222-2222-4222-8222-222222222222',
  download_id: '11111111-1111-4111-8111-111111111111',
  name: 'Caribou telemetry release',
  status: 'ready',
  decision: 'pending',
  create_date: '2026-11-20T12:00:00.000Z',
  feature_type_counts: []
};

const baseProps = {
  isNewestRelease: true,
  hasDataRequestOnTicket: true,
  onApprove: vi.fn(),
  onDeny: vi.fn(),
  onResetDecision: vi.fn()
};

describe('TicketDataReleaseDecisionRow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['pending', 'processing', 'failed'] as const)(
    'disables Approve and keeps Deny for a release whose build is %s',
    async (status) => {
      const user = userEvent.setup();
      render(<TicketDataReleaseDecisionRow {...baseProps} downloadVersion={{ ...downloadVersion, status }} />);

      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      await user.click(screen.getByRole('button', { name: 'Deny' }));
      expect(baseProps.onDeny).toHaveBeenCalledTimes(1);
      expect(baseProps.onApprove).not.toHaveBeenCalled();
    }
  );

  it('tells the admin how to recover a release whose build failed, and nothing for one still building', () => {
    const { rerender } = render(
      <TicketDataReleaseDecisionRow {...baseProps} downloadVersion={{ ...downloadVersion, status: 'failed' }} />
    );
    expect(
      screen.getByText(
        'Build failed. Reset the data request to Reviewed and approve it again. Deny this release to close the ticket.'
      )
    ).toBeVisible();

    rerender(
      <TicketDataReleaseDecisionRow {...baseProps} downloadVersion={{ ...downloadVersion, status: 'processing' }} />
    );
    expect(screen.queryByText(/Build failed/)).not.toBeInTheDocument();
  });

  it('tells the admin the next scheduled run replaces a failed release whose ticket has no data request', () => {
    render(
      <TicketDataReleaseDecisionRow
        {...baseProps}
        hasDataRequestOnTicket={false}
        downloadVersion={{ ...downloadVersion, status: 'failed' }}
      />
    );

    expect(
      screen.getByText(
        'Build failed. The next scheduled run, if any, will create a new release on its own ticket. Deny this release to close the ticket.'
      )
    ).toBeVisible();
    expect(screen.queryByText(/Reset the data request/)).not.toBeInTheDocument();
  });

  it('says only to deny a failed release that a newer release has replaced', () => {
    render(
      <TicketDataReleaseDecisionRow
        {...baseProps}
        isNewestRelease={false}
        downloadVersion={{ ...downloadVersion, status: 'failed' }}
      />
    );

    expect(screen.getByText('Build failed. Deny this release to close the ticket.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('offers Approve and Deny for a pending release and reports which was selected', async () => {
    const user = userEvent.setup();
    render(<TicketDataReleaseDecisionRow {...baseProps} downloadVersion={downloadVersion} />);

    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(baseProps.onApprove).toHaveBeenCalledWith(downloadVersion);
    expect(baseProps.onDeny).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Deny' }));
    expect(baseProps.onDeny).toHaveBeenCalledWith(downloadVersion);
    expect(baseProps.onResetDecision).not.toHaveBeenCalled();
  });

  it.each([
    ['approved', 'Approved', 'MuiButton-colorSuccess'],
    ['denied', 'Denied', 'MuiButton-colorError'],
    ['revoked', 'Revoked', 'MuiButton-colorError']
  ] as const)('shows a %s release as one button that resets the decision', async (decision, label, colorClass) => {
    const user = userEvent.setup();
    const decided = { ...downloadVersion, decision };
    render(<TicketDataReleaseDecisionRow {...baseProps} downloadVersion={decided} />);

    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    const decisionButton = screen.getByRole('button', { name: label });
    expect(decisionButton).toHaveClass(colorClass);

    await user.click(decisionButton);
    expect(baseProps.onResetDecision).toHaveBeenCalledWith(decided);
    expect(baseProps.onApprove).not.toHaveBeenCalled();
    expect(baseProps.onDeny).not.toHaveBeenCalled();
  });
});
