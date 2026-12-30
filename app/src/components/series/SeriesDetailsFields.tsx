import CustomTextFieldFormik from 'components/fields/CustomTextFieldFormik';
import { SERIES_DESCRIPTION_MAX_LENGTH, SERIES_NAME_MAX_LENGTH } from 'constants/series';

/**
 * Name and description fields of a series form, each limited to the length the API accepts. Rendered inside a Formik
 * form whose values have `name` and `description`.
 *
 * @returns {JSX.Element} The two fields.
 */
export const SeriesDetailsFields = () => {
  return (
    <>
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
    </>
  );
};
