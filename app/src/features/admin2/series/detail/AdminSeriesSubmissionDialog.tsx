import { EditDialog } from 'components/dialog/EditDialog';
import { useDialogContext } from 'hooks/useContext';
import { AdminSeriesSubmissionYupSchema } from './AdminSeriesSubmissionYupSchema';
import { AssignableSubmissionAutocomplete } from './AssignableSubmissionAutocomplete';
import { useAddSeriesSubmissionMutation } from './hooks/useAddSeriesSubmissionMutation';
import { useAssignableSubmissionOptions } from './hooks/useAssignableSubmissionOptions';

interface IAdminSeriesSubmissionFormValues {
  /** The id of the chosen submission; null until one is chosen. */
  submissionId: number | null;
}

interface IAdminSeriesSubmissionDialogProps {
  open: boolean;
  /** The series the chosen submission is filed in. */
  seriesId: number;
  /** Closes the dialog: after a cancel, and after the submission is added. */
  onClose: () => void;
}

/**
 * Dialog for adding a submission to a series, using the shared `EditDialog`. Its one field searches the submissions of
 * the series' contributor that are not already in the series. Saving files the chosen submission in the series, moving
 * it out of any other series, and closes the dialog. A failed save is shown in the dialog, which stays open with the
 * chosen submission.
 *
 * @param {IAdminSeriesSubmissionDialogProps} props Whether the dialog is open, the series, and the close handler.
 * @returns {JSX.Element} The add submission dialog.
 */
export const AdminSeriesSubmissionDialog = (props: IAdminSeriesSubmissionDialogProps) => {
  const { open, seriesId, onClose } = props;
  const dialogContext = useDialogContext();
  const submissionOptions = useAssignableSubmissionOptions(seriesId, open);
  const { mutation: addSubmissionMutation, isAdding } = useAddSeriesSubmissionMutation(seriesId);

  const initialValues: IAdminSeriesSubmissionFormValues = { submissionId: null };

  /**
   * Closes the dialog and clears the error of its last save, so that it reopens clean.
   *
   * @returns {void}
   */
  const closeDialog = () => {
    addSubmissionMutation.reset();
    onClose();
  };

  /**
   * Files the chosen submission in the series, then closes the dialog. Ignored while an add from this dialog is being
   * saved, so a double submit sends one request.
   *
   * @param {IAdminSeriesSubmissionFormValues} values The dialog's values, already validated.
   * @returns {void}
   */
  const handleSave = (values: IAdminSeriesSubmissionFormValues) => {
    // The schema requires a submission, so the check only narrows the type.
    if (typeof values.submissionId !== 'number' || isAdding()) {
      return;
    }

    addSubmissionMutation.mutate(values.submissionId, {
      onSuccess: () => {
        dialogContext.setSnackbar({ open: true, snackbarMessage: 'Added the submission to the series' });
        closeDialog();
      }
    });
  };

  return (
    <EditDialog<IAdminSeriesSubmissionFormValues>
      open={open}
      dialogTitle="Add Submission"
      isLoading={addSubmissionMutation.isPending}
      dialogError={addSubmissionMutation.error?.message}
      maxWidth="sm"
      component={{
        element: <AssignableSubmissionAutocomplete submissionOptions={submissionOptions} />,
        initialValues,
        validationSchema: AdminSeriesSubmissionYupSchema
      }}
      onCancel={closeDialog}
      onSave={handleSave}
    />
  );
};
