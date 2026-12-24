import { OpenAPIV3 } from 'openapi-types';
import { MAX_INTEGER_ID, SYSTEM_IDENTITY_SOURCE } from '../../constants/database';
import {
  RequestedSubmissionUploadDecision,
  SubmissionUploadDecision,
  SubmissionUploadJobStatus
} from '../../models/submission-upload';
import { SubmissionUploadHistoryStatus } from '../../models/submission-upload-decision';

/**
 * Optional identity claims for a person on whose behalf an upload is initiated. BioHub finds or
 * creates each person. Creating a submission adds them, with the authenticated user, to the teams of
 * the submission and its first upload. Uploading to an existing submission adds them, with the
 * authenticated user, to the team of the new upload only.
 */
export const SubmitterSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['guid', 'identifier', 'identitySource'],
  properties: {
    guid: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: "The submitting user's identity provider GUID."
    },
    identifier: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: "The submitting user's username (e.g. IDIR or BCeID username)."
    },
    identitySource: {
      type: 'string',
      enum: [SYSTEM_IDENTITY_SOURCE.IDIR, SYSTEM_IDENTITY_SOURCE.BCEID_BASIC, SYSTEM_IDENTITY_SOURCE.BCEID_BUSINESS],
      description: "The submitting user's identity source."
    }
  }
};

export const CreateSubmissionUploadRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['bytes', 'name', 'description', 'comment'],
  properties: {
    client_id: {
      type: 'string',
      minLength: 1,
      maxLength: 100,
      description:
        "Contributor client ID that owns the new submission. When omitted, defaults to the token's clientId or azp. Active membership in the selected contributor is required; supply client_id when submitting for a different contributor."
    },
    archiveFormat: {
      type: 'string',
      enum: ['tar', 'tar.gz'],
      default: 'tar',
      description: 'Archive format. Upload gzip-compressed bytes unchanged for tar.gz; bytes is the compressed size.'
    },
    bytes: {
      type: 'integer',
      minimum: 1,
      maximum: 10737418240,
      description: 'The expected size of the file to be uploaded in bytes (max 10 GB).'
    },
    name: {
      type: 'string',
      description: 'Name of the submission'
    },
    description: {
      type: 'string',
      description: 'Description of the submission'
    },
    comment: {
      type: 'string',
      description: 'Comments for system administrators about the submission'
    },
    submitters: {
      type: 'array',
      description:
        'Optional people to add, with the caller, to the team of the new submission and of its first upload. Members of the submission team have access to the whole submission: every upload and feature, including secured features. Active existing users are reused and missing users are created. Recipients need not belong to the contributor; adding them does not grant contributor membership.',
      maxItems: 100,
      items: SubmitterSchema
    },
    blueprint_id: {
      type: 'integer',
      description:
        'Optional Blueprint to index this upload against. Must be currently available or be the submission default Blueprint. Defaults to the submission default Blueprint, or the system default Blueprint for a new submission.'
    },
    seriesId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_INTEGER_ID,
      nullable: true,
      description:
        'Optional series to file the new submission in. Must be an active series of the contributor that owns the submission. Omitted or null files the submission in no series.'
    }
  }
};

export const CreateSubmissionUploadResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: [
    'submissionUuid',
    'submissionUploadId',
    'uploadId',
    's3UploadId',
    'uploadArchiveId',
    'key',
    'partCount',
    'presignedUrls'
  ],
  properties: {
    submissionUuid: {
      type: 'string',
      format: 'uuid',
      description: 'UUID of the submission (globally unique identifier).'
    },
    submissionUploadId: {
      type: 'string',
      format: 'uuid',
      description: 'Primary key of the submission_upload record.'
    },
    uploadId: {
      type: 'string',
      format: 'uuid',
      description: 'Internal upload identifier.'
    },
    s3UploadId: {
      type: 'string',
      description: 'AWS S3 multipart upload ID.'
    },
    uploadArchiveId: {
      type: 'string',
      description: 'ID for the upload archive record.'
    },
    key: {
      type: 'string',
      description: 'S3 object key where the upload will be stored.'
    },
    partCount: {
      type: 'integer',
      minimum: 1,
      description: 'Total number of parts required to upload the file.'
    },
    presignedUrls: {
      type: 'array',
      description: 'Presigned URLs for multipart upload.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['partNumber', 'url', 'partSizeBytes'],
        properties: {
          partNumber: {
            type: 'integer',
            minimum: 1
          },
          url: {
            type: 'string',
            format: 'uri'
          },
          partSizeBytes: {
            type: 'integer',
            minimum: 1,
            description: 'Exact byte size for this part upload.'
          }
        }
      }
    }
  }
};

/**
 * Request body for creating a submission upload (POST /submission/:submissionUuid/upload)
 */
export const SubmissionUploadRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['bytes'],
  properties: {
    archiveFormat: {
      type: 'string',
      enum: ['tar', 'tar.gz'],
      default: 'tar',
      description: 'Archive format. Upload gzip-compressed bytes unchanged for tar.gz; bytes is the compressed size.'
    },
    bytes: {
      type: 'integer',
      minimum: 1,
      maximum: 10737418240,
      description: 'The expected size of the file to be uploaded in bytes (max 10 GB).'
    },
    name: {
      type: 'string',
      description: 'Name of the submission.'
    },
    description: {
      type: 'string',
      description: 'Description of the submission.'
    },
    comment: {
      type: 'string',
      description: 'Comments for system administrators about the submission.'
    },
    submitters: {
      type: 'array',
      description:
        'Optional people to add, with the caller, to the team of this upload. They are not added to the team of the submission, and can use their upload access only while they also belong to it. Active existing users are reused and missing users are created. Recipients need not belong to the contributor; adding them does not grant contributor membership.',
      maxItems: 100,
      items: SubmitterSchema
    },
    blueprint_id: {
      type: 'integer',
      description:
        'Optional Blueprint to index this upload against. Must be currently available or be the submission default Blueprint. Defaults to the submission default Blueprint, or the system default Blueprint for a new submission.'
    }
  }
};

/**
 * Response for recording a submission upload decision (PATCH /administrative/.../status)
 */
export const SubmissionUploadDecisionResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submission_upload_id', 'decision'],
  properties: {
    submission_upload_id: {
      type: 'string',
      format: 'uuid',
      description: 'Primary key of the submission_upload record.'
    },
    decision: {
      type: 'string',
      enum: SubmissionUploadDecision.options,
      description:
        'The human review decision on the submission upload. An approval returns approving until its features have been published.'
    }
  }
};

/**
 * One upload in GET /submission/{submissionUuid}/history.
 *
 * The wire values predate the `submission_upload.decision` column and are kept stable for external
 * consumers: `submitted` is the pending decision and `deleted` is a soft-deleted upload.
 */
export const SubmissionUploadStatusHistoryItemSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submissionUploadId', 'status', 'createDate'],
  properties: {
    submissionUploadId: {
      type: 'string',
      format: 'uuid',
      description: 'UUID of the submission_upload record.'
    },
    status: {
      type: 'string',
      enum: SubmissionUploadHistoryStatus.options,
      description:
        'Review state of the upload: submitted=awaiting a decision, approved, denied, deleted=the upload was removed.'
    },
    createDate: {
      type: 'string',
      format: 'date-time',
      description: 'When the upload was created.'
    }
  }
};

export const SubmissionUploadStatusHistoryResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  description: 'Uploads of the submission with their current review state, newest first.',
  required: ['submissionId', 'history'],
  properties: {
    submissionId: {
      type: 'integer',
      minimum: 1,
      description: 'Primary key of the submission record (submission_id).'
    },
    history: {
      type: 'array',
      items: SubmissionUploadStatusHistoryItemSchema
    }
  },
  additionalProperties: false
};

/**
 * One entry of an upload's processing status history
 * (GET /administrative/submission/{submissionId}/upload/{submissionUploadId}/status/history).
 */
export const SubmissionUploadProcessingStatusHistoryItemSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submission_upload_status_id', 'submission_upload_id', 'status', 'create_date'],
  properties: {
    submission_upload_status_id: {
      type: 'integer',
      description: 'Primary key of the submission_upload_status record.'
    },
    submission_upload_id: {
      type: 'string',
      format: 'uuid',
      description: 'Foreign key to the submission_upload record.'
    },
    status: {
      type: 'string',
      enum: SubmissionUploadJobStatus.options,
      description: 'Processing status the upload entered.'
    },
    create_date: {
      type: 'string',
      format: 'date-time',
      description: 'When the upload entered this status.'
    }
  }
};

/**
 * Request body for recording a submission upload decision
 */
export const UpdateSubmissionUploadDecisionRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['decision'],
  properties: {
    decision: {
      type: 'string',
      enum: RequestedSubmissionUploadDecision.options,
      description: 'The new decision for the submission upload; pending clears a prior decision.'
    }
  }
};

/**
 * Request body for re-indexing a submission upload
 */
export const ReindexSubmissionUploadRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['blueprintId'],
  properties: {
    blueprintId: {
      type: 'integer',
      minimum: 1,
      description:
        "Blueprint to index the upload with: the upload's current blueprint, the submission's default blueprint, or an available blueprint."
    }
  }
};

export const SubmissionUploadReviewResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: [
    'submission_upload_review_id',
    'submission_upload_id',
    'name',
    'description',
    'scope',
    'status',
    'requested_by'
  ],
  properties: {
    submission_upload_review_id: { type: 'string', format: 'uuid' },
    submission_upload_id: { type: 'string', format: 'uuid' },
    name: { type: 'string', minLength: 1, maxLength: 100 },
    description: { type: 'string', maxLength: 500, nullable: true },
    scope: { type: 'string', enum: ['validation', 'security'] },
    status: {
      type: 'string',
      enum: ['pending', 'requested', 'in_progress', 'completed', 'blocked', 'skipped', 'cancelled']
    },
    requested_by: { type: 'integer', minimum: 1, nullable: true }
  }
};

export const RequestSubmissionUploadReviewRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'description', 'scope', 'status'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 100 },
    description: { type: 'string', maxLength: 500, nullable: true },
    scope: { type: 'string', enum: ['validation', 'security'] },
    status: {
      type: 'string',
      enum: ['pending', 'requested', 'in_progress', 'completed', 'blocked', 'skipped', 'cancelled']
    }
  }
};

export const UpdateSubmissionUploadReviewRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['status'],
  properties: {
    status: {
      type: 'string',
      enum: ['pending', 'requested', 'in_progress', 'completed', 'blocked', 'skipped', 'cancelled']
    }
  }
};

export const CompleteMultipartUploadRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['s3UploadId', 'key', 'parts'],
  properties: {
    s3UploadId: {
      type: 'string',
      description: 'The s3 upload ID of the upload session.'
    },
    key: {
      type: 'string',
      description: 'The S3 object key used during multipart upload.'
    },
    parts: {
      type: 'array',
      description: 'List of uploaded parts and their corresponding ETags.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['PartNumber', 'ETag'],
        properties: {
          PartNumber: {
            type: 'integer',
            minimum: 1,
            description: 'Part number of the uploaded chunk.'
          },
          ETag: {
            type: 'string',
            description: 'ETag returned by S3 for the uploaded part.'
          }
        }
      }
    }
  }
};

export const CreateTicketUploadSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['file_name', 'byte_size'],
  properties: {
    file_name: {
      type: 'string',
      minLength: 1,
      maxLength: 255,
      description: 'Attachment filename used for markdown link label.'
    },
    byte_size: {
      type: 'integer',
      minimum: 1,
      maximum: 15728640,
      description: 'Attachment file size in bytes.'
    },
    content_type: {
      type: 'string',
      minLength: 1,
      maxLength: 255,
      description: 'Optional attachment content type used for upload metadata.'
    }
  }
};

export const CreateTicketUploadResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['upload_id', 'presigned_upload_url'],
  properties: {
    upload_id: {
      type: 'string',
      format: 'uuid',
      description: 'Upload lifecycle identifier.'
    },
    presigned_upload_url: {
      type: 'string',
      format: 'uri',
      description: 'Presigned PUT URL for direct upload to the quarantine bucket.'
    }
  }
};

export const CompleteTicketUploadSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['status'],
  properties: {
    status: {
      type: 'string',
      enum: ['uploaded'],
      description: 'Marks the upload as completed client-side and triggers async backend processing.'
    }
  }
};

export const ArtifactDownloadResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['signed_url'],
  properties: {
    signed_url: {
      type: 'string',
      format: 'uri',
      description: 'Presigned GET URL for downloading the ticket attachment.'
    }
  }
};
