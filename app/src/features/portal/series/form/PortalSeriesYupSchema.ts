import { SERIES_DESCRIPTION_MAX_LENGTH, SERIES_NAME_MAX_LENGTH, SERIES_SUBMITTERS_MAX_COUNT } from 'constants/series';
import yup from 'utils/YupSchema';

/**
 * Validates the Portal series form: a contributor and a name are required, and the name, the description and the number
 * of submitters keep to the limits the API accepts.
 */
export const PortalSeriesYupSchema = yup.object().shape({
  clientId: yup.string().required('Contributor is required'),
  name: yup
    .string()
    .trim()
    .required('Name is required')
    .max(SERIES_NAME_MAX_LENGTH, `Name must be ${SERIES_NAME_MAX_LENGTH} characters or less`),
  description: yup
    .string()
    .max(SERIES_DESCRIPTION_MAX_LENGTH, `Description must be ${SERIES_DESCRIPTION_MAX_LENGTH} characters or less`),
  submitterGuids: yup
    .array()
    .of(yup.string().required())
    .max(SERIES_SUBMITTERS_MAX_COUNT, `Choose at most ${SERIES_SUBMITTERS_MAX_COUNT} submitters`)
});
