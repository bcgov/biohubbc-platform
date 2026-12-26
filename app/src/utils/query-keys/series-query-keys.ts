import { QUERY_KEY_ROOT } from 'constants/query-keys';
import { ISeriesListParams } from 'interfaces/useSeriesApi.interface';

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
 * Query keys for series, ordered from broad to narrow so that each prefix names the set of queries a change
 * invalidates.
 */
export const seriesQueryKeys = { all, adminLists, adminListScope, adminList };
