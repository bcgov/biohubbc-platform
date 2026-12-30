import { useQueryClient } from '@tanstack/react-query';
import { EditDialog } from 'components/dialog/EditDialog';
import { IContributorSubmittersResponse, IMyContributor } from 'interfaces/useContributorsApi.interface';
import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { contributorQueryKeys } from 'utils/query-keys/contributor-query-keys';
import { buildPortalSeriesPath } from 'utils/routes';
import { buildSeriesSubmitters } from 'utils/series';
import { IPortalSeriesFormValues, PortalSeriesForm } from '../form/PortalSeriesForm';
import { PortalSeriesYupSchema } from '../form/PortalSeriesYupSchema';
import { useCreateSeriesMutation } from '../hooks/useCreateSeriesMutation';

/** The series a subseries is created under. The subseries belongs to the same contributor, named by its client id. */
export interface IPortalSeriesParent {
  series_id: number;
  contributor_name: string;
}

interface IPortalSeriesDialogProps {
  open: boolean;
  /** The signed-in user's contributors, which a root series can belong to; not used with a parent. */
  contributors?: IMyContributor[];
  /** The series to create a subseries under; omitted to create a root series. */
  parent?: IPortalSeriesParent;
  /** Closes the dialog: after a cancel, and after the series is created. */
  onClose: () => void;
}

/**
 * Dialog for creating a series in the Portal, using the shared `EditDialog`. It asks for one of the user's
 * contributors, preselected when there is only one, a name, an optional description, and optional submitters to add to
 * the new series' team. With a parent, the dialog creates a subseries under it, and the contributor is fixed to the
 * parent's. Saving creates the series, closes the dialog and opens the new series' page. A failed save, such as a name
 * already in use, is shown in the dialog, which stays open with its values.
 *
 * @param {IPortalSeriesDialogProps} props Whether the dialog is open, the user's contributors, the parent of a
 * subseries, and the close handler.
 * @returns {JSX.Element} The series dialog.
 */
export const PortalSeriesDialog = (props: IPortalSeriesDialogProps) => {
  const { open, contributors, parent, onClose } = props;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { createSeries, isPending, error, reset } = useCreateSeriesMutation();

  const parentClientId = parent?.contributor_name;
  const contributorClientIds = useMemo(
    () => (parentClientId ? [parentClientId] : (contributors ?? []).map((contributor) => contributor.client_id)),
    [parentClientId, contributors]
  );

  const initialValues: IPortalSeriesFormValues = {
    clientId: contributorClientIds.length === 1 ? contributorClientIds[0] : '',
    name: '',
    description: '',
    submitterGuids: []
  };

  /**
   * Closes the dialog and clears the error of its last save, so that it reopens clean.
   *
   * @returns {void}
   */
  const closeDialog = () => {
    reset();
    onClose();
  };

  /**
   * Creates the series from the dialog's values, then closes the dialog and opens the new series' page.
   *
   * @param {IPortalSeriesFormValues} values The dialog's values, already validated.
   * @returns {void}
   */
  const handleSave = (values: IPortalSeriesFormValues) => {
    // The schema requires a contributor, so the check only narrows the type.
    if (!values.clientId) {
      return;
    }

    // The members the form offered for this contributor; none when they could not be loaded.
    const members =
      queryClient.getQueryData<IContributorSubmittersResponse>(contributorQueryKeys.submitters(values.clientId))
        ?.submitters ?? [];

    createSeries(
      {
        clientId: values.clientId,
        name: values.name.trim(),
        description: values.description.trim() || null,
        parentSeriesId: parent?.series_id ?? null,
        submitters: buildSeriesSubmitters(values.submitterGuids, members)
      },
      (response) => {
        closeDialog();
        navigate(buildPortalSeriesPath(response.series.series_id));
      }
    );
  };

  return (
    <EditDialog<IPortalSeriesFormValues>
      open={open}
      dialogTitle={parent ? 'Create Subseries' : 'Create Series'}
      dialogSaveButtonLabel="Create"
      isLoading={isPending}
      dialogError={error?.message}
      maxWidth="sm"
      component={{
        element: <PortalSeriesForm contributorClientIds={contributorClientIds} isContributorFixed={Boolean(parent)} />,
        initialValues,
        validationSchema: PortalSeriesYupSchema
      }}
      onCancel={closeDialog}
      onSave={handleSave}
    />
  );
};
