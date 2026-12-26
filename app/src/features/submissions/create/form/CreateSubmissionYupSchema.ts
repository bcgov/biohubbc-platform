import { ISeriesOption } from 'interfaces/useSeriesApi.interface';
import yup from 'utils/YupSchema';

/**
 * Validates the Create Submission form: a name, a description, a comment and a .tar or .tar.gz archive are required. The
 * contributor and the series are optional.
 */
export const SubmissionYupSchema = yup.object().shape({
  clientId: yup.string().trim().max(100),
  series: yup.mixed<ISeriesOption>().nullable(),
  name: yup.string().required('Enter a name for the submission').max(100),
  description: yup.string().max(500).required('Description is required'),
  comment: yup.string().max(500).required('Comment is required'),
  file: yup
    .mixed<File>()
    .required('You must submit a .tar or .tar.gz file')
    .test('fileType', 'Only .tar and .tar.gz files are supported', (value) => {
      return value instanceof File && /\.tar(?:\.gz)?$/i.test(value.name);
    })
});
