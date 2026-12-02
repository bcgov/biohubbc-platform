import { OpenAPIV3 } from 'openapi-types';
import { DownloadStatusZod } from '../../models/download-status';
import { DownloadVersionDecision } from '../../models/download-version';
import { SubmissionUploadDecision, SubmissionUploadJobStatus } from '../../models/submission-upload';
import { DataRequestResponseSchema } from './data-request';
import { paginationResponseSchema } from './pagination';
import { TagSummarySchema } from './tag';
import { TicketSystemUserWithUserSchema } from './ticket-system-user';
import { SubmissionUploadReviewResponseSchema } from './upload';

const TicketPriorityEnum = ['low', 'medium', 'high', 'critical'];
const TicketStatusEnum = ['open', 'closed'];
const SubmissionUploadJobStatusEnum = SubmissionUploadJobStatus.options;
const SubmissionUploadDecisionEnum = SubmissionUploadDecision.options;
const SubmissionValidationStatusEnum = ['pending', 'started', 'completed', 'invalid', 'failed'];

export const TicketArtifactSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['ticket_artifact_id', 'ticket_id', 'artifact_id', 'record_end_date', 'create_date', 'object_key'],
  properties: {
    ticket_artifact_id: { type: 'string', format: 'uuid' },
    ticket_id: { type: 'string', format: 'uuid' },
    artifact_id: { type: 'string', format: 'uuid' },
    record_end_date: { type: 'string', format: 'date-time', nullable: true },
    create_date: { type: 'string', format: 'date-time' },
    object_key: { type: 'string', description: 'Artifact object storage key.' }
  }
};

const TicketSubmissionValidationSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submission_validation_id', 'job_id', 'status', 'metadata', 'started_at', 'ended_at', 'create_date'],
  properties: {
    submission_validation_id: { type: 'integer' },
    job_id: { type: 'string' },
    status: { type: 'string', enum: SubmissionValidationStatusEnum },
    metadata: {
      type: 'object',
      nullable: true,
      additionalProperties: true
    },
    started_at: { type: 'string', format: 'date-time', nullable: true },
    ended_at: { type: 'string', format: 'date-time', nullable: true },
    create_date: { type: 'string', format: 'date-time' }
  }
};

const TicketSubmissionUploadSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: [
    'submission_upload_id',
    'submission_id',
    'upload_id',
    'create_date',
    'submission_name',
    'submission_description',
    'submission_comment',
    'submitted_by_identifier',
    'upload_status',
    'decision',
    'validation',
    'reviews'
  ],
  properties: {
    submission_upload_id: { type: 'string', format: 'uuid' },
    submission_id: { type: 'integer', minimum: 1 },
    upload_id: { type: 'string', format: 'uuid' },
    create_date: { type: 'string', format: 'date-time' },
    submission_name: { type: 'string', nullable: true },
    submission_description: { type: 'string', nullable: true },
    submission_comment: { type: 'string', nullable: true },
    submitted_by_identifier: { type: 'string', nullable: true },
    upload_status: { type: 'string', enum: SubmissionUploadJobStatusEnum },
    decision: { type: 'string', enum: SubmissionUploadDecisionEnum },
    validation: { ...TicketSubmissionValidationSchema, nullable: true },
    reviews: {
      type: 'object',
      additionalProperties: false,
      required: ['validation', 'security'],
      properties: {
        validation: { type: 'array', items: SubmissionUploadReviewResponseSchema },
        security: { type: 'array', items: SubmissionUploadReviewResponseSchema }
      }
    }
  }
};

const TicketDownloadVersionSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  description: 'A download version linked to the ticket (a data release).',
  additionalProperties: false,
  required: ['download_version_id', 'download_id', 'name', 'status', 'decision', 'create_date', 'feature_type_counts'],
  properties: {
    download_version_id: { type: 'string', format: 'uuid' },
    download_id: { type: 'string', format: 'uuid' },
    name: { type: 'string', description: "The name of the download's policy." },
    status: { type: 'string', enum: DownloadStatusZod.options, description: "The version's build status." },
    decision: { type: 'string', enum: DownloadVersionDecision.options },
    create_date: { type: 'string' },
    feature_type_counts: {
      type: 'array',
      description:
        'The feature count of each feature type file the build has written. Empty until the build writes a file.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['feature_type_name', 'feature_count'],
        properties: {
          feature_type_name: { type: 'string' },
          feature_count: { type: 'integer', minimum: 0 }
        }
      }
    }
  }
};

export const TicketCommentSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['ticket_comment_id', 'ticket_id', 'user_identifier', 'create_date', 'comment', 'artifacts'],
  properties: {
    ticket_comment_id: { type: 'string', format: 'uuid' },
    ticket_id: { type: 'string', format: 'uuid' },
    user_identifier: { type: 'string' },
    create_date: { type: 'string', format: 'date-time' },
    comment: {
      type: 'string',
      description: 'Markdown-formatted comment text'
    },
    artifacts: {
      type: 'array',
      description: 'Active ticket artifacts referenced by this comment markdown.',
      items: TicketArtifactSchema
    }
  }
};

export const TicketReferenceSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: [
    'ticket_reference_id',
    'source_ticket_id',
    'source_ticket_slug',
    'source_ticket_subject',
    'target_ticket_id',
    'target_ticket_slug',
    'target_ticket_subject',
    'relationship',
    'user_identifier',
    'create_date'
  ],
  properties: {
    ticket_reference_id: { type: 'string', format: 'uuid' },
    source_ticket_id: { type: 'string', format: 'uuid' },
    source_ticket_slug: { type: 'string', minLength: 8, maxLength: 8, pattern: String.raw`^\d{8}$` },
    source_ticket_subject: { type: 'string', maxLength: 100 },
    target_ticket_id: { type: 'string', format: 'uuid' },
    target_ticket_slug: { type: 'string', minLength: 8, maxLength: 8, pattern: String.raw`^\d{8}$` },
    target_ticket_subject: { type: 'string', maxLength: 100 },
    relationship: {
      type: 'string',
      enum: ['blocks', 'blocked_by', 'duplicates', 'duplicate_of', 'relates_to', 'resolves', 'resolved_by']
    },
    user_identifier: { type: 'string' },
    create_date: { type: 'string', format: 'date-time' }
  }
};

export const TicketSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['ticket_id', 'ticket_slug', 'subject', 'team_id', 'create_date', 'priority', 'status'],
  properties: {
    ticket_id: { type: 'string', format: 'uuid' },
    ticket_slug: { type: 'string', minLength: 8, maxLength: 8, pattern: String.raw`^\d{8}$` },
    subject: { type: 'string', maxLength: 100 },
    description: { type: 'string', maxLength: 2000, nullable: true },
    team_id: { type: 'string', format: 'uuid' },
    create_date: { type: 'string', format: 'date-time' },
    priority: { type: 'string', enum: TicketPriorityEnum },
    status: { type: 'string', enum: TicketStatusEnum }
  }
};

export const TicketWithHistorySchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: [
    'ticket_id',
    'ticket_slug',
    'subject',
    'team_id',
    'create_date',
    'priority',
    'status',
    'statuses',
    'comments',
    'references',
    'data_requests',
    'submission_uploads',
    'download_versions',
    'ticket_system_users'
  ],
  properties: {
    ticket_id: { type: 'string', format: 'uuid' },
    ticket_slug: { type: 'string', minLength: 8, maxLength: 8, pattern: String.raw`^\d{8}$` },
    subject: { type: 'string', maxLength: 100 },
    description: { type: 'string', maxLength: 2000, nullable: true },
    team_id: { type: 'string', format: 'uuid' },
    create_date: { type: 'string', format: 'date-time' },
    priority: { type: 'string', enum: TicketPriorityEnum },
    status: { type: 'string', enum: TicketStatusEnum },
    statuses: {
      description: 'Status change history for the ticket.',
      type: 'array',
      items: {
        type: 'object',
        required: ['ticket_status_id', 'ticket_id', 'user_identifier', 'create_date', 'status'],
        properties: {
          ticket_status_id: { type: 'string', format: 'uuid' },
          ticket_id: { type: 'string', format: 'uuid' },
          user_identifier: { type: 'string' },
          create_date: { type: 'string', format: 'date-time' },
          status: { type: 'string', enum: TicketStatusEnum }
        }
      }
    },
    comments: {
      type: 'array',
      items: TicketCommentSchema
    },
    references: {
      type: 'array',
      items: TicketReferenceSchema
    },
    data_requests: {
      type: 'array',
      items: DataRequestResponseSchema
    },
    submission_uploads: {
      type: 'array',
      items: TicketSubmissionUploadSchema
    },
    download_versions: {
      description:
        "Download versions linked to the ticket (its data releases). Returned to system administrators and members of the ticket's team; deciding one is for system administrators only.",
      type: 'array',
      items: TicketDownloadVersionSchema
    },
    ticket_system_users: {
      type: 'array',
      items: TicketSystemUserWithUserSchema
    }
  }
};

export const CreateTicketRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'description', 'priority'],
  properties: {
    subject: { type: 'string', maxLength: 100 },
    description: { type: 'string', maxLength: 2000, nullable: true },
    priority: { type: 'string', enum: TicketPriorityEnum }
  }
};

export const UpdateTicketRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  properties: {
    subject: { type: 'string', maxLength: 100 },
    description: { type: 'string', maxLength: 2000, nullable: true },
    priority: { type: 'string', enum: TicketPriorityEnum },
    status: { type: 'string', enum: TicketStatusEnum }
  }
};

export const UpdateTicketStatusRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['status'],
  properties: {
    status: { type: 'string', enum: TicketStatusEnum }
  }
};

export const CreateTicketCommentRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['comment'],
  properties: {
    comment: {
      type: 'string',
      minLength: 1,
      maxLength: 3000,
      description: 'Markdown-formatted comment text'
    }
  }
};

export const UpdateTicketCommentRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['comment'],
  properties: {
    comment: {
      type: 'string',
      minLength: 1,
      maxLength: 3000,
      description: 'Markdown-formatted comment text'
    }
  }
};

export const CreateTicketReferenceRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['references'],
  properties: {
    references: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target_ticket_id', 'relationship'],
        properties: {
          target_ticket_id: { type: 'string', format: 'uuid' },
          relationship: {
            type: 'string',
            enum: ['blocks', 'blocked_by', 'duplicates', 'duplicate_of', 'relates_to', 'resolves', 'resolved_by']
          }
        }
      }
    }
  }
};

export const TicketStatusSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['ticket_status_id', 'ticket_id', 'user_identifier', 'create_date', 'status'],
  properties: {
    ticket_status_id: { type: 'string', format: 'uuid' },
    ticket_id: { type: 'string', format: 'uuid' },
    user_identifier: { type: 'string' },
    create_date: { type: 'string', format: 'date-time' },
    status: { type: 'string', enum: TicketStatusEnum }
  }
};

export const TicketListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['tickets', 'pagination'],
  properties: {
    tickets: {
      type: 'array',
      items: TicketSchema
    },
    pagination: paginationResponseSchema
  }
};

/**
 * Admin-only ticket row: the ticket fields plus its active tags. Never returned by portal endpoints.
 */
export const TicketWithTagsSchema: OpenAPIV3.SchemaObject = {
  ...TicketSchema,
  required: [...(TicketSchema.required ?? []), 'tags'],
  properties: {
    ...TicketSchema.properties,
    tags: { type: 'array', items: TagSummarySchema }
  }
};

export const AdminTicketListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['tickets', 'pagination'],
  properties: {
    tickets: {
      type: 'array',
      items: TicketWithTagsSchema
    },
    pagination: paginationResponseSchema
  }
};

export const TicketArtifactListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  required: ['artifacts', 'pagination'],
  properties: {
    artifacts: {
      type: 'array',
      items: TicketArtifactSchema
    },
    pagination: paginationResponseSchema
  }
};
