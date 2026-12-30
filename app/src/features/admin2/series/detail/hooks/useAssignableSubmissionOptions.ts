import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ICustomAutocompleteOption } from 'components/fields/CustomAutocomplete';
import { ASSIGNABLE_SUBMISSION_KEYWORD_MAX_LENGTH } from 'constants/series';
import { useApi } from 'hooks/useApi';
import { useOptionSearch } from 'hooks/useOptionSearch';
import { appendSelectedOption } from 'utils/autocomplete';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { formatSeriesPath } from 'utils/series';

/** A submission that can be filed in a series, as an autocomplete option. */
export interface IAssignableSubmissionOption extends ICustomAutocompleteOption<number> {
  /** The path of the series the submission is in now, or a note that it is in none. */
  description: string;
}

/** The submissions a submission field offers, and the handlers that keep them in step with what the user types. */
export interface IAssignableSubmissionOptions {
  /** The submissions matching the search, and the selected submission, so its label survives a new search. */
  options: IAssignableSubmissionOption[];
  /** The submissions matching the search, in the server's order: what the open list shows. */
  searchOptions: IAssignableSubmissionOption[];
  /** Whether a search is being loaded. */
  loading: boolean;
  /** The message of a failed search; empty while searches succeed. */
  error: string;
  /** Searches the submissions by id or name once typing has settled. */
  onSearch: (text: string) => void;
  /** Records the selected submission. */
  onSelect: (option: IAssignableSubmissionOption | null) => void;
}

/**
 * Searches the submissions that can be filed in a series while the field that offers them is shown. Each option is a
 * submission's id, labelled with its id and name and described by the path of the series it is in now. The previous
 * results stay listed while a new search loads. The search and the selection start again each time the field is shown.
 *
 * @param {number} seriesId The series to file a submission in.
 * @param {boolean} enabled Whether the field is shown.
 * @returns {IAssignableSubmissionOptions} The submission options and the search and selection handlers.
 */
export const useAssignableSubmissionOptions = (seriesId: number, enabled: boolean): IAssignableSubmissionOptions => {
  const api = useApi();
  const { keyword, selectedOption, onSearch, onSelect } = useOptionSearch<IAssignableSubmissionOption>(
    enabled,
    ASSIGNABLE_SUBMISSION_KEYWORD_MAX_LENGTH
  );

  const query = useQuery({
    queryKey: seriesQueryKeys.assignableSubmissions(seriesId, keyword),
    queryFn: ({ signal }) => api.series.searchAssignableSubmissions(seriesId, keyword, { signal }),
    enabled,
    placeholderData: keepPreviousData
  });

  const searchOptions = (query.data?.submissions ?? []).map((submission) => ({
    value: submission.submission_id,
    label: `${submission.submission_id} ${submission.name}`,
    description: submission.series_path ? formatSeriesPath(submission.series_path) : 'No series'
  }));

  return {
    options: appendSelectedOption(searchOptions, selectedOption),
    searchOptions,
    loading: query.isFetching,
    error: query.error?.message ?? '',
    onSearch,
    onSelect
  };
};
