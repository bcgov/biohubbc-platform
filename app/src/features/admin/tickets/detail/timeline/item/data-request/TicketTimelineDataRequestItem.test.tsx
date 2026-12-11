import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render } from 'test-helpers/test-utils';
import { TicketTimelineDataRequestItem } from './TicketTimelineDataRequestItem';

const baseDataRequest = {
  data_request_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  reason: 'Need access to data',
  team_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  requested_by: 1,
  ticket_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
  download_id: 'download-1',
  policy_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
  create_date: '2026-03-01T00:00:00.000Z'
};

const renderComponent = (status: PolicyStatus, isUpdating = false) => {
  const onViewRequest = vi.fn();
  const onApprove = vi.fn();
  const onDeny = vi.fn();
  const onResetToReviewed = vi.fn();

  render(
    <TicketTimelineDataRequestItem
      dataRequest={{ ...baseDataRequest, status }}
      dateLabel="a few seconds ago"
      isUpdating={isUpdating}
      onViewRequest={onViewRequest}
      onApprove={onApprove}
      onDeny={onDeny}
      onResetToReviewed={onResetToReviewed}
    />
  );

  return { onViewRequest, onApprove, onDeny, onResetToReviewed };
};

describe('TicketTimelineDataRequestItem', () => {
  it('shows only Review Request when status is requested', () => {
    renderComponent(PolicyStatus.REQUESTED);

    expect(screen.getByRole('button', { name: 'Review Request' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'View Policy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Requested' })).not.toBeInTheDocument();
  });

  it('calls onViewRequest with the data request when Review Request is clicked from requested state', async () => {
    const user = userEvent.setup();
    const { onViewRequest } = renderComponent(PolicyStatus.REQUESTED);

    await user.click(screen.getByRole('button', { name: 'Review Request' }));

    expect(onViewRequest).toHaveBeenCalledWith(baseDataRequest.data_request_id);
  });

  it('shows View + Approve + Deny when status is not requested/finalized', () => {
    renderComponent(PolicyStatus.REVIEWED);

    expect(screen.getByRole('button', { name: 'View Request' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'View Policy' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Review Request' })).not.toBeInTheDocument();
  });

  it('shows finalized button only for approved/denied', () => {
    for (const [status, label] of [
      [PolicyStatus.APPROVED, 'Approved'],
      [PolicyStatus.DENIED, 'Denied']
    ] as const) {
      const { unmount } = render(
        <TicketTimelineDataRequestItem
          dataRequest={{ ...baseDataRequest, status }}
          dateLabel="a few seconds ago"
          isUpdating={false}
          onViewRequest={vi.fn()}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
          onResetToReviewed={vi.fn()}
        />
      );

      expect(screen.getByRole('button', { name: label })).toBeVisible();
      expect(screen.getByRole('button', { name: 'View Request' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'View Policy' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Review Request' })).not.toBeInTheDocument();

      unmount();
    }
  });

  it('calls onResetToReviewed when finalized status button is clicked', async () => {
    const user = userEvent.setup();
    const { onResetToReviewed } = renderComponent(PolicyStatus.APPROVED);

    await user.click(screen.getByRole('button', { name: 'Approved' }));

    expect(onResetToReviewed).toHaveBeenCalledWith(baseDataRequest.data_request_id);
  });

  it('calls onViewRequest with the data request when View Request is clicked for finalized statuses', async () => {
    const user = userEvent.setup();
    const { onViewRequest } = renderComponent(PolicyStatus.DENIED);

    await user.click(screen.getByRole('button', { name: 'View Request' }));

    expect(onViewRequest).toHaveBeenCalledWith(baseDataRequest.data_request_id);
  });
});

describe('AC9 — release link, timeline', () => {
  type ReleaseItemProps = ComponentProps<typeof TicketTimelineDataRequestItem> & {
    release?: { download_id: string; download_version_id: string } | null;
  };

  const release = { download_id: 'download-1', download_version_id: 'version-2' };

  const buildProps = (status: PolicyStatus): ReleaseItemProps => ({
    dataRequest: { ...baseDataRequest, status },
    dateLabel: 'a few seconds ago',
    isUpdating: false,
    onViewRequest: vi.fn(),
    onApprove: vi.fn(),
    onDeny: vi.fn(),
    onResetToReviewed: vi.fn()
  });

  it('AC9 — links an approved request to the release it is given', () => {
    // Verifies: the card builds the version page link from the release's download and version ids.

    // Step 1: Render an approved request with a release
    const props: ReleaseItemProps = { ...buildProps(PolicyStatus.APPROVED), release };
    render(<TicketTimelineDataRequestItem {...props} />, { wrapper: MemoryRouter });

    // Step 2: The link targets that version's page
    expect(screen.getByTestId('data-request-release-link')).toHaveAttribute(
      'href',
      '/download/download-1/version/version-2'
    );
  });

  it('AC9 — shows no release link when the release is null or absent', () => {
    // Verifies: an approved request with nothing to link renders no link.

    // Step 1: Render an approved request with a null release
    const nullProps: ReleaseItemProps = { ...buildProps(PolicyStatus.APPROVED), release: null };
    const { unmount } = render(<TicketTimelineDataRequestItem {...nullProps} />, { wrapper: MemoryRouter });

    // Step 2: The card shows its decision and no link
    expect(screen.getByRole('button', { name: 'Approved' })).toBeVisible();
    expect(screen.queryByTestId('data-request-release-link')).not.toBeInTheDocument();
    unmount();

    // Step 3: Render it again with the prop left out; still no link
    render(<TicketTimelineDataRequestItem {...buildProps(PolicyStatus.APPROVED)} />, { wrapper: MemoryRouter });
    expect(screen.getByRole('button', { name: 'Approved' })).toBeVisible();
    expect(screen.queryByTestId('data-request-release-link')).not.toBeInTheDocument();
  });

  it('AC9 — shows no release link on a request that is not approved, even with a release', () => {
    // Verifies: only an approved request links a release.

    // Step 1: Render a reviewed request that is handed a release
    const props: ReleaseItemProps = { ...buildProps(PolicyStatus.REVIEWED), release };
    render(<TicketTimelineDataRequestItem {...props} />, { wrapper: MemoryRouter });

    // Step 2: Its decision buttons show, without a link
    expect(screen.getByRole('button', { name: 'Approve' })).toBeVisible();
    expect(screen.queryByTestId('data-request-release-link')).not.toBeInTheDocument();
  });
});
