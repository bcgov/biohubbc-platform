import { EditDialog } from 'components/dialog/EditDialog';
import { SYSTEM_ROLE } from 'constants/roles';
import { useAuthStateContext } from 'hooks/useAuthStateContext';
import { hasAtLeastOneValidValue } from 'utils/authUtils';
import { TicketCommentEditForm } from './comment/edit/TicketCommentEditForm';
import { ITicketCommentEditFormValues } from './comment/edit/TicketCommentEditForm.interface';
import { TicketCommentEditFormYupSchema } from './comment/edit/TicketCommentEditFormYupSchema';
import { useTicketTimelineCommentActions } from './hooks/comment/useTicketTimelineCommentActions';
import { useTicketDataReleaseBuildRefresh } from './hooks/data-release/useTicketDataReleaseBuildRefresh';
import { useTicketTimelineDataReleaseActions } from './hooks/data-release/useTicketTimelineDataReleaseActions';
import { useTicketTimelineDataRequestActions } from './hooks/data-request/useTicketTimelineDataRequestActions';
import { useTicketTimelineUploadActions } from './hooks/upload/useTicketTimelineUploadActions';
import { useTicketUploadApprovalRefresh } from './hooks/upload/useTicketUploadApprovalRefresh';
import { TicketTimelineItems } from './item/TicketTimelineItems';
import { ITicketTimelineProps } from './TicketTimeline.interface';

/**
 * Renders the timeline section for a ticket.
 *
 * Shared by the admin ticket page and the portal ticket page. The upload processing history comes
 * from an admin-only endpoint, so the status row is expandable only for system administrators;
 * every other viewer sees the current status alone. Data releases are for system administrators only as well: the
 * server sends them to no one else, and the timeline renders a card for each one it is sent. Tag history is
 * administrative too: the timeline shows the tag events its page passes in, and loads none itself.
 *
 * @param {ITicketTimelineProps} props
 * @return {*}
 */
export const TicketTimeline = (props: ITicketTimelineProps) => {
  const { ticket, tagEvents } = props;
  const {
    selectedComment,
    isEditCommentDialogOpen,
    isSavingComment,
    isUploadingCommentAttachment,
    handleTicketArtifactDownload,
    handleEditCommentUploadAttachment,
    handleOpenEditCommentDialog,
    handleCloseEditCommentDialog,
    handleSaveEditedComment,
    handleConfirmDeleteComment
  } = useTicketTimelineCommentActions();
  const {
    updatingDataRequestId,
    handleConfirmDataRequestStatusUpdate,
    handleConfirmResetToReviewed,
    handleOpenDataRequestPage
  } = useTicketTimelineDataRequestActions();
  const {
    handleCreateSubmissionUploadReview,
    handleOpenSubmissionUploadReview,
    handleConfirmSubmissionUploadDecisionUpdate,
    handleConfirmSubmissionUploadDecisionReset
  } = useTicketTimelineUploadActions();
  const { handleConfirmDownloadVersionDecisionUpdate, handleConfirmDownloadVersionDecisionReset } =
    useTicketTimelineDataReleaseActions();
  useTicketUploadApprovalRefresh(ticket);
  useTicketDataReleaseBuildRefresh(ticket);
  const authStateContext = useAuthStateContext();
  const canViewSubmissionUploadStatusHistory = hasAtLeastOneValidValue(
    [SYSTEM_ROLE.SYSTEM_ADMIN],
    authStateContext.biohubUserWrapper.roleNames
  );

  return (
    <>
      <TicketTimelineItems
        ticket={ticket}
        tagEvents={tagEvents}
        updatingDataRequestId={updatingDataRequestId}
        onArtifactLinkClick={handleTicketArtifactDownload}
        onEditComment={handleOpenEditCommentDialog}
        onDeleteComment={handleConfirmDeleteComment}
        onViewRequest={handleOpenDataRequestPage}
        onConfirmDataRequestStatusUpdate={handleConfirmDataRequestStatusUpdate}
        onConfirmResetToReviewed={handleConfirmResetToReviewed}
        canViewSubmissionUploadStatusHistory={canViewSubmissionUploadStatusHistory}
        onCreateSubmissionUploadReview={handleCreateSubmissionUploadReview}
        onOpenSubmissionUploadReview={handleOpenSubmissionUploadReview}
        onConfirmSubmissionUploadDecisionUpdate={handleConfirmSubmissionUploadDecisionUpdate}
        onConfirmSubmissionUploadDecisionReset={handleConfirmSubmissionUploadDecisionReset}
        onConfirmDownloadVersionDecisionUpdate={handleConfirmDownloadVersionDecisionUpdate}
        onConfirmDownloadVersionDecisionReset={handleConfirmDownloadVersionDecisionReset}
      />

      {selectedComment && (
        <EditDialog<ITicketCommentEditFormValues>
          open={isEditCommentDialogOpen}
          dialogTitle="Edit Comment"
          dialogSaveButtonLabel="Save"
          isLoading={isSavingComment}
          maxWidth="md"
          component={{
            element: (
              <TicketCommentEditForm
                isSaving={isSavingComment}
                isUploadingAttachment={isUploadingCommentAttachment}
                onUploadAttachment={handleEditCommentUploadAttachment}
              />
            ),
            initialValues: {
              comment: selectedComment.comment
            },
            validationSchema: TicketCommentEditFormYupSchema
          }}
          onCancel={handleCloseEditCommentDialog}
          onSave={handleSaveEditedComment}
        />
      )}
    </>
  );
};
