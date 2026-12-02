import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ITicketExtended, TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { render } from 'test-helpers/test-utils';
import { TicketTimelineItems } from './TicketTimelineItems';

const ticketId = '33333333-3333-4333-8333-333333333333';

const downloadVersion: TicketDownloadVersion = {
  download_version_id: '22222222-2222-4222-8222-222222222222',
  download_id: '11111111-1111-4111-8111-111111111111',
  name: 'Caribou telemetry release',
  status: 'ready',
  decision: 'pending',
  create_date: '2026-11-20T12:00:00.000Z',
  feature_type_counts: [{ feature_type_name: 'Animal', feature_count: 12 }]
};

const ticket: ITicketExtended = {
  ticket_id: ticketId,
  ticket_slug: 'TICKET-1',
  subject: 'Release caribou telemetry',
  description: null,
  team_id: '44444444-4444-4444-8444-444444444444',
  create_date: '2026-11-19T12:00:00.000Z',
  priority: 'medium',
  status: 'open',
  statuses: [
    {
      ticket_status_id: '55555555-5555-4555-8555-555555555555',
      ticket_id: ticketId,
      user_identifier: 'sarah@example.com',
      create_date: '2026-11-19T12:00:00.000Z',
      status: 'open'
    }
  ],
  comments: [],
  references: [],
  data_requests: [],
  submission_uploads: [],
  download_versions: [downloadVersion],
  ticket_system_users: []
};

const baseProps = {
  ticket,
  updatingDataRequestId: null,
  onArtifactLinkClick: vi.fn(),
  onEditComment: vi.fn(),
  onDeleteComment: vi.fn(),
  onViewRequest: vi.fn(),
  onConfirmDataRequestStatusUpdate: vi.fn(),
  onConfirmResetToReviewed: vi.fn(),
  canViewSubmissionUploadStatusHistory: false,
  onCreateSubmissionUploadReview: vi.fn(),
  onOpenSubmissionUploadReview: vi.fn(),
  onConfirmSubmissionUploadDecisionUpdate: vi.fn(),
  onConfirmSubmissionUploadDecisionReset: vi.fn(),
  canDecideDataReleases: true,
  onConfirmDownloadVersionDecisionUpdate: vi.fn(),
  onConfirmDownloadVersionDecisionReset: vi.fn()
};

describe('TicketTimelineItems', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders no Data Release card for a ticket the server sent no releases for', () => {
    render(<TicketTimelineItems {...baseProps} ticket={{ ...ticket, download_versions: [] }} />, {
      wrapper: MemoryRouter
    });

    // The rest of the timeline still renders.
    expect(screen.getByText('sarah@example.com opened the ticket')).toBeVisible();
    expect(screen.queryByText('Data Release')).not.toBeInTheDocument();
    expect(screen.queryByText('Caribou telemetry release')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('renders a Data Release card per version the server sent, and passes on its decision', async () => {
    const user = userEvent.setup();
    const secondVersion = { ...downloadVersion, download_version_id: '66666666-6666-4666-8666-666666666666' };
    render(
      <TicketTimelineItems
        {...baseProps}
        ticket={{ ...ticket, download_versions: [downloadVersion, { ...secondVersion, decision: 'denied' }] }}
      />,
      { wrapper: MemoryRouter }
    );

    expect(screen.getAllByText('Data Release')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(baseProps.onConfirmDownloadVersionDecisionUpdate).toHaveBeenCalledWith(downloadVersion, 'approved');

    await user.click(screen.getByRole('button', { name: 'Deny' }));
    expect(baseProps.onConfirmDownloadVersionDecisionUpdate).toHaveBeenCalledWith(downloadVersion, 'denied');

    await user.click(screen.getByRole('button', { name: 'Denied' }));
    expect(baseProps.onConfirmDownloadVersionDecisionReset).toHaveBeenCalledWith({
      ...secondVersion,
      decision: 'denied'
    });
  });
});
