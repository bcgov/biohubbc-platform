import { ICreateSubmissionForm } from 'features/submissions/create/form/CreateSubmissionForm.interface';

/** Sort applied to submission lists before the user picks one: most recently submitted first. */
export const SUBMISSIONS_LIST_DEFAULT_SORT = { field: 'submitted_timestamp', sort: 'desc' } as const;

/** The Create Submission form before anything is entered: the signed-in client, no series and no archive. */
export const CREATE_SUBMISSION_INITIAL_VALUES: ICreateSubmissionForm = {
  clientId: '',
  series: null,
  name: '',
  description: '',
  comment: '',
  file: null as unknown as File
};
