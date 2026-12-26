import { QUERY_KEY_ROOT } from 'constants/query-keys';
import { ISeriesListParams } from 'interfaces/useSeriesApi.interface';
import { ApiPaginationRequestOptions } from 'types/pagination';

/**
 * Key prefix of every series query.
 *
 * @returns The series key prefix.
 */
const all = () => [QUERY_KEY_ROOT.SERIES] as const;

/**
 * Key prefix of every page of every administrative series list: the root series, and the subseries of each series.
 *
 * @returns The administrative series lists key prefix.
 */
const adminLists = () => [...all(), 'admin', 'list'] as const;

/**
 * Key prefix of every page of one administrative series list. Pages that share it list the same series, so a table
 * keeps its rows on screen while it loads another page of the same list.
 *
 * @param {number | null} parentSeriesId The series whose subseries are listed; null for the root series.
 * @returns The administrative series list key prefix.
 */
const adminListScope = (parentSeriesId: number | null) => [...adminLists(), { parentSeriesId }] as const;

/**
 * Key of one page of an administrative series list.
 *
 * @param {number | null} parentSeriesId The series whose subseries are listed; null for the root series.
 * @param {ISeriesListParams} params The name search, page and sort sent.
 * @returns The administrative series list key.
 */
const adminList = (parentSeriesId: number | null, params: ISeriesListParams) =>
  [...adminListScope(parentSeriesId), params] as const;

/**
 * Key of one series' administrative detail: the series with its contributor, depth and path.
 *
 * @param {number} seriesId The series.
 * @returns The administrative series detail key.
 */
const adminDetail = (seriesId: number) => [...all(), 'admin', 'detail', seriesId] as const;

/**
 * Key prefix of every page of the submissions of one series. A table keeps its rows on screen while it loads another
 * page under the same prefix.
 *
 * @param {number} seriesId The series.
 * @returns The administrative series submissions key prefix.
 */
const adminSubmissionsAll = (seriesId: number) => [...all(), 'admin', 'submissions', seriesId] as const;

/**
 * Key of one page of the submissions of a series.
 *
 * @param {number} seriesId The series.
 * @param {ApiPaginationRequestOptions} pagination The page and sort sent.
 * @returns The administrative series submissions key.
 */
const adminSubmissions = (seriesId: number, pagination: ApiPaginationRequestOptions) =>
  [...adminSubmissionsAll(seriesId), pagination] as const;

/**
 * Key of one search of the submissions that can be filed in a series.
 *
 * @param {number} seriesId The series to file a submission in.
 * @param {string} keyword The submission id or name search sent.
 * @returns The assignable submissions key.
 */
const assignableSubmissions = (seriesId: number, keyword: string) =>
  [...all(), 'admin', 'assignable-submissions', seriesId, { keyword }] as const;

/**
 * Key of one search of a contributor's series for a series picker.
 *
 * @param {string} clientId The client id of the contributor searched; an empty string for the caller's own client.
 * @param {string} keyword The series path search sent.
 * @returns The series options key.
 */
const options = (clientId: string, keyword: string) => [...all(), 'options', { clientId, keyword }] as const;

/**
 * Key of the series one submission is filed in.
 *
 * @param {number} submissionId The submission.
 * @returns The submission series key.
 */
const submissionSeries = (submissionId: number) => [...all(), 'submission', submissionId] as const;

/**
 * Key prefix of every page of the signed-in user's series list.
 *
 * @returns The user series lists key prefix.
 */
const userLists = () => [...all(), 'user', 'list'] as const;

/**
 * Key of one page of the signed-in user's series list.
 *
 * @param {ISeriesListParams} params The path search, page and sort sent.
 * @returns The user series list key.
 */
const userList = (params: ISeriesListParams) => [...userLists(), params] as const;

/**
 * Key of one series as its Portal page shows it: the series with the subseries and submissions the signed-in user can
 * open.
 *
 * @param {number} seriesId The series.
 * @returns The user series detail key.
 */
const userDetail = (seriesId: number) => [...all(), 'user', 'detail', seriesId] as const;

/**
 * Key of a series as its public page shows it: its name, description and path, and its public subseries.
 *
 * @param {number} seriesId The series.
 * @returns The public series key.
 */
const publicDetail = (seriesId: number) => [...all(), 'public', seriesId] as const;

/**
 * Query keys for series, ordered from broad to narrow so that each prefix names the set of queries a change
 * invalidates.
 */
export const seriesQueryKeys = {
  all,
  adminLists,
  adminListScope,
  adminList,
  adminDetail,
  adminSubmissionsAll,
  adminSubmissions,
  assignableSubmissions,
  options,
  submissionSeries,
  userLists,
  userList,
  userDetail,
  publicDetail
};
