import { SERIES_DESCRIPTION_MAX_LENGTH, SERIES_NAME_MAX_LENGTH } from 'constants/series';
import yup from 'utils/YupSchema';

/**
 * Validates the series form: a contributor and a name are required, and the name and description keep to the lengths the
 * API accepts.
 */
export const SeriesYupSchema = yup.object().shape({
  contributorId: yup.number().required('Contributor is required'),
  name: yup
    .string()
    .trim()
    .required('Name is required')
    .max(SERIES_NAME_MAX_LENGTH, `Name must be ${SERIES_NAME_MAX_LENGTH} characters or less`),
  description: yup
    .string()
    .max(SERIES_DESCRIPTION_MAX_LENGTH, `Description must be ${SERIES_DESCRIPTION_MAX_LENGTH} characters or less`)
});
