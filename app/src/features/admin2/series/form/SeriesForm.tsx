import Box from '@mui/material/Box';
import FormHelperText from '@mui/material/FormHelperText';
import Stack from '@mui/material/Stack';
import CustomAutocompleteFormik from 'components/fields/CustomAutocompleteFormik';
import CustomTextFieldFormik from 'components/fields/CustomTextFieldFormik';
import { SERIES_DESCRIPTION_MAX_LENGTH, SERIES_NAME_MAX_LENGTH } from 'constants/series';
import { IContributorOptions } from '../hooks/useContributorOptions';

export interface ISeriesFormValues {
  /** The id of the contributor the series belongs to; null until one is selected. */
  contributorId: number | null;
  name: string;
  description: string;
}

/** The series a subseries is created under. The subseries belongs to the same contributor. */
export interface ISeriesParent {
  series_id: number;
  contributor_id: number;
}

interface ISeriesFormProps {
  /** The contributors the contributor field offers, searched on the server as the user types. */
  contributorOptions: IContributorOptions;
  /** The parent of a subseries, whose contributor the subseries takes; omitted for a root series. */
  parent?: ISeriesParent;
}

/**
 * Series fields: the contributor that owns the series, its name and its description. Rendered inside an `EditDialog`,
 * which owns the Formik state. The contributor field stores the selected contributor's id. A subseries belongs to its
 * parent's contributor, so its form has the name and the description alone.
 *
 * @param {ISeriesFormProps} props The contributor options, and the parent of a subseries.
 * @returns {JSX.Element} The series form fields.
 */
export const SeriesForm = (props: ISeriesFormProps) => {
  const { contributorOptions, parent } = props;
  const { options, searchOptions, loading, error, onSearch, onSelect } = contributorOptions;

  return (
    <Stack gap={2} sx={{ pt: 1 }}>
      {!parent && (
        <Box>
          <CustomAutocompleteFormik<number>
            id="contributorId"
            name="contributorId"
            label="Contributor"
            required
            options={options}
            filterOptions={() => searchOptions}
            getOptionKey={(option) => option.value}
            loading={loading}
            noOptionsText={error ? 'Unable to load contributors' : 'No contributors found'}
            onInputChange={(_event, value, reason) => {
              if (reason === 'input' || reason === 'clear') {
                onSearch(value);
              } else if (reason === 'blur') {
                // Leaving the field discards the typed text, so the search for it ends too.
                onSearch('');
              }
            }}
            onChange={(_event, option) => {
              onSelect(option);
              // A selection ends the search that found it, so the reopened field starts from the unfiltered list.
              onSearch('');
            }}
          />
          {error && <FormHelperText error>{error}</FormHelperText>}
        </Box>
      )}
      <CustomTextFieldFormik
        label="Name"
        name="name"
        required
        slotProps={{ htmlInput: { maxLength: SERIES_NAME_MAX_LENGTH } }}
      />
      <CustomTextFieldFormik
        label="Description"
        name="description"
        multiline
        minRows={3}
        slotProps={{ htmlInput: { maxLength: SERIES_DESCRIPTION_MAX_LENGTH } }}
      />
    </Stack>
  );
};
