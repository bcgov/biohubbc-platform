import { UseQueryResult } from '@tanstack/react-query';
import { APIError } from 'hooks/api/useAxios';

/** What a page shows of the query that loads its record. */
export interface IPageQueryState<TData> {
  data: TData | undefined;
  error: Error | null;
  /** Whether the page shows its loading state. */
  isPending: boolean;
  /** The page the failed load leads to, or null when the user stays. */
  redirectPath: string | null;
}

/**
 * Reads the query that loads a page's record, for a page that some failures lead away from. A cached query keeps the
 * error of its last load, so a user who returns to the page starts with it while the record loads again. Such a failure
 * counts as loading until that load settles: redirecting on it would leave the page and cancel the load that could
 * have found the record. Every other failure is reported as the query holds it.
 *
 * @template TData The type of the query's data.
 * @param {UseQueryResult<TData>} query The query that loads the page's record.
 * @param {Partial<Record<number, string>>} redirects The path each response status leads to.
 * @returns {IPageQueryState<TData>} What the page shows, and where it leads.
 */
export const getPageQueryState = <TData>(
  query: UseQueryResult<TData>,
  redirects: Partial<Record<number, string>>
): IPageQueryState<TData> => {
  const status = (query.error as APIError | null)?.status;
  const redirectPath = (status && redirects[status]) || null;

  if (redirectPath && query.isFetching) {
    return { data: undefined, error: null, isPending: true, redirectPath: null };
  }

  return { data: query.data, error: query.error, isPending: query.isPending, redirectPath };
};
