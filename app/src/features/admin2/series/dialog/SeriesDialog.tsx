import { EditDialog } from 'components/dialog/EditDialog';
import { useNavigate } from 'react-router-dom';
import { buildAdminSeriesPath } from 'utils/routes';
import { ISeriesFormValues, SeriesForm } from '../form/SeriesForm';
import { SeriesYupSchema } from '../form/SeriesYupSchema';
import { useContributorOptions } from '../hooks/useContributorOptions';
import { useCreateAdminSeriesMutation } from '../hooks/useCreateAdminSeriesMutation';

interface ISeriesDialogProps {
  open: boolean;
  /** Closes the dialog: after a cancel, and after the series is created. */
  onClose: () => void;
}

/**
 * Dialog for creating a root series: a contributor, a name and an optional description, using the shared
 * `EditDialog`. Saving creates the series, closes the dialog and opens the new series' page. A failed save, such as a
 * name the contributor already uses, is shown in the dialog, which stays open with its values.
 *
 * @param {ISeriesDialogProps} props Whether the dialog is open, and the close handler.
 * @returns {JSX.Element} The series dialog.
 */
export const SeriesDialog = (props: ISeriesDialogProps) => {
  const { open, onClose } = props;
  const navigate = useNavigate();
  const contributorOptions = useContributorOptions(open);
  const { mutation: createSeriesMutation, isCreating } = useCreateAdminSeriesMutation();

  const initialValues: ISeriesFormValues = { contributorId: null, name: '', description: '' };

  /**
   * Closes the dialog and clears the error of its last save, so that it reopens clean.
   *
   * @returns {void}
   */
  const closeDialog = () => {
    createSeriesMutation.reset();
    onClose();
  };

  /**
   * Creates the series from the dialog's values, then closes the dialog and opens the new series' page. Ignored while
   * a create from this dialog is being saved, so a double submit creates one series.
   *
   * @param {ISeriesFormValues} values The dialog's values, already validated.
   * @returns {void}
   */
  const handleSave = (values: ISeriesFormValues) => {
    // The schema requires a contributor, so the check only narrows the type.
    if (typeof values.contributorId !== 'number' || isCreating()) {
      return;
    }

    createSeriesMutation.mutate(
      {
        contributorId: values.contributorId,
        name: values.name.trim(),
        description: values.description.trim() || null,
        parentSeriesId: null
      },
      {
        onSuccess: (response) => {
          closeDialog();
          navigate(buildAdminSeriesPath(response.series.series_id));
        }
      }
    );
  };

  return (
    <EditDialog<ISeriesFormValues>
      open={open}
      dialogTitle="Create Series"
      dialogSaveButtonLabel="Create"
      isLoading={createSeriesMutation.isPending}
      dialogError={createSeriesMutation.error?.message}
      maxWidth="sm"
      component={{
        element: <SeriesForm contributorOptions={contributorOptions} />,
        initialValues,
        validationSchema: SeriesYupSchema
      }}
      onCancel={closeDialog}
      onSave={handleSave}
    />
  );
};
