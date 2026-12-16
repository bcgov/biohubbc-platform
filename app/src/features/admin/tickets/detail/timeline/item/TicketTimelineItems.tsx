import Icon from '@mdi/react';
import { CustomTimeline, ICustomTimelineItem } from 'components/timeline/CustomTimeline';
import { DATE_FORMAT } from 'constants/dateTimeFormats';
import { TICKET_TIMELINE_ICONS } from 'constants/icon';
import { UpdateDataRequestStatusRequest } from 'interfaces/useDataRequestApi.interface';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { ITicketTagEvent } from 'interfaces/useTagsApi.interface';
import {
  ITicketArtifact,
  ICreateSubmissionUploadReviewRequest,
  ITicketExtended,
  SubmissionUploadReviewScope,
  TicketDownloadVersion,
  TicketSubmissionUploadResponse
} from 'interfaces/useTicketsApi.interface';
import { getRelativeTimeLabel } from 'utils/date';
import {
  CommentEvent,
  DataReleaseEvent,
  DataRequestEvent,
  StatusEvent,
  TagEvent,
  TimelineEvent,
  UploadEvent
} from '../TicketTimeline.interface';
import { TicketTimelineCommentItem } from './comment/TicketTimelineCommentItem';
import { TicketTimelineDataReleaseItem } from './data-release/TicketTimelineDataReleaseItem';
import { TicketTimelineDataRequestItem } from './data-request/TicketTimelineDataRequestItem';
import { TicketTimelineStatusItem } from './status/TicketTimelineStatusItem';
import { TicketTimelineTagItem } from './tag/TicketTimelineTagItem';
import { TicketUploadTimelineItem } from './TicketUploadTimelineItem';

interface ITicketTimelineItemsProps {
  ticket: ITicketExtended;
  /** Administrative tag history, merged into the timeline by date; omitted on the portal. */
  tagEvents?: ITicketTagEvent[];
  updatingDataRequestId: string | null;
  onArtifactLinkClick: (artifact: ITicketArtifact) => Promise<void>;
  onEditComment: (ticketCommentId: string) => void;
  onDeleteComment: (ticketCommentId: string) => void;
  onViewRequest: (dataRequestId: string) => void;
  onConfirmDataRequestStatusUpdate: (
    dataRequestId: string,
    policyStatus: UpdateDataRequestStatusRequest['status']
  ) => void;
  onConfirmResetToReviewed: (dataRequestId: string, currentStatus: PolicyStatus) => void;
  canViewSubmissionUploadStatusHistory: boolean;
  onCreateSubmissionUploadReview: (
    upload: TicketSubmissionUploadResponse,
    scope: SubmissionUploadReviewScope,
    review: Pick<ICreateSubmissionUploadReviewRequest, 'name' | 'description'>
  ) => void;
  onOpenSubmissionUploadReview: (upload: TicketSubmissionUploadResponse, submissionUploadReviewId: string) => void;
  onConfirmSubmissionUploadDecisionUpdate: (
    upload: TicketSubmissionUploadResponse,
    status: 'approved' | 'denied'
  ) => void;
  onConfirmSubmissionUploadDecisionReset: (upload: TicketSubmissionUploadResponse) => void;
  onConfirmDownloadVersionDecisionUpdate: (
    downloadVersion: TicketDownloadVersion,
    decision: 'approved' | 'denied'
  ) => void;
  onConfirmDownloadVersionDecisionReset: (downloadVersion: TicketDownloadVersion) => void;
}

/**
 * Render the sorted ticket timeline events as concrete timeline items.
 *
 * @param {ITicketTimelineItemsProps} props Component props.
 * @return {*}
 */
export const TicketTimelineItems = (props: ITicketTimelineItemsProps) => {
  const {
    ticket,
    tagEvents = [],
    updatingDataRequestId,
    onArtifactLinkClick,
    onEditComment,
    onDeleteComment,
    onViewRequest,
    onConfirmDataRequestStatusUpdate,
    onConfirmResetToReviewed,
    canViewSubmissionUploadStatusHistory,
    onCreateSubmissionUploadReview,
    onOpenSubmissionUploadReview,
    onConfirmSubmissionUploadDecisionUpdate,
    onConfirmSubmissionUploadDecisionReset,
    onConfirmDownloadVersionDecisionUpdate,
    onConfirmDownloadVersionDecisionReset
  } = props;

  const timelineEvents: TimelineEvent[] = [
    ...ticket.statuses.map((status): StatusEvent => ({
      kind: 'status',
      id: status.ticket_status_id,
      create_date: status.create_date,
      user_identifier: status.user_identifier,
      status: status.status
    })),
    ...ticket.comments.map((comment): CommentEvent => ({
      kind: 'comment',
      id: comment.ticket_comment_id,
      create_date: comment.create_date,
      user_identifier: comment.user_identifier,
      comment: comment.comment,
      artifacts: comment.artifacts
    })),
    ...ticket.data_requests.map((dataRequest): DataRequestEvent => ({
      kind: 'data_request',
      id: dataRequest.data_request_id,
      create_date: dataRequest.create_date ?? '',
      data_request: dataRequest
    })),
    ...ticket.submission_uploads.map((upload): UploadEvent => ({
      kind: 'upload',
      id: `${upload.submission_id}-${upload.submission_upload_id}`,
      create_date: upload.create_date,
      upload
    })),
    ...ticket.download_versions.map((downloadVersion): DataReleaseEvent => ({
      kind: 'data_release',
      id: downloadVersion.download_version_id,
      create_date: downloadVersion.create_date,
      download_version: downloadVersion
    })),
    ...tagEvents.map((tagEvent): TagEvent => ({
      kind: 'tag',
      id: `${tagEvent.ticket_tag_id}-${tagEvent.action}`,
      create_date: tagEvent.event_date,
      tag_event: tagEvent
    }))
  ].toSorted((a, b) => new Date(a.create_date).getTime() - new Date(b.create_date).getTime());

  if (!timelineEvents.length) {
    return null;
  }

  // The first "open" status is "opened"; later "open" statuses are "reopened".
  const firstOpenStatusIndex = timelineEvents.findIndex((item) => item.kind === 'status' && item.status === 'open');

  const timelineItems: ICustomTimelineItem[] = timelineEvents.map((item, index) => {
    switch (item.kind) {
      case 'data_request': {
        // The request's release is the newest version of its download (the server sends versions oldest first). The
        // server sends releases to system administrators only, so every viewer who has one can open it.
        const release =
          ticket.download_versions.findLast(
            (downloadVersion) => downloadVersion.download_id === item.data_request.download_id
          ) ?? null;

        return {
          id: item.id,
          icon: <Icon path={TICKET_TIMELINE_ICONS.data_request} size={0.75} />,
          children: (
            <TicketTimelineDataRequestItem
              dataRequest={item.data_request}
              dateLabel={
                getRelativeTimeLabel(item.create_date ?? '', {
                  maxRelativeDays: 30,
                  absoluteFormat: DATE_FORMAT.ShortMediumDateFormat
                }) ?? ''
              }
              isUpdating={updatingDataRequestId === item.data_request.data_request_id}
              release={release}
              onViewRequest={onViewRequest}
              onApprove={(dataRequestId) => onConfirmDataRequestStatusUpdate(dataRequestId, PolicyStatus.APPROVED)}
              onDeny={(dataRequestId) => onConfirmDataRequestStatusUpdate(dataRequestId, PolicyStatus.DENIED)}
              onResetToReviewed={(dataRequestId) => onConfirmResetToReviewed(dataRequestId, item.data_request.status)}
            />
          )
        };
      }

      case 'upload':
        return {
          id: item.id,
          icon: <Icon path={TICKET_TIMELINE_ICONS.upload} size={0.75} />,
          children: (
            <TicketUploadTimelineItem
              upload={item.upload}
              dateLabel={
                getRelativeTimeLabel(item.create_date, {
                  maxRelativeDays: 30,
                  absoluteFormat: DATE_FORMAT.ShortMediumDateFormat
                }) ?? ''
              }
              canViewStatusHistory={canViewSubmissionUploadStatusHistory}
              onCreateReview={onCreateSubmissionUploadReview}
              onOpenReview={onOpenSubmissionUploadReview}
              onAccept={(upload) => onConfirmSubmissionUploadDecisionUpdate(upload, 'approved')}
              onReject={(upload) => onConfirmSubmissionUploadDecisionUpdate(upload, 'denied')}
              onResetDecision={onConfirmSubmissionUploadDecisionReset}
            />
          )
        };

      case 'data_release': {
        // The server sends versions oldest first, so the newest release of a download is its last one.
        const newestRelease = ticket.download_versions.findLast(
          (downloadVersion) => downloadVersion.download_id === item.download_version.download_id
        );

        return {
          id: item.id,
          icon: <Icon path={TICKET_TIMELINE_ICONS.data_release} size={0.75} />,
          children: (
            <TicketTimelineDataReleaseItem
              downloadVersion={item.download_version}
              isNewestRelease={newestRelease?.download_version_id === item.download_version.download_version_id}
              hasDataRequestOnTicket={ticket.data_requests.some(
                (dataRequest) => dataRequest.download_id === item.download_version.download_id
              )}
              dateLabel={
                getRelativeTimeLabel(item.create_date, {
                  maxRelativeDays: 30,
                  absoluteFormat: DATE_FORMAT.ShortMediumDateFormat
                }) ?? ''
              }
              onApprove={(downloadVersion) => onConfirmDownloadVersionDecisionUpdate(downloadVersion, 'approved')}
              onDeny={(downloadVersion) => onConfirmDownloadVersionDecisionUpdate(downloadVersion, 'denied')}
              onResetDecision={onConfirmDownloadVersionDecisionReset}
            />
          )
        };
      }

      case 'comment':
        return {
          id: item.id,
          icon: <Icon path={TICKET_TIMELINE_ICONS.comment} size={0.75} />,
          children: (
            <TicketTimelineCommentItem
              ticketCommentId={item.id}
              author={item.user_identifier}
              comment={item.comment}
              artifacts={item.artifacts}
              onArtifactLinkClick={onArtifactLinkClick}
              onEdit={onEditComment}
              onDelete={onDeleteComment}
              dateLabel={
                getRelativeTimeLabel(item.create_date, {
                  maxRelativeDays: 30,
                  absoluteFormat: DATE_FORMAT.ShortMediumDateFormat
                }) ?? ''
              }
            />
          )
        };

      case 'tag':
        return {
          id: item.id,
          icon: <Icon path={TICKET_TIMELINE_ICONS.tag} size={0.75} />,
          children: (
            <TicketTimelineTagItem
              tagEvent={item.tag_event}
              dateLabel={
                getRelativeTimeLabel(item.create_date, {
                  maxRelativeDays: 30,
                  absoluteFormat: DATE_FORMAT.ShortMediumDateFormat
                }) ?? ''
              }
            />
          )
        };

      case 'status': {
        const isFirstOpenStatus = index === firstOpenStatusIndex;
        const getStatusMessage = () => {
          if (item.status === 'closed') {
            return `${item.user_identifier} closed the ticket`;
          }

          return `${item.user_identifier} ${isFirstOpenStatus ? 'opened' : 'reopened'} the ticket`;
        };

        const statusKey: 'open' | 'closed' = item.status === 'closed' ? 'closed' : 'open';

        return {
          id: item.id,
          icon: <Icon path={TICKET_TIMELINE_ICONS[statusKey]} size={0.75} />,
          children: (
            <TicketTimelineStatusItem
              message={getStatusMessage()}
              dateLabel={
                getRelativeTimeLabel(item.create_date, {
                  maxRelativeDays: 30,
                  absoluteFormat: DATE_FORMAT.ShortMediumDateFormat
                }) ?? ''
              }
            />
          )
        };
      }
    }
  });

  return <CustomTimeline items={timelineItems} />;
};
