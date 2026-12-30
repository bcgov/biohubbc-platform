import { UseQueryResult } from '@tanstack/react-query';
import { getPageQueryState } from './page-query';

const redirects = { 403: '/forbidden', 404: '/page-not-found' };

/**
 * Builds the result of a query that failed after it had loaded once.
 *
 * @param {number} status The response status of the failure.
 * @param {boolean} isFetching Whether the query is loading again.
 * @returns {UseQueryResult<string>} The query result.
 */
const buildFailedQuery = (status: number, isFetching: boolean) =>
  ({
    data: 'cached',
    error: Object.assign(new Error('Request failed'), { status }),
    isPending: false,
    isFetching
  }) as unknown as UseQueryResult<string>;

describe('getPageQueryState', () => {
  it.each([
    [403, '/forbidden'],
    [404, '/page-not-found']
  ])('leads a settled %i to its page', (status, path) => {
    expect(getPageQueryState(buildFailedQuery(status, false), redirects).redirectPath).toBe(path);
  });

  it('counts a failure that leads away as loading while the query loads again', () => {
    expect(getPageQueryState(buildFailedQuery(404, true), redirects)).toEqual({
      data: undefined,
      error: null,
      isPending: true,
      redirectPath: null
    });
  });

  it.each([true, false])('reports any other failure beside the cached data (loading again: %s)', (isFetching) => {
    const query = buildFailedQuery(500, isFetching);

    expect(getPageQueryState(query, redirects)).toEqual({
      data: 'cached',
      error: query.error,
      isPending: false,
      redirectPath: null
    });
  });
});
