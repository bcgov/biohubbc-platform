import { z } from 'zod';
import { ApiConflictError, ApiExecuteSQLError } from '../errors/api-error';

/**
 * PostgreSQL error codes for a statement that lost a contest for a lock: it waited longer than
 * `lock_timeout` (55P03, lock_not_available), or was chosen to break a deadlock (40P01,
 * deadlock_detected). The transaction is aborted and nothing it did is kept, so the caller can retry.
 */
const LOCK_CONTENTION_ERROR_CODES = new Set(['55P03', '40P01']);

/**
 * An asynchronous wrapper function that will catch any exceptions thrown by the wrapped function
 *
 * @param fn the function to be wrapped
 * @returns Promise<WrapperReturn> A Promise with the wrapped functions return value
 */
export const asyncErrorWrapper =
  <WrapperArgs extends any[], WrapperReturn>(fn: (...args: WrapperArgs) => Promise<WrapperReturn>) =>
  async (...args: WrapperArgs): Promise<WrapperReturn> => {
    try {
      return await fn(...args);
    } catch (err) {
      throw parseError(err);
    }
  };

/**
 * A synchronous wrapper function that will catch any exceptions thrown by the wrapped function
 *
 * @param fn the function to be wrapped
 * @returns WrapperReturn The wrapped functions return value
 */
export const syncErrorWrapper =
  <WrapperArgs extends any[], WrapperReturn>(fn: (...args: WrapperArgs) => WrapperReturn) =>
  (...args: WrapperArgs): WrapperReturn => {
    try {
      return fn(...args);
    } catch (err) {
      throw parseError(err);
    }
  };

/**
 * This function parses the passed in error and translates them into a human readable error
 *
 * @param error error to be parsed
 * @returns an error to throw
 */
const parseError = (error: any) => {
  if (error instanceof z.ZodError) {
    throw new ApiExecuteSQLError('SQL response failed schema check', [error as Record<string, any>]);
  }

  if (error.message === 'CONCURRENCY_EXCEPTION') {
    // error thrown by DB trigger based on revision_count
    // will be thrown if an update sends a revision_count that another update has since raised
    throw new ApiConflictError('This record has changed since it was loaded. Reload it and try again.', [error]);
  }

  if (LOCK_CONTENTION_ERROR_CODES.has(error.code)) {
    // Another transaction holds a row this one needs. Answered as a conflict (409) the caller can retry,
    // not as a server error.
    throw new ApiConflictError('Another change to the same data is in progress. Try again in a moment.', [error]);
  }

  // Generic error thrown if not captured above
  throw new ApiExecuteSQLError('Failed to execute SQL', [error]);
};
