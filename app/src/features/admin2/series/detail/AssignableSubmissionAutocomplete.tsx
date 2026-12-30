import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import ListItemText from '@mui/material/ListItemText';
import CustomAutocompleteFormik from 'components/fields/CustomAutocompleteFormik';
import { IAssignableSubmissionOptions } from './hooks/useAssignableSubmissionOptions';

interface IAssignableSubmissionAutocompleteProps {
  /** The submissions the field offers, searched on the server as the user types. */
  submissionOptions: IAssignableSubmissionOptions;
}

/**
 * Field for choosing the submission to file in a series. The open list shows what the server's search returned, as
 * returned: each submission's id and name above the path of the series it is in now. Rendered inside an `EditDialog`,
 * which owns the Formik state; the chosen submission's id is stored in the `submissionId` field.
 *
 * @param {IAssignableSubmissionAutocompleteProps} props The submission options.
 * @returns {JSX.Element} The submission field, with the message of a failed search under it.
 */
export const AssignableSubmissionAutocomplete = (props: IAssignableSubmissionAutocompleteProps) => {
  const { options, searchOptions, loading, error, onSearch, onSelect } = props.submissionOptions;

  return (
    <Box sx={{ pt: 1, minWidth: { sm: 480 } }}>
      <CustomAutocompleteFormik<number>
        id="submissionId"
        name="submissionId"
        label="Submission"
        required
        options={options}
        filterOptions={() => searchOptions}
        getOptionKey={(option) => option.value}
        renderOption={(optionProps, option) => {
          const { key, ...itemProps } = optionProps;
          const description = options.find((item) => item.value === option.value)?.description;
          return (
            <li key={key} {...itemProps}>
              <ListItemText primary={option.label} secondary={description} />
            </li>
          );
        }}
        loading={loading}
        noOptionsText={error ? 'Unable to load submissions' : 'No submissions found'}
        onInputChange={(_event, value, reason) => {
          if (reason === 'input' || reason === 'clear') {
            onSearch(value);
          } else if (reason === 'blur') {
            // Leaving the field discards the typed text, so the search for it ends too.
            onSearch('');
          }
        }}
        onChange={(_event, option) => {
          onSelect(options.find((item) => item.value === option?.value) ?? null);
          // A selection ends the search that found it, so the reopened field starts from the unfiltered list.
          onSearch('');
        }}
      />
      {error && (
        <Alert severity="error" sx={{ mt: 1 }}>
          {error}
        </Alert>
      )}
    </Box>
  );
};
