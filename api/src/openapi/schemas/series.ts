import { OpenAPIV3 } from 'openapi-types';
import { MAX_INTEGER_ID } from '../../constants/database';
import { MAX_ASSIGNABLE_SUBMISSION_RESULTS, MAX_SERIES_DEPTH, MAX_SERIES_SEARCH_RESULTS } from '../../constants/series';
import { paginationRequestQueryParamSchema, paginationResponseSchema } from './pagination';
import { SubmitterSchema } from './upload';

/** One entry of a series path: a series and its name. */
export const SeriesPathItemSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series_id', 'name'],
  properties: {
    series_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' }
  }
};

/** A series path, from the root series down to the series itself. */
export const SeriesPathSchema: OpenAPIV3.SchemaObject = {
  type: 'array',
  items: SeriesPathItemSchema
};

/** The series a request addresses. */
export const SeriesIdPathParam: OpenAPIV3.ParameterObject = {
  in: 'path',
  name: 'seriesId',
  required: true,
  schema: { type: 'integer', minimum: 1, maximum: MAX_INTEGER_ID }
};

/** One series with its contributor, its depth, whether it can take a subseries, and its path. */
export const SeriesDetailResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series'],
  properties: {
    series: {
      type: 'object',
      additionalProperties: false,
      required: [
        'series_id',
        'parent_series_id',
        'contributor_id',
        'contributor_name',
        'name',
        'description',
        'depth',
        'can_have_subseries',
        'path'
      ],
      properties: {
        series_id: { type: 'integer', minimum: 1 },
        parent_series_id: { type: 'integer', minimum: 1, nullable: true },
        contributor_id: { type: 'integer', minimum: 1 },
        contributor_name: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string', nullable: true },
        depth: { type: 'integer', minimum: 1, maximum: MAX_SERIES_DEPTH },
        can_have_subseries: { type: 'boolean' },
        path: SeriesPathSchema
      }
    }
  }
};

/** Query parameters of the administrative series lists: a page, a sort restricted to the listed columns, a keyword. */
export const AdminSeriesListParameters: OpenAPIV3.ParameterObject[] = [
  ...paginationRequestQueryParamSchema.filter((parameter) => parameter.name !== 'sort'),
  {
    in: 'query',
    name: 'sort',
    required: false,
    schema: {
      type: 'string',
      enum: ['name', 'contributor_name', 'subseries_count', 'submission_count'],
      default: 'name'
    }
  },
  {
    in: 'query',
    name: 'keyword',
    required: false,
    schema: { type: 'string', maxLength: 200 },
    description: 'Text a series name must contain, ignoring case.'
  }
];

/** One series as the administrative series lists show it. */
export const AdminSeriesListItemSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: [
    'series_id',
    'name',
    'description',
    'contributor_id',
    'contributor_name',
    'subseries_count',
    'submission_count'
  ],
  properties: {
    series_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' },
    description: { type: 'string', nullable: true },
    contributor_id: { type: 'integer', minimum: 1 },
    contributor_name: { type: 'string' },
    subseries_count: { type: 'integer', minimum: 0 },
    submission_count: { type: 'integer', minimum: 0 }
  }
};

/** One page of an administrative series list. */
export const AdminSeriesListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series', 'pagination'],
  properties: {
    series: { type: 'array', items: AdminSeriesListItemSchema },
    pagination: paginationResponseSchema
  }
};

/** The body of an administrator's request to create a series for any contributor. */
export const CreateAdminSeriesRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['contributorId', 'name', 'parentSeriesId'],
  properties: {
    contributorId: { type: 'integer', minimum: 1, maximum: MAX_INTEGER_ID },
    name: { type: 'string', minLength: 1, maxLength: 200 },
    description: { type: 'string', maxLength: 3000, nullable: true },
    parentSeriesId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_INTEGER_ID,
      nullable: true,
      description: 'The series the new series is created under; null creates a root series.'
    },
    submitters: {
      type: 'array',
      maxItems: 100,
      items: SubmitterSchema,
      description: "People added to the new series' team with the caller."
    }
  }
};

/** One submission of a series with the number of its active uploads. */
export const SubmissionWithUploadCountSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submission_id', 'name', 'submitted_timestamp', 'upload_count'],
  properties: {
    submission_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' },
    submitted_timestamp: { type: 'string' },
    upload_count: { type: 'integer', minimum: 0 }
  }
};

/** One page of the submissions filed directly in a series. */
export const SeriesSubmissionListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submissions', 'pagination'],
  properties: {
    submissions: { type: 'array', items: SubmissionWithUploadCountSchema },
    pagination: paginationResponseSchema
  }
};

/** A submission with the series it is filed in and that series' path; both are null when it is in no series. */
export const SubmissionWithSeriesPathSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submission_id', 'name', 'series_id', 'series_path'],
  properties: {
    submission_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' },
    series_id: { type: 'integer', minimum: 1, nullable: true },
    series_path: { ...SeriesPathSchema, nullable: true }
  }
};

/** The body of a search for submissions that can be added to a series. */
export const AssignableSubmissionSearchRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['keyword'],
  properties: {
    keyword: {
      type: 'string',
      maxLength: 200,
      description:
        "Text a submission's id and name, written '<id> <name>', must contain; an empty keyword matches every submission."
    }
  }
};

/** The submissions that can be added to a series. */
export const AssignableSubmissionListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['submissions'],
  properties: {
    submissions: { type: 'array', maxItems: MAX_ASSIGNABLE_SUBMISSION_RESULTS, items: SubmissionWithSeriesPathSchema }
  }
};

/** The body of a request to file a submission in a series, or in none. */
export const UpdateSubmissionSeriesRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['seriesId'],
  properties: {
    seriesId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_INTEGER_ID,
      nullable: true,
      description: 'The series the submission is filed in; null removes it from its series.'
    },
    fromSeriesId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_INTEGER_ID,
      description:
        'Optional series the caller last saw the submission in. The request is refused when the submission is now in another series.'
    }
  }
};

/** The body of a contributor member's request to create a series for the contributor. */
export const CreateContributorSeriesRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'parentSeriesId'],
  properties: {
    clientId: {
      type: 'string',
      minLength: 1,
      maxLength: 100,
      description:
        "Contributor client ID that owns the new series. When omitted, defaults to the token's clientId or azp. Active membership in the contributor is required."
    },
    name: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: 'Name of the series. Unique, ignoring case, among the active series at its level.'
    },
    description: {
      type: 'string',
      maxLength: 3000,
      nullable: true,
      description: 'Optional description of the series.'
    },
    parentSeriesId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_INTEGER_ID,
      nullable: true,
      description: 'The series the new series is created under; null creates a root series.'
    },
    submitters: {
      type: 'array',
      maxItems: 100,
      items: SubmitterSchema,
      description:
        "Optional people to add, with the caller, to the new series' team. Active existing users are reused and missing users are created."
    }
  }
};

/** The body of a search of a contributor's series. */
export const SeriesSearchRequestSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['keyword'],
  properties: {
    clientId: {
      type: 'string',
      minLength: 1,
      maxLength: 100,
      description:
        "Contributor client ID whose series are searched. When omitted, defaults to the token's clientId or azp. Active membership in the contributor is required."
    },
    keyword: {
      type: 'string',
      maxLength: 200,
      description:
        'Text the series path (the names from the root down, joined by " / ") must contain, ignoring case. An empty keyword lists the first series by path.'
    }
  }
};

/** A series found by a series search, with its path from the root down to itself. */
export const MatchedSeriesSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series_id', 'name', 'path'],
  properties: {
    series_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' },
    path: SeriesPathSchema
  }
};

/** The series found by a series search. */
export const SeriesSearchResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series'],
  properties: {
    series: { type: 'array', maxItems: MAX_SERIES_SEARCH_RESULTS, items: MatchedSeriesSchema }
  }
};

/** A series in the list of the series whose team the caller is on. */
export const AccessibleSeriesListItemSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series_id', 'name', 'contributor_name', 'create_date', 'path'],
  properties: {
    series_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' },
    contributor_name: { type: 'string' },
    create_date: { type: 'string' },
    path: SeriesPathSchema
  }
};

/** One page of the series whose team the caller is on. */
export const AccessibleSeriesListResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series', 'pagination'],
  properties: {
    series: { type: 'array', items: AccessibleSeriesListItemSchema },
    pagination: paginationResponseSchema
  }
};

/** One entry of a series path, flagged with whether the caller is on that series' team. */
export const AccessibleSeriesPathItemSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series_id', 'name', 'is_accessible'],
  properties: {
    series_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' },
    is_accessible: { type: 'boolean' }
  }
};

/** A direct child of a series. */
export const SubseriesSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series_id', 'name', 'description'],
  properties: {
    series_id: { type: 'integer', minimum: 1 },
    name: { type: 'string' },
    description: { type: 'string', nullable: true }
  }
};

/** A series with the subseries and the submissions the caller can open. */
export const AccessibleSeriesResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series', 'subseries', 'submissions'],
  properties: {
    series: {
      type: 'object',
      additionalProperties: false,
      required: [
        'series_id',
        'contributor_id',
        'contributor_name',
        'name',
        'description',
        'depth',
        'can_have_subseries',
        'path'
      ],
      properties: {
        series_id: { type: 'integer', minimum: 1 },
        contributor_id: { type: 'integer', minimum: 1 },
        contributor_name: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string', nullable: true },
        depth: { type: 'integer', minimum: 1, maximum: MAX_SERIES_DEPTH },
        can_have_subseries: { type: 'boolean' },
        path: { type: 'array', items: AccessibleSeriesPathItemSchema }
      }
    },
    subseries: { type: 'array', items: SubseriesSchema },
    submissions: { type: 'array', items: SubmissionWithUploadCountSchema }
  }
};

/** A public series with its path, and its public direct subseries. */
export const PublicSeriesResponseSchema: OpenAPIV3.SchemaObject = {
  type: 'object',
  additionalProperties: false,
  required: ['series', 'subseries'],
  properties: {
    series: {
      type: 'object',
      additionalProperties: false,
      required: ['series_id', 'name', 'description', 'path'],
      properties: {
        series_id: { type: 'integer', minimum: 1 },
        name: { type: 'string' },
        description: { type: 'string', nullable: true },
        path: SeriesPathSchema
      }
    },
    subseries: { type: 'array', items: SubseriesSchema }
  }
};
