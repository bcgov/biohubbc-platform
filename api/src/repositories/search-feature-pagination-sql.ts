import { Knex } from 'knex';
import { ApiValidationError } from '../errors/api-error';
import {
  SearchFeatureSort,
  type SearchFeatureCursor,
  type SearchFeatureQueryOptions
} from '../models/search-feature-pagination';
import { ApiCursorPaginationOptions } from '../zod-schema/pagination';

/**
 * Returns the opposite SQL sort direction.
 *
 * @example
 * `invertOrder('asc')` returns `'desc'`; `invertOrder('desc')` returns `'asc'`.
 *
 * @param {'asc' | 'desc'} order - Sort direction to reverse.
 * @return {'asc' | 'desc'} Opposite sort direction.
 */
const invertOrder = (order: 'asc' | 'desc'): 'asc' | 'desc' => (order === 'asc' ? 'desc' : 'asc');

/**
 * Applies stable keyset ordering, an optional cursor boundary, and an optional page limit.
 *
 * @example
 * `{ sort: 'create_date', order: 'desc', boundary: nextCursor, limit: 25 }` applies a descending tuple boundary on
 * `(create_date, submission_feature_id)`, orders by both columns, and limits the query to 25 rows. A previous-page
 * boundary reverses traversal so the adjacent rows can be fetched efficiently; the caller restores display order.
 *
 * @param {Knex.QueryBuilder} query - Anchor query to paginate.
 * @param {string} tableAlias - Alias qualifying the sortable anchor columns.
 * @param {SearchFeatureQueryOptions} [options] - Validated ordering, cursor boundary, and page limit.
 * @return {void}
 */
export function applySearchQueryOptions(
  query: Knex.QueryBuilder,
  tableAlias: string,
  options?: SearchFeatureQueryOptions
): void {
  if (!options) {
    return;
  }

  const isPreviousPage = options.boundary?.direction === 'previous';
  const traversalOrder = isPreviousPage ? invertOrder(options.order) : options.order;

  if (options.boundary) {
    applySearchCursor(query, tableAlias, options.sort, traversalOrder, options.boundary);
  }

  query.orderBy(`${tableAlias}.${options.sort}`, traversalOrder);

  if (options.sort !== 'submission_feature_id') {
    query.orderBy(`${tableAlias}.submission_feature_id`, traversalOrder);
  }

  if (options.limit) {
    query.limit(options.limit);
  }
}

/**
 * Applies the exclusive keyset boundary represented by a search cursor.
 *
 * @example
 * ID sort ascending with cursor ID 100 adds `submission_feature_id > 100`.
 * Creation-date sort descending adds `(create_date, submission_feature_id) < (?, ?)` so equal timestamps resume from
 * the unique feature-ID tie-breaker without gaps or duplicates.
 *
 * @param {Knex.QueryBuilder} query - Query receiving the cursor predicate.
 * @param {string} tableAlias - Alias qualifying the cursor columns.
 * @param {SearchFeatureSort} sort - Active sort column.
 * @param {'asc' | 'desc'} order - Traversal direction for the primary sort column.
 * @param {SearchFeatureCursor} cursor - Decoded exclusive boundary.
 * @return {void}
 */
function applySearchCursor(
  query: Knex.QueryBuilder,
  tableAlias: string,
  sort: SearchFeatureSort,
  order: 'asc' | 'desc',
  cursor: SearchFeatureCursor
): void {
  const sortOperator = order === 'asc' ? '>' : '<';

  if (sort === 'submission_feature_id') {
    query.whereRaw(`?? ${sortOperator} ?`, [`${tableAlias}.submission_feature_id`, cursor.submission_feature_id]);
    return;
  }

  query.whereRaw(`(??, ??) ${sortOperator} (?, ?)`, [
    `${tableAlias}.create_date`,
    `${tableAlias}.submission_feature_id`,
    cursor.create_date,
    cursor.submission_feature_id
  ]);
}

/**
 * Applies stable SQL-side ordering for expression search results.
 *
 * @example
 * Sorting by `create_date DESC` adds `submission_feature_id DESC` as a deterministic tie-breaker. Sorting directly by
 * `submission_feature_id` adds no second order column because the primary key is already unique.
 *
 * @param {Knex.QueryBuilder} query - Search query
 * @param {string} tableAlias - Table alias used to qualify sortable columns.
 * @param {SearchFeatureQueryOptions} options - Cursor pagination and sort options
 * @return {Knex.QueryBuilder} Query with stable ordering applied
 */
export function applySearchFeatureOrder(
  query: Knex.QueryBuilder,
  tableAlias: string,
  options: SearchFeatureQueryOptions
): Knex.QueryBuilder {
  query.orderBy(`${tableAlias}.${options.sort}`, options.order);

  if (options.sort !== 'submission_feature_id') {
    query.orderBy(`${tableAlias}.submission_feature_id`, options.order);
  }

  return query;
}

/**
 * Resolves the supported database sort and order for a feature search.
 *
 * Relevance currently has no variable score, so it uses stable feature-ID
 * ordering. Explicit ID and creation-date sorts retain their requested order.
 *
 * @example
 * An omitted sort or `relevancy_score` returns `{ sort: 'submission_feature_id', order: 'asc' }`.
 * `{ sort: 'create_date', order: 'desc' }` remains unchanged after validation.
 *
 * @param {ApiCursorPaginationOptions} [cursorPagination] - Requested cursor pagination and sorting
 * @return {{ sort: SearchFeatureSort; order: 'asc' | 'desc' }} Validated database sort definition
 */
function getSearchFeatureSort(cursorPagination?: ApiCursorPaginationOptions): {
  sort: SearchFeatureSort;
  order: 'asc' | 'desc';
} {
  if (!cursorPagination?.sort || cursorPagination.sort === 'relevancy_score') {
    return { sort: 'submission_feature_id', order: 'asc' };
  }

  const sort = SearchFeatureSort.safeParse(cursorPagination.sort);
  if (!sort.success) {
    throw new ApiValidationError('Unsupported search result sort field');
  }

  return {
    sort: sort.data,
    order: cursorPagination.order
  };
}

/**
 * Builds the normalized query options used to page the feature-ID subquery before hydration.
 *
 * The request boundary is already decoded and validated at the HTTP boundary. Only positional
 * values needed by the active sort are used to resume the query.
 *
 * @example
 * Input: `{ limit: 25, sort: 'create_date', order: 'desc', boundary }`
 * Output: `{ limit: 25, sort: 'create_date', order: 'desc', boundary }`
 *
 * Relevancy sorting is resolved earlier to stable feature-ID ordering because expression search currently has no
 * variable relevance score.
 *
 * @param {ApiCursorPaginationOptions} [cursorPagination] - Requested cursor pagination and sorting
 * @return {SearchFeatureQueryOptions} Database sort, boundary, and optional page limit
 */
export function getSearchFeatureQueryOptions(cursorPagination?: ApiCursorPaginationOptions): SearchFeatureQueryOptions {
  const sort = getSearchFeatureSort(cursorPagination);

  return {
    ...sort,
    ...(cursorPagination?.boundary && { boundary: cursorPagination.boundary }),
    ...(cursorPagination?.limit && { limit: cursorPagination.limit })
  };
}
