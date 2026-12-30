import { useQuery } from '@tanstack/react-query';
import { ICustomAutocompleteOption } from 'components/fields/CustomAutocomplete';
import { useApi } from 'hooks/useApi';
import { useOptionSearch } from 'hooks/useOptionSearch';
import { appendSelectedOption } from 'utils/autocomplete';

/** The contributors a contributor field offers, and the handlers that keep them in step with what the user types. */
export interface IContributorOptions {
  /** The contributors matching the search, and the selected contributor, so its label survives a new search. */
  options: ICustomAutocompleteOption<number>[];
  /** The contributors matching the search: what the open list shows. */
  searchOptions: ICustomAutocompleteOption<number>[];
  /** Whether a search is being loaded. */
  loading: boolean;
  /** The message of a failed search; empty while searches succeed. */
  error: string;
  /** Searches the contributors by client id or description once typing has settled. */
  onSearch: (keyword: string) => void;
  /** Records the selected contributor. */
  onSelect: (option: ICustomAutocompleteOption<number> | null) => void;
}

/**
 * Searches the first ten active contributors for a contributor field while its form is shown. Each option is a
 * contributor's id, labelled with its client id. The search and the selection start again each time the form is shown.
 *
 * @param {boolean} enabled Whether the form that holds the field is shown.
 * @returns {IContributorOptions} The contributor options and the search and selection handlers.
 */
export const useContributorOptions = (enabled: boolean): IContributorOptions => {
  const api = useApi();
  const { keyword, selectedOption, onSearch, onSelect } = useOptionSearch<ICustomAutocompleteOption<number>>(enabled);

  const query = useQuery({
    // Under the key prefix the contributor pages refresh, so a contributor they create, rename or end reaches the field.
    queryKey: ['administration', 'contributors', 'options', { keyword }],
    queryFn: ({ signal }) =>
      api.contributors.listContributors(
        { keyword, active_only: true },
        { page: 1, limit: 10, sort: 'client_id', order: 'asc' },
        { signal }
      ),
    enabled
  });

  const searchOptions = (query.data?.contributors ?? []).map((contributor) => ({
    value: contributor.contributor_id,
    label: contributor.client_id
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
