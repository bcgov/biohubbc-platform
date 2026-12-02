import { QueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { SYSTEM_ROLE } from 'constants/roles';
import { useApi } from 'hooks/useApi';
import { useAuthStateContext } from 'hooks/useAuthStateContext';
import { useConfigContext, useDialogContext, useTicketContext } from 'hooks/useContext';
import { ITicketTagEvent } from 'interfaces/useTagsApi.interface';
import {
  ITicketArtifact,
  ITicketExtended,
  TicketDownloadVersion,
  TicketSubmissionUploadResponse
} from 'interfaces/useTicketsApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { createTestQueryClient } from 'test-helpers/query-client';
import { act, fireEvent, render, renderHook, screen, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { TicketTimeline } from './TicketTimeline';
import { useTicketTimelineCommentActions } from './hooks/comment/useTicketTimelineCommentActions';

vi.mock('hooks/useApi', () => ({
  useApi: vi.fn()
}));

vi.mock('hooks/useAuthStateContext', () => ({
  useAuthStateContext: vi.fn()
}));

vi.mock('hooks/useContext', () => ({
  useConfigContext: vi.fn(),
  useDialogContext: vi.fn(),
  useTicketContext: vi.fn()
}));

vi.mock('@monaco-editor/react', () => ({
  default: ({ value, onChange }: { value?: string; onChange?: (value: string) => void }) => (
    <textarea data-testid="monaco-editor" value={value || ''} onChange={(event) => onChange?.(event.target.value)} />
  ),
  loader: {
    init: vi.fn().mockResolvedValue({
      languages: {
        json: {
          jsonDefaults: {
            setDiagnosticsOptions: vi.fn()
          }
        }
      }
    })
  }
}));

const ticketId = '22222222-2222-4222-8222-222222222222';
const ticketCommentId = '33333333-3333-4333-8333-333333333333';
const ticketQueryKey = ['ticket', 'admin', 'detail', ticketId];
const ticketArtifact: ITicketArtifact = {
  ticket_artifact_id: '55555555-5555-4555-8555-555555555555',
  ticket_id: ticketId,
  artifact_id: '66666666-6666-4666-8666-666666666666',
  record_end_date: null,
  create_date: '2026-02-25T00:00:00.000Z',
  object_key: 'tickets/test/notes.txt'
};

const makeSubmissionUpload = (): TicketSubmissionUploadResponse => ({
  submission_upload_id: '550e8400-e29b-41d4-a716-446655440000',
  submission_id: 17,
  upload_id: '77777777-7777-4777-8777-777777777777',
  create_date: '2026-02-26T00:00:00.000Z',
  submission_name: 'Moose survey',
  submission_description: null,
  submission_comment: null,
  submitted_by_identifier: 'sarah@example.com',
  upload_status: 'ingested',
  decision: 'pending',
  validation: null,
  reviews: { validation: [], security: [] }
});

const makeDownloadVersion = (): TicketDownloadVersion => ({
  download_version_id: '77777777-7777-4777-8777-777777777777',
  download_id: '66666666-6666-4666-8666-666666666666',
  name: 'Caribou telemetry release',
  status: 'ready',
  decision: 'pending',
  create_date: '2026-11-20T12:00:00.000Z',
  feature_type_counts: []
});

const makeTicket = (): ITicketExtended => ({
  ticket_id: ticketId,
  ticket_slug: 'TICKET-1',
  subject: 'Ticket subject',
  description: null,
  team_id: '44444444-4444-4444-8444-444444444444',
  create_date: '2026-02-25T00:00:00.000Z',
  priority: 'medium',
  status: 'open',
  statuses: [],
  comments: [
    {
      ticket_comment_id: ticketCommentId,
      ticket_id: ticketId,
      user_identifier: 'sarah@example.com',
      create_date: '2026-02-25T00:00:00.000Z',
      comment: 'Original comment',
      artifacts: [ticketArtifact]
    }
  ],
  references: [],
  data_requests: [],
  submission_uploads: [],
  download_versions: [],
  ticket_system_users: []
});

/**
 * Renders the timeline for a ticket that is also the cached ticket detail.
 *
 * @param {ITicketExtended} ticket The ticket to render and cache.
 * @param {QueryClient} queryClient The client holding the cached ticket.
 * @returns The RTL render result.
 */
const renderTicketTimeline = (ticket: ITicketExtended, queryClient: QueryClient) => {
  queryClient.setQueryData(ticketQueryKey, ticket);
  return render(
    <MemoryRouter>
      <TicketTimeline ticket={ticket} />
    </MemoryRouter>,
    { queryClient }
  );
};

describe('TicketTimeline', () => {
  const updateTicketComment = vi.fn();
  const deleteTicketComment = vi.fn();
  const getSubmissionUploadProcessingStatusHistory = vi.fn();
  const setSnackbar = vi.fn();
  let queryClient: QueryClient;
  const setYesNoDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient = createTestQueryClient();

    (useAuthStateContext as Mock).mockReturnValue({
      biohubUserWrapper: { roleNames: [SYSTEM_ROLE.SYSTEM_ADMIN] }
    });
    (useApi as Mock).mockReturnValue({
      tickets: {
        updateTicketComment,
        deleteTicketComment,
        getSubmissionUploadProcessingStatusHistory,
        createTicketUpload: vi.fn(),
        completeTicketUpload: vi.fn(),
        getTicketArtifactDownloadUrl: vi.fn()
      },
      policies: {
        updatePolicyStatus: vi.fn(),
        getPolicy: vi.fn(),
        updatePolicy: vi.fn()
      },
      objectStorage: {
        uploadFileToUrl: vi.fn()
      }
    });
    (useConfigContext as Mock).mockReturnValue({
      MAX_TICKET_ATTACHMENT_FILE_SIZE: 15728640
    });
    (useDialogContext as Mock).mockReturnValue({
      setSnackbar,
      setYesNoDialog
    });
    (useTicketContext as Mock).mockReturnValue({ ticketId, ticketQueryKey });
  });

  it('opens edit dialog with existing comment and saves updated text', async () => {
    const user = userEvent.setup();
    const ticket = makeTicket();
    const authoredComment = 'Updated comment\nwith a second line\n';
    const updatedComment = {
      ...ticket.comments[0],
      comment: authoredComment
    };
    updateTicketComment.mockResolvedValue(updatedComment);

    renderTicketTimeline(ticket, queryClient);

    await user.click(screen.getByRole('button', { name: `ticket-comment-${ticketCommentId}-menu` }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));

    const commentInput = screen.getByPlaceholderText('Type your comment...');
    expect(commentInput).toHaveValue('Original comment');

    fireEvent.change(commentInput, { target: { value: authoredComment } });
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(updateTicketComment).toHaveBeenCalledWith(ticketId, ticketCommentId, { comment: authoredComment });
    });
    expect(queryClient.getQueryData(ticketQueryKey)).toEqual({
      ...ticket,
      comments: [updatedComment]
    });
  });

  it('opens edit dialog for a comment that was just added to cached ticket data', () => {
    const cachedTicket = makeTicket();
    queryClient.setQueryData(ticketQueryKey, cachedTicket);

    const { result } = renderHook(() => useTicketTimelineCommentActions(), { queryClient });

    act(() => {
      result.current.handleOpenEditCommentDialog(ticketCommentId);
    });

    expect(result.current.selectedComment).toEqual(cachedTicket.comments[0]);
    expect(result.current.isEditCommentDialogOpen).toBe(true);
  });

  it('renders timeline comment markdown using artifacts attached to that comment', () => {
    const ticket = makeTicket();
    ticket.comments[0] = {
      ...ticket.comments[0],
      comment: `[notes](/artifact/${ticketArtifact.ticket_artifact_id})`
    };

    renderTicketTimeline(ticket, queryClient);

    expect(screen.getByRole('button', { name: 'notes' })).toBeVisible();
  });

  it('ignores duplicate edit saves while save is in flight', async () => {
    const user = userEvent.setup();
    let resolveUpdate: (updatedComment: ITicketExtended['comments'][number]) => void = vi.fn();
    const ticket = makeTicket();
    const updatedComment = {
      ...ticket.comments[0],
      comment: 'Updated comment'
    };
    updateTicketComment.mockReturnValue(
      new Promise((resolve) => {
        resolveUpdate = resolve;
      })
    );

    renderTicketTimeline(ticket, queryClient);

    await user.click(screen.getByRole('button', { name: `ticket-comment-${ticketCommentId}-menu` }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));

    const commentInput = screen.getByPlaceholderText('Type your comment...');
    fireEvent.change(commentInput, { target: { value: 'Updated comment' } });

    const saveButton = screen.getByRole('button', { name: 'Save' });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(updateTicketComment).toHaveBeenCalledTimes(1);
    });

    resolveUpdate(updatedComment);
    await waitFor(() => {
      expect(queryClient.getQueryData(ticketQueryKey)).toEqual({
        ...ticket,
        comments: [updatedComment]
      });
    });
  });

  it('deletes a comment and removes it from cached ticket data', async () => {
    const user = userEvent.setup();
    const ticket = makeTicket();
    deleteTicketComment.mockResolvedValue(undefined);

    renderTicketTimeline(ticket, queryClient);

    await user.click(screen.getByRole('button', { name: `ticket-comment-${ticketCommentId}-menu` }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

    expect(deleteTicketComment).not.toHaveBeenCalled();
    expect(setYesNoDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        open: true,
        dialogTitle: 'Delete Comment',
        dialogText: 'Are you sure you want to delete this comment?',
        yesButtonLabel: 'Delete',
        noButtonLabel: 'Cancel'
      })
    );

    const confirmationConfig = setYesNoDialog.mock.calls[0][0];
    await confirmationConfig.onYes();

    await waitFor(() => {
      expect(deleteTicketComment).toHaveBeenCalledWith(ticketId, ticketCommentId);
    });
    expect(queryClient.getQueryData(ticketQueryKey)).toEqual({
      ...ticket,
      comments: []
    });
  });

  it('ignores duplicate delete confirmations while delete is in flight', async () => {
    const user = userEvent.setup();
    let resolveDelete: () => void = vi.fn();
    deleteTicketComment.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveDelete = resolve;
      })
    );

    renderTicketTimeline(makeTicket(), queryClient);

    await user.click(screen.getByRole('button', { name: `ticket-comment-${ticketCommentId}-menu` }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

    const confirmationConfig = setYesNoDialog.mock.calls[0][0];
    const firstDelete = confirmationConfig.onYes();
    await confirmationConfig.onYes();

    expect(deleteTicketComment).toHaveBeenCalledTimes(1);

    resolveDelete();
    await firstDelete;
  });

  it('shows snackbar and preserves cache when delete fails', async () => {
    const user = userEvent.setup();
    const ticket = makeTicket();
    deleteTicketComment.mockRejectedValue(new Error('Delete failed'));

    renderTicketTimeline(ticket, queryClient);

    await user.click(screen.getByRole('button', { name: `ticket-comment-${ticketCommentId}-menu` }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

    const confirmationConfig = setYesNoDialog.mock.calls[0][0];
    await confirmationConfig.onYes();

    await waitFor(() => {
      expect(setSnackbar).toHaveBeenCalledWith({
        open: true,
        snackbarMessage: 'Delete failed'
      });
    });
    expect(queryClient.getQueryData(ticketQueryKey)).toEqual(ticket);
  });

  it('preserves an in-progress review form when refreshed ticket data arrives', async () => {
    const ticket = { ...makeTicket(), submission_uploads: [makeSubmissionUpload()] };
    const { rerender } = renderTicketTimeline(ticket, queryClient);
    const user = userEvent.setup();
    await user.click(screen.getAllByRole('button', { name: 'Review' })[0]);
    await user.type(screen.getByLabelText(/Name/), 'Unsaved review name');

    rerender(
      <MemoryRouter>
        <TicketTimeline ticket={{ ...ticket, subject: 'Updated subject' }} />
      </MemoryRouter>
    );

    expect(screen.getByDisplayValue('Unsaved review name')).toBeInTheDocument();
  });

  it('requests an upload processing history only when its status row is expanded', async () => {
    const user = userEvent.setup();
    const upload = makeSubmissionUpload();
    getSubmissionUploadProcessingStatusHistory.mockResolvedValue([
      {
        submission_upload_status_id: 1,
        submission_upload_id: upload.submission_upload_id,
        status: 'uploaded',
        create_date: '2026-02-26T00:00:00.000Z'
      }
    ]);

    renderTicketTimeline({ ...makeTicket(), submission_uploads: [upload] }, queryClient);

    expect(getSubmissionUploadProcessingStatusHistory).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Ingested' }));

    await waitFor(() => expect(screen.getByText('Uploaded')).toBeVisible());
    expect(getSubmissionUploadProcessingStatusHistory).toHaveBeenCalledWith(
      upload.submission_id,
      upload.submission_upload_id,
      { signal: expect.any(AbortSignal) }
    );
    expect(getSubmissionUploadProcessingStatusHistory).toHaveBeenCalledTimes(1);
  });

  it('shows the current upload status without an expandable history for a viewer who is not a system admin', async () => {
    const user = userEvent.setup();
    (useAuthStateContext as Mock).mockReturnValue({
      biohubUserWrapper: { roleNames: [] }
    });

    renderTicketTimeline({ ...makeTicket(), submission_uploads: [makeSubmissionUpload()] }, queryClient);

    expect(screen.getByText('Ingested')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Ingested' })).not.toBeInTheDocument();

    await user.click(screen.getByText('Ingested'));

    expect(getSubmissionUploadProcessingStatusHistory).not.toHaveBeenCalled();
  });

  it('offers a system admin Approve and Deny on a pending data release', () => {
    renderTicketTimeline({ ...makeTicket(), download_versions: [makeDownloadVersion()] }, queryClient);

    expect(screen.getByText('Data Release')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible();
  });

  it('shows a viewer who is not a system admin a pending data release with its decision and no controls', () => {
    (useAuthStateContext as Mock).mockReturnValue({
      biohubUserWrapper: { roleNames: [] }
    });

    renderTicketTimeline({ ...makeTicket(), download_versions: [makeDownloadVersion()] }, queryClient);

    expect(screen.getByText('Data Release')).toBeVisible();
    expect(screen.getByText('Pending review')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Caribou telemetry release' })).not.toBeInTheDocument();
  });

  it('merges the tag events it is given into the timeline by date', () => {
    const ticket = makeTicket();
    queryClient.setQueryData(ticketQueryKey, ticket);
    const tagEvent: ITicketTagEvent = {
      ticket_tag_id: '88888888-8888-4888-8888-888888888888',
      tag_id: '99999999-9999-4999-8999-999999999999',
      tag_name: 'Urgent',
      tag_color: '#D8292F',
      action: 'removed',
      user_identifier: 'sarah@example.com',
      tag_rule_name: null,
      event_date: '2026-02-24T00:00:00.000Z'
    };

    render(
      <MemoryRouter>
        <TicketTimeline ticket={ticket} tagEvents={[tagEvent]} />
      </MemoryRouter>,
      { queryClient }
    );

    const tagChip = screen.getByText('Urgent');
    expect(tagChip).toBeVisible();
    expect(screen.getByText('removed by sarah@example.com')).toBeVisible();
    // The tag was removed before the comment was posted, so it is listed first.
    expect(tagChip.compareDocumentPosition(screen.getByText('Original comment'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
  });

  it('shows no tag events when none are given, as on the portal', () => {
    renderTicketTimeline(makeTicket(), queryClient);

    expect(screen.queryByText(/added by|removed by/)).not.toBeInTheDocument();
  });
});
