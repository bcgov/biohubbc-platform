import { DialogContextProvider } from 'contexts/dialogContext';
import { fireEvent, screen } from '@testing-library/react';
import { PortalTicketDetailPage } from 'features/portal/tickets/detail/PortalTicketDetailPage';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { ITicketTagEvent } from 'interfaces/useTagsApi.interface';
import { ITicketExtended } from 'interfaces/useTicketsApi.interface';
import { ReactNode } from 'react';
import { render } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { TicketDetailPage } from './TicketDetailPage';
import { useTicketComment } from './hooks/useTicketComment';
import { useTicketQuery } from './hooks/useTicketQuery';
import { useTicketTagsQuery } from './hooks/useTicketTagsQuery';

vi.mock('./hooks/useTicketQuery', () => ({
  useTicketQuery: vi.fn()
}));

vi.mock('./hooks/useTicketTagsQuery', () => ({
  useTicketTagsQuery: vi.fn()
}));

vi.mock('./hooks/useTicketComment', () => ({
  useTicketComment: vi.fn()
}));

vi.mock('./detail/header/TicketHeader', () => ({
  TicketHeader: ({
    ticket,
    activeTab,
    onTabChange,
    children
  }: {
    ticket: ITicketExtended;
    activeTab: 'timeline' | 'artifacts';
    onTabChange: (tab: 'timeline' | 'artifacts') => void;
    children: ReactNode;
  }) => (
    <>
      <div data-testid="ticket-header" data-active-tab={activeTab}>
        {ticket.ticket_slug}
        <button onClick={() => onTabChange('timeline')}>Timeline</button>
        <button onClick={() => onTabChange('artifacts')}>Files</button>
      </div>
      {children}
    </>
  )
}));

vi.mock('./detail/artifacts/TicketArtifacts', () => ({
  TicketArtifacts: () => <div data-testid="ticket-artifacts" />
}));

vi.mock('./detail/timeline/TicketTimeline', () => ({
  TicketTimeline: ({ ticket, tagEvents }: { ticket: ITicketExtended; tagEvents?: ITicketTagEvent[] }) => (
    <div
      data-testid="ticket-timeline"
      data-ticket-id={ticket.ticket_id}
      data-tag-events={JSON.stringify(tagEvents ?? null)}
      data-events={JSON.stringify(
        [...ticket.statuses, ...ticket.comments, ...ticket.data_requests].sort(
          (a, b) => new Date(a.create_date ?? '').getTime() - new Date(b.create_date ?? '').getTime()
        )
      )}
    />
  )
}));

vi.mock('./detail/comment/TicketComment', () => ({
  TicketComment: ({
    comment,
    isSaving,
    isUploadingAttachment
  }: {
    comment: string;
    isSaving: boolean;
    isUploadingAttachment: boolean;
  }) => (
    <div
      data-testid="ticket-comment"
      data-comment={comment}
      data-saving={String(isSaving)}
      data-uploading={String(isUploadingAttachment)}
    />
  )
}));

vi.mock('./detail/sidebar/TicketSidebar', () => ({
  TicketSidebar: () => <div data-testid="ticket-sidebar" />
}));

vi.mock('./detail/skeleton/TicketSkeleton', () => ({
  TicketSkeleton: () => <div data-testid="ticket-skeleton" />
}));

vi.mock('features/portal/tickets/detail/content/PortalTicketDetailPageContent', () => ({
  PortalTicketDetailPageContent: ({ ticket }: { ticket: ITicketExtended }) => (
    <div data-testid="portal-ticket-content">{ticket.subject}</div>
  )
}));

beforeEach(() => {
  // Prevent delayed setTimeout callbacks from firing after Vitest tears down the test environment.
  vi.useFakeTimers();
  mockUseTicketTagsQuery.mockReturnValue({ data: undefined, isFetching: false });
});

describe.each([
  { scope: 'admin', Page: TicketDetailPage, contentTestId: 'ticket-timeline' },
  { scope: 'portal', Page: PortalTicketDetailPage, contentTestId: 'portal-ticket-content' }
])('$scope ticket detail error handling', ({ Page, contentTestId }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseTicketComment.mockReturnValue({
      comment: '',
      setComment,
      isSavingComment: false,
      isUploadingAttachment: false,
      handleAddComment: onAddComment,
      handleUploadAttachment: onUploadAttachment
    });
  });

  it('shows an initial load failure in a dismissible dialog', () => {
    const refetch = vi.fn();
    mockUseTicketQuery.mockReturnValue({
      data: undefined,
      error: new Error('Invalid response for status code 200'),
      isFetching: false,
      refetch
    });
    const { rerender } = render(<Page />, { wrapper: DialogContextProvider });

    expect(screen.getByRole('dialog')).toHaveTextContent('Failed to load ticketInvalid response for status code 200');
    expect(screen.queryByTestId('ticket-skeleton')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ok' }));
    expect(refetch).not.toHaveBeenCalled();

    mockUseTicketQuery.mockReturnValue({ data: baseTicket, error: null, isFetching: false, refetch });
    rerender(<Page />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId(contentTestId)).toBeVisible();
  });

  it('keeps loaded ticket content mounted after a refresh fails and while retrying', () => {
    const refetch = vi.fn();
    mockUseTicketQuery.mockReturnValue({ data: baseTicket, error: null, isFetching: false, refetch });
    const { rerender } = render(<Page />, { wrapper: DialogContextProvider });
    const content = screen.getByTestId(contentTestId);
    const error = new Error('Refresh failed');

    mockUseTicketQuery.mockReturnValue({ data: baseTicket, error, isFetching: false, refetch });
    rerender(<Page />);
    expect(screen.getByRole('dialog')).toHaveTextContent('Refresh failed');
    expect(screen.getByTestId(contentTestId)).toBe(content);

    mockUseTicketQuery.mockReturnValue({ data: baseTicket, error, isFetching: true, refetch });
    rerender(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Ok' }));
    rerender(<Page />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId(contentTestId)).toBe(content);
    expect(screen.queryByTestId('ticket-skeleton')).not.toBeInTheDocument();
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const mockUseTicketQuery = useTicketQuery as Mock;
const mockUseTicketComment = useTicketComment as Mock;
const mockUseTicketTagsQuery = useTicketTagsQuery as Mock;

const baseTicket: ITicketExtended = {
  ticket_id: '11111111-1111-1111-1111-111111111111',
  ticket_slug: '04900042',
  subject: 'Test Ticket',
  description: 'Test description',
  team_id: '22222222-2222-2222-2222-222222222222',
  create_date: '2026-02-24T00:00:00.000Z',
  priority: 'medium',
  status: 'open',
  statuses: [
    {
      ticket_status_id: 'status-2',
      ticket_id: '11111111-1111-1111-1111-111111111111',
      user_identifier: 'Bob',
      create_date: '2026-02-25T00:00:00.000Z',
      status: 'closed'
    },
    {
      ticket_status_id: 'status-1',
      ticket_id: '11111111-1111-1111-1111-111111111111',
      user_identifier: 'Sarah',
      create_date: '2026-02-24T00:00:00.000Z',
      status: 'open'
    }
  ],
  comments: [
    {
      ticket_comment_id: 'comment-1',
      ticket_id: '11111111-1111-1111-1111-111111111111',
      user_identifier: 'Sarah',
      create_date: '2026-02-24T12:00:00.000Z',
      comment: 'New comment',
      artifacts: []
    }
  ],
  references: [
    {
      ticket_reference_id: 'ref-1',
      source_ticket_id: '11111111-1111-1111-1111-111111111111',
      source_ticket_slug: '04900042',
      source_ticket_subject: 'Test Ticket',
      target_ticket_id: '77777777-7777-7777-7777-777777777777',
      target_ticket_slug: '04900050',
      target_ticket_subject: 'Related ticket',
      relationship: 'relates_to',
      user_identifier: 'Sarah',
      create_date: '2026-02-25T00:00:00.000Z'
    }
  ],
  ticket_system_users: [],
  data_requests: [
    {
      data_request_id: 'dr-1',
      reason: 'Request secured records',
      team_id: '33333333-3333-3333-3333-333333333333',
      requested_by: 1,
      ticket_id: '11111111-1111-1111-1111-111111111111',
      download_id: 'download-1',
      policy_id: '44444444-4444-4444-4444-444444444444',
      status: PolicyStatus.REQUESTED,
      create_date: '2026-02-24T10:00:00.000Z'
    }
  ],
  submission_uploads: [],
  download_versions: []
};

const setComment = vi.fn();
const onAddComment = vi.fn().mockResolvedValue(undefined);
const onUploadAttachment = vi.fn().mockResolvedValue(undefined);

/**
 * Builds the ticket query state the page reads.
 *
 * @param {ITicketExtended | undefined} ticket The cached ticket, if loaded.
 * @param {boolean} [isFetching] Whether a load is running.
 * @returns The query state.
 */
const makeTicketQuery = (ticket: ITicketExtended | undefined, isFetching = false) => ({ data: ticket, isFetching });

describe('TicketDetailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseTicketComment.mockReturnValue({
      comment: 'Draft comment',
      setComment,
      isSavingComment: false,
      isUploadingAttachment: false,
      handleAddComment: onAddComment,
      handleUploadAttachment: onUploadAttachment
    });
  });

  it('renders header, timeline, sidebar, and comment for open tickets', () => {
    mockUseTicketQuery.mockReturnValue(makeTicketQuery(baseTicket, false));
    render(<TicketDetailPage />);

    expect(screen.getByTestId('ticket-header')).toHaveTextContent('04900042');
    expect(screen.getByTestId('ticket-comment')).toHaveAttribute('data-comment', 'Draft comment');
    expect(screen.getByTestId('ticket-sidebar')).toBeVisible();
  });

  it('passes ticket data to timeline', () => {
    mockUseTicketQuery.mockReturnValue(makeTicketQuery(baseTicket, false));
    render(<TicketDetailPage />);

    const timeline = screen.getByTestId('ticket-timeline');
    const events = JSON.parse(timeline.getAttribute('data-events') ?? '[]') as Array<{ create_date: string }>;

    expect(timeline).toHaveAttribute('data-ticket-id', baseTicket.ticket_id);
    expect(events).toHaveLength(
      baseTicket.statuses.length + baseTicket.comments.length + baseTicket.data_requests.length
    );
  });

  it("passes the ticket's tag history to the timeline", () => {
    const tagEvent: ITicketTagEvent = {
      ticket_tag_id: 'ticket-tag-1',
      tag_id: 'tag-1',
      tag_name: 'Urgent',
      tag_color: '#D8292F',
      action: 'added',
      user_identifier: 'Sarah',
      tag_rule_name: null,
      event_date: '2026-02-24T06:00:00.000Z'
    };
    mockUseTicketQuery.mockReturnValue(makeTicketQuery(baseTicket));
    mockUseTicketTagsQuery.mockReturnValue({ data: { tags: [], events: [tagEvent] }, isFetching: false });
    render(<TicketDetailPage />);

    expect(JSON.parse(screen.getByTestId('ticket-timeline').getAttribute('data-tag-events') ?? 'null')).toEqual([
      tagEvent
    ]);
  });

  it('keeps the loaded timeline mounted during background refreshes', () => {
    mockUseTicketQuery.mockReturnValue(makeTicketQuery(baseTicket));
    const { rerender } = render(<TicketDetailPage />);
    const timeline = screen.getByTestId('ticket-timeline');

    mockUseTicketQuery.mockReturnValue(makeTicketQuery(baseTicket, true));
    rerender(<TicketDetailPage />);
    expect(screen.getByTestId('ticket-timeline')).toBe(timeline);
    expect(screen.queryByTestId('ticket-skeleton')).not.toBeInTheDocument();

    mockUseTicketQuery.mockReturnValue(makeTicketQuery({ ...baseTicket, subject: 'Updated subject' }));
    rerender(<TicketDetailPage />);
    expect(screen.getByTestId('ticket-timeline')).toBe(timeline);
  });

  it('hides comment input for closed tickets', () => {
    mockUseTicketQuery.mockReturnValue(makeTicketQuery({ ...baseTicket, status: 'closed' }, false));
    render(<TicketDetailPage />);

    expect(screen.queryByTestId('ticket-comment')).not.toBeInTheDocument();
  });

  it('shows the loading skeleton when loading and no ticket is available', () => {
    mockUseTicketQuery.mockReturnValue(makeTicketQuery(undefined, true));
    render(<TicketDetailPage />);

    expect(screen.getByTestId('ticket-skeleton')).toBeVisible();
  });

  it('wires query and comment hook state into content rendering', () => {
    mockUseTicketQuery.mockReturnValue(makeTicketQuery(baseTicket, false));
    mockUseTicketComment.mockReturnValue({
      comment: 'Hook comment',
      setComment,
      isSavingComment: true,
      isUploadingAttachment: false,
      handleAddComment: onAddComment,
      handleUploadAttachment: onUploadAttachment
    });
    render(<TicketDetailPage />);

    expect(screen.getByTestId('ticket-header')).toHaveTextContent('04900042');
    expect(screen.getByTestId('ticket-comment')).toHaveAttribute('data-comment', 'Hook comment');
    expect(screen.getByTestId('ticket-comment')).toHaveAttribute('data-saving', 'true');
  });

  it('switches from timeline to artifacts tab content', async () => {
    mockUseTicketQuery.mockReturnValue(makeTicketQuery(baseTicket));

    render(<TicketDetailPage />);

    expect(screen.getByTestId('ticket-timeline')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Files' }));

    expect(screen.getByTestId('ticket-header')).toHaveAttribute('data-active-tab', 'artifacts');
    expect(screen.getByTestId('ticket-artifacts')).toBeVisible();
    expect(screen.queryByTestId('ticket-timeline')).not.toBeInTheDocument();
  });
});
