/**
 * Sorts autocomplete options so selected values are prepended without duplicates.
 *
 * @template T
 * @param {readonly T[]} selectedOptions
 * @param {readonly T[]} remainingOptions
 * @return {T[]}
 */
export const sortAutocompleteOptions = <T extends { value: string | number }>(
  selectedOptions: readonly T[],
  remainingOptions: readonly T[]
): T[] => {
  const selectedValues = new Set(selectedOptions.map((item) => item.value));

  return [...selectedOptions, ...remainingOptions.filter((item) => !selectedValues.has(item.value))];
};

/**
 * Puts the selected option after the options a server search returned, so its label survives a search that does not
 * return it. The selected option is always the same object, whether or not the search returned it: the autocomplete
 * resets the text being typed whenever its selected option becomes another object.
 *
 * @template T
 * @param {readonly T[]} searchOptions The options the search returned.
 * @param {T | null} selectedOption The selected option, or null when there is none.
 * @return {T[]} The search's options without the selected one, then the selected one.
 */
export const appendSelectedOption = <T extends { value: string | number }>(
  searchOptions: readonly T[],
  selectedOption: T | null
): T[] =>
  selectedOption
    ? [...searchOptions.filter((option) => option.value !== selectedOption.value), selectedOption]
    : [...searchOptions];
