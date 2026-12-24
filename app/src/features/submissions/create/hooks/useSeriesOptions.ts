import { useQuery } from '@tanstack/react-query';
import { SERIES_SEARCH_KEYWORD_MAX_LENGTH } from 'constants/series';
import { useApi } from 'hooks/useApi';
import useDebouncedValue from 'hooks/useDebouncedValue';
import { ISeriesOption } from 'interfaces/useSeriesApi.interface';
import { useMemo } from 'react';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';

/** The series a series field offers for one contributor, and the state of the search that finds them. */
export interface ISeriesOptions {
  /** The series matching the search, in path order. Empty until the contributor now entered has been searched. */
  options: ISeriesOption[];
  /** Whether a search is waiting for typing to settle, or being loaded. */
  loading: boolean;
  /** The message of a failed search of the contributor now entered; empty otherwise. */
  error: string;
}

/**
 * Searches the series of one contributor once typing of the contributor and the keyword has settled. Results are offered
 * only while they belong to the contributor now entered, so a series of the previous contributor cannot be chosen.
 *
 * @param {string} clientId The contributor's client id as typed; blank for the caller's own client.
 * @param {string} keyword The text a series path must contain; blank to list the first series by path.
 * @returns {ISeriesOptions} The matching series and the state of the search.
 */
export const useSeriesOptions = (clientId: string, keyword: string): ISeriesOptions => {
  const api = useApi();
  const enteredClientId = clientId.trim();
  const enteredKeyword = keyword.trim().slice(0, SERIES_SEARCH_KEYWORD_MAX_LENGTH);
  const searchedClientId = useDebouncedValue(enteredClientId);
  const searchedKeyword = useDebouncedValue(enteredKeyword);

  const query = useQuery({
    queryKey: seriesQueryKeys.options(searchedClientId, searchedKeyword),
    queryFn: ({ signal }) =>
      api.series.searchSeries(
        { ...(searchedClientId ? { clientId: searchedClientId } : {}), keyword: searchedKeyword },
        { signal }
      )
  });

  const isContributorSearched = searchedClientId === enteredClientId;
  const series = query.data?.series;
  const options = useMemo(() => (isContributorSearched && series ? series : []), [isContributorSearched, series]);

  return {
    options,
    loading: !isContributorSearched || searchedKeyword !== enteredKeyword || query.isFetching,
    error: isContributorSearched ? (query.error?.message ?? '') : ''
  };
};
