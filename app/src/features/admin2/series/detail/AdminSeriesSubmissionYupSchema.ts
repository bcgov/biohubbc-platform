import yup from 'utils/YupSchema';

/**
 * Validates the add submission form: a submission must be chosen.
 */
export const AdminSeriesSubmissionYupSchema = yup.object().shape({
  submissionId: yup.number().required('Select a submission')
});
