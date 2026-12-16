import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataRequestResponse } from 'interfaces/useDataRequestApi.interface';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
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

  it('shows the failed-build recovery hint on the newest release of a download only', () => {
    const olderFailed = { ...downloadVersion, status: 'failed' as const };
    const newerFailed = {
      ...olderFailed,
      download_version_id: '66666666-6666-4666-8666-666666666666',
      create_date: '2026-11-21T12:00:00.000Z'
    };
    render(
      <TicketTimelineItems {...baseProps} ticket={{ ...ticket, download_versions: [olderFailed, newerFailed] }} />,
      {
        wrapper: MemoryRouter
      }
    );

    expect(screen.getAllByText('Data Release')).toHaveLength(2);
    expect(screen.getAllByText(/^Build failed\./)).toHaveLength(2);
    expect(screen.getAllByText(/will create a new release/)).toHaveLength(1);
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

describe('AC9 — release link, timeline', () => {
  const requestDownloadId = '77777777-7777-4777-8777-777777777777';
  const olderVersionId = '88888888-8888-4888-8888-888888888888';
  const newerVersionId = '99999999-9999-4999-8999-999999999999';

  const approvedRequest: DataRequestResponse = {
    data_request_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    reason: 'Need caribou telemetry for a habitat study',
    team_id: '44444444-4444-4444-8444-444444444444',
    requested_by: 1,
    ticket_id: ticketId,
    download_id: requestDownloadId,
    policy_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    status: PolicyStatus.APPROVED,
    create_date: '2026-11-19T13:00:00.000Z'
  };

  // Oldest first, as the server sends them: an approved release, then a newer one still pending.
  const requestVersions: TicketDownloadVersion[] = [
    {
      ...downloadVersion,
      download_id: requestDownloadId,
      download_version_id: olderVersionId,
      decision: 'approved',
      create_date: '2026-11-20T12:00:00.000Z'
    },
    {
      ...downloadVersion,
      download_id: requestDownloadId,
      download_version_id: newerVersionId,
      decision: 'pending',
      create_date: '2026-11-21T12:00:00.000Z'
    }
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("words the failed-build hint by whether the release's download belongs to a data request on the ticket", () => {
    const failed = { ...requestVersions[1], status: 'failed' as const };

    const { unmount } = render(
      <TicketTimelineItems
        {...baseProps}
        ticket={{ ...ticket, data_requests: [approvedRequest], download_versions: [failed] }}
      />,
      { wrapper: MemoryRouter }
    );
    expect(
      screen.getByText(
        'Build failed. Reset the data request to Reviewed and approve it again. Deny this release to close the ticket.'
      )
    ).toBeVisible();
    unmount();

    render(
      <TicketTimelineItems {...baseProps} ticket={{ ...ticket, data_requests: [], download_versions: [failed] }} />,
      {
        wrapper: MemoryRouter
      }
    );
    expect(
      screen.getByText(
        'Build failed. The next scheduled run, if any, will create a new release on its own ticket. Deny this release to close the ticket.'
      )
    ).toBeVisible();
  });

  it('AC9 — links an approved request to its newest release', () => {
    // Verifies: the release linked for a request is the last version of the request's download.

    // Step 1: Render a ticket with an approved request and two versions of its download
    render(
      <TicketTimelineItems
        {...baseProps}
        ticket={{ ...ticket, data_requests: [approvedRequest], download_versions: requestVersions }}
      />,
      { wrapper: MemoryRouter }
    );

    // Step 2: The request's card links to the newer (pending) version's page
    expect(screen.getByTestId('data-request-release-link')).toHaveAttribute(
      'href',
      `/download/${requestDownloadId}/version/${newerVersionId}`
    );
  });

  it('AC9 — shows no release link for an approved request with no version', () => {
    // Verifies: a request whose download has no version links nothing.

    // Step 1: Render a ticket with an approved request and no versions
    render(
      <TicketTimelineItems
        {...baseProps}
        ticket={{ ...ticket, data_requests: [approvedRequest], download_versions: [] }}
      />,
      { wrapper: MemoryRouter }
    );

    // Step 2: The request's card is there, without a release link
    expect(screen.getByText('Data Request')).toBeVisible();
    expect(screen.queryByTestId('data-request-release-link')).not.toBeInTheDocument();
  });
});
