import { ICustomAutocompleteOption } from 'components/fields/CustomAutocomplete';
import useDebounce from 'hooks/useDebounce';
import { useEffect, useState } from 'react';

/** The keyword and the selection of a field whose options are searched on the server. */
export interface IOptionSearch<TOption extends ICustomAutocompleteOption<number>> {
  /** The text to search by: trimmed, and changed only once typing has settled. */
  keyword: string;
  /** The selected option, or null when there is none. */
  selectedOption: TOption | null;
  /** Searches by the typed text once typing has settled. */
  onSearch: (text: string) => void;
  /** Records the selected option. */
  onSelect: (option: TOption | null) => void;
}

/**
 * Holds the search text and the selection of a field whose options are searched on the server. The caller runs the
 * query for the keyword. The search and the selection start again each time the field is shown or hidden.
 *
 * @template TOption The type of the field's options.
 * @param {boolean} enabled Whether the field is shown.
 * @param {number} [keywordMaxLength] The longest keyword the endpoint accepts; longer text is cut to it.
 * @returns {IOptionSearch<TOption>} The keyword, the selected option and the handlers that change them.
 */
export const useOptionSearch = <TOption extends ICustomAutocompleteOption<number>>(
  enabled: boolean,
  keywordMaxLength?: number
): IOptionSearch<TOption> => {
  const [keyword, setKeyword] = useState('');
  const [selectedOption, setSelectedOption] = useState<TOption | null>(null);

  const search = useDebounce((text: string) => {
    setKeyword(text.trim().slice(0, keywordMaxLength));
  }, 300);

  useEffect(() => () => search.cancel(), [search, enabled]);

  useEffect(() => {
    setKeyword('');
    setSelectedOption(null);
  }, [enabled]);

  return { keyword, selectedOption, onSearch: search, onSelect: setSelectedOption };
};
