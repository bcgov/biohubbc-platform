import CustomAutocomplete from 'components/fields/CustomAutocomplete';
import CustomTextField from 'components/fields/CustomTextField';
import { ISeriesOption } from 'interfaces/useSeriesApi.interface';
import { useMemo, useState } from 'react';
import { appendSelectedOption } from 'utils/autocomplete';
import { formatSeriesPath } from 'utils/series';
import { useSeriesOptions } from '../hooks/useSeriesOptions';

interface ISeriesAutocompleteProps {
  /** The client id of the contributor whose series are offered, as typed; blank for the caller's own client. */
  clientId: string;
  /** The chosen series, or null. */
  value: ISeriesOption | null;
  /** Called with the series the user chooses, or null when the field is cleared. */
  onChange: (series: ISeriesOption | null) => void;
}

/**
 * Optional field for choosing one of a contributor's series, searched on the server as the user types. Each series is
 * listed by its full path, so subseries that share a name can be told apart. The message of a failed search takes the
 * place of the list.
 *
 * @param {ISeriesAutocompleteProps} props The contributor, the chosen series and the change handler.
 * @returns {JSX.Element} The series field.
 */
export const SeriesAutocomplete = (props: ISeriesAutocompleteProps) => {
  const { clientId, value, onChange } = props;
  const [inputValue, setInputValue] = useState('');

  // The autocomplete resets the text being typed whenever its selected option becomes another object, so the option is
  // rebuilt only when the chosen series changes.
  const selectedOption = useMemo(
    () => (value ? { value: value.series_id, label: formatSeriesPath(value.path) } : null),
    [value]
  );

  // The selected option's own label is the selection on display, not a search.
  const keyword = inputValue === selectedOption?.label ? '' : inputValue;
  const { options: series, loading, error } = useSeriesOptions(clientId, keyword);

  const searchOptions = series.map((item) => ({ value: item.series_id, label: formatSeriesPath(item.path) }));

  return (
    <CustomAutocomplete<number>
      id="series"
      data-testid="series"
      options={appendSelectedOption(searchOptions, selectedOption)}
      value={selectedOption}
      inputValue={inputValue}
      filterOptions={() => searchOptions}
      getOptionKey={(option) => option.value}
      isOptionEqualToValue={(option, selected) => option.value === selected.value}
      loading={loading}
      noOptionsText={error || 'No series found'}
      onInputChange={(_event, text) => setInputValue(text)}
      onChange={(_event, option) => onChange(series.find((item) => item.series_id === option?.value) ?? null)}
      renderInput={(params) => <CustomTextField {...params} label="Series" />}
    />
  );
};
