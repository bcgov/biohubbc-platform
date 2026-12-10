import { mdiDotsVertical, mdiMagnify, mdiPencilOutline, mdiTrashCanOutline } from '@mdi/js';
import Icon from '@mdi/react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import InputAdornment from '@mui/material/InputAdornment';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { ServerPaginatedDataGrid } from 'components/data-grid/ServerPaginatedDataGrid';
import { EditDialog } from 'components/dialog/EditDialog';
import { PageSection } from 'components/section/PageSection';
import { CustomMenuIconButton } from 'components/toolbar/ActionToolbars';
import { DATE_FORMAT } from 'constants/dateTimeFormats';
import { POLICY_STATUS_COLORS, POLICY_STATUS_LABELS } from 'constants/policy';
import { ISnackbarProps } from 'contexts/dialogContext';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { IPolicyDetail } from 'interfaces/usePoliciesApi.interface';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { IServerPaginationProps } from 'types/pagination';
import { getFormattedDate } from 'utils/Utils';
import yup from 'utils/YupSchema';
import { CreatePolicyForm } from './CreatePolicyForm';
import { EditPolicyDialog } from './EditPolicyDialog';
import { ICreatePolicyFormValues, IPolicyFormValues } from './PolicyForm.interface';

const createPolicyFormYupSchema = yup.object().shape({
  name: yup.string().required('Policy name is required'),
  description: yup.string()
});

/**
 * Props for the PoliciesContainer component.
 */
export interface IPoliciesContainerProps extends IServerPaginationProps {
  /** Array of policies to display in the table */
  policies: IPolicyDetail[];
  /** Callback to refresh the policies list after create/update/delete */
  refresh: () => void;
  /** Current search term for filtering policies */
  searchTerm: string;
  /** Callback when search term changes */
  onSearch: (term: string) => void;
}

/**
 * Table component to display and manage a list of policies.
 *
 * Provides functionality to:
 * - View policies in a paginated table
 * - Search policies by name
 * - Create new policies via dialog
 * - Edit existing policies via dialog
 * - Delete policies with confirmation
 *
 * @param {IPoliciesContainerProps} props - Component props
 * @returns {React.ReactElement} The policies list component
 */
export const PoliciesContainer = (props: IPoliciesContainerProps) => {
  const biohubApi = useApi();
  const navigate = useNavigate();
  const { policies, rowCount, paginationModel, setPaginationModel, sortModel, setSortModel } = props;

  const dialogContext = useDialogContext();

  const [openAddPolicyDialog, setOpenAddPolicyDialog] = useState(false);
  const [openEditPolicyDialog, setOpenEditPolicyDialog] = useState(false);
  const [editingPolicy, setEditingPolicy] = useState<IPolicyDetail | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const createPolicyFormInitialValues: ICreatePolicyFormValues = {
    name: '',
    description: ''
  };

  /**
   * Display a snackbar notification with the given props.
   *
   * @param {Partial<ISnackbarProps>} [textDialogProps] - Optional snackbar configuration
   */
  const showSnackBar = (textDialogProps?: Partial<ISnackbarProps>) => {
    dialogContext.setSnackbar({ ...textDialogProps, open: true });
  };

  const showApiErrorDialog = (title: string, text: string, error: unknown) => {
    const apiError = error as APIError;
    dialogContext.setErrorDialog({
      open: true,
      dialogTitle: title,
      dialogText: text,
      dialogError: apiError.message,
      dialogErrorDetails: apiError.errors,
      onClose: () => {
        dialogContext.setErrorDialog({ open: false });
      },
      onOk: () => {
        dialogContext.setErrorDialog({ open: false });
      }
    });
  };

  const closeDeletePolicyDialog = () => {
    dialogContext.setYesNoDialog({ open: false });
  };

  /**
   * Open a confirmation dialog to delete a policy.
   *
   * @param {IPolicyDetail} row - The policy to delete
   */
  const handleDeletePolicyClick = (row: IPolicyDetail) => {
    const handleConfirmDelete = () => {
      deletePolicy(row);
      closeDeletePolicyDialog();
    };

    dialogContext.setYesNoDialog({
      dialogTitle: 'Delete policy?',
      dialogContent: (
        <Typography variant="body1" component="div" color="textSecondary">
          Deleting policy <strong>{row.name}</strong> will remove it permanently. Are you sure you want to proceed?
        </Typography>
      ),
      yesButtonLabel: 'Delete Policy',
      noButtonLabel: 'Cancel',
      yesButtonProps: { color: 'error' },
      onClose: closeDeletePolicyDialog,
      onNo: closeDeletePolicyDialog,
      open: true,
      onYes: handleConfirmDelete
    });
  };

  /**
   * Delete a policy via API and show success/error feedback.
   *
   * @param {IPolicyDetail} policy - The policy to delete
   * @returns {Promise<void>}
   */
  const deletePolicy = async (policy: IPolicyDetail) => {
    if (!policy?.policy_id) {
      return;
    }
    try {
      await biohubApi.policies.deletePolicy(policy.policy_id);

      showSnackBar({
        snackbarMessage: 'Deleted policy'
      });

      props.refresh();
    } catch (error) {
      showApiErrorDialog('Error Deleting Policy', 'An error occurred while deleting the policy.', error);
    }
  };

  /**
   * Open the edit dialog for a policy.
   *
   * @param {IPolicyDetail} row - The policy to edit
   */
  const handleEditPolicyClick = (row: IPolicyDetail) => {
    setEditingPolicy(row);
    setOpenEditPolicyDialog(true);
  };

  /**
   * Handle saving a new policy from the add dialog.
   *
   * Transforms the form values to API format and creates the policy.
   * Shows success snackbar or error dialog based on result.
   *
   * @param {ICreatePolicyFormValues} values - Form values from the add policy dialog
   * @returns {Promise<void>}
   */
  const handleAddPolicySave = async (values: ICreatePolicyFormValues) => {
    setIsLoading(true);

    try {
      await biohubApi.policies.createPolicy({
        name: values.name,
        description: values.description || undefined,
        statements: []
      });

      setOpenAddPolicyDialog(false);
      props.refresh();

      showSnackBar({
        snackbarMessage: 'Created policy'
      });
    } catch (error) {
      showApiErrorDialog('Failed to Create Policy', 'An error occurred while creating the policy.', error);
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Handle saving an edited policy from the edit dialog.
   *
   * Transforms the form values to API format and updates the policy.
   * Shows success snackbar or error dialog based on result.
   *
   * @param {IPolicyFormValues} values - Form values from the edit policy dialog
   * @returns {Promise<void>}
   */
  const handleEditPolicySave = async (values: IPolicyFormValues) => {
    if (!editingPolicy) {
      return;
    }

    setIsLoading(true);

    try {
      await biohubApi.policies.updatePolicy(editingPolicy.policy_id, {
        name: values.name,
        description: values.description || undefined,
        status: values.status
      });

      setOpenEditPolicyDialog(false);
      setEditingPolicy(null);
      props.refresh();

      showSnackBar({
        snackbarMessage: 'Updated policy'
      });
    } catch (error) {
      showApiErrorDialog('Failed to Update Policy', 'An error occurred while updating the policy.', error);
    } finally {
      setIsLoading(false);
    }
  };

  const columns: GridColDef<IPolicyDetail>[] = [
    {
      field: 'name',
      headerName: 'Name',
      flex: 1
    },
    {
      field: 'status',
      headerName: 'Status',
      flex: 0.5,
      sortable: false,
      renderCell: (params) => (
        <Chip
          label={POLICY_STATUS_LABELS[params.row.status]}
          size="small"
          color={POLICY_STATUS_COLORS[params.row.status]}
          sx={{ fontWeight: 700 }}
        />
      )
    },
    {
      field: 'record_end_date',
      headerName: 'End Date',
      flex: 0.5,
      sortable: false,
      valueFormatter: (value: string | null | undefined) =>
        value ? getFormattedDate(DATE_FORMAT.ShortMediumDateFormat, value) : null
    },
    {
      field: 'actions',
      headerName: 'Actions',
      width: 100,
      sortable: false,
      align: 'center',
      headerAlign: 'center',
      renderCell: (params) => (
        <Box
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}>
          <CustomMenuIconButton
            buttonTitle="Actions"
            buttonIcon={<Icon path={mdiDotsVertical} size={1} />}
            menuItems={[
              {
                menuIcon: <Icon path={mdiPencilOutline} size={0.875} />,
                menuLabel: 'Edit policy',
                menuOnClick: () => handleEditPolicyClick(params.row)
              },
              // A data request's policy is deleted with its request, never on its own.
              ...(params.row.data_request_id === null
                ? [
                    {
                      menuIcon: <Icon path={mdiTrashCanOutline} size={0.875} />,
                      menuLabel: 'Delete policy',
                      menuOnClick: () => handleDeletePolicyClick(params.row)
                    }
                  ]
                : [])
            ]}
          />
        </Box>
      )
    }
  ];

  return (
    <>
      <PageSection
        id="policies"
        label={
          <>
            Active Policies{' '}
            <Typography sx={{ fontSize: 'inherit' }} color="textSecondary" component="span">
              ({rowCount})
            </Typography>
          </>
        }
        onAdd={() => setOpenAddPolicyDialog(true)}
        headerContent={
          <Stack gap={1} direction="row" alignItems="center">
            <TextField
              size="small"
              placeholder="Search by policy name"
              value={props.searchTerm}
              onChange={(e) => props.onSearch(e.target.value)}
              slotProps={{
                input: {
                  startAdornment: (
                    <InputAdornment position="start">
                      <Icon path={mdiMagnify} size={0.875} />
                    </InputAdornment>
                  )
                }
              }}
              sx={{ width: 250 }}
            />
          </Stack>
        }>
        <ServerPaginatedDataGrid<IPolicyDetail>
          dataTestId="active-policies-table"
          rows={policies}
          columns={columns}
          getRowId={(row) => row.policy_id}
          noRowsMessage="No Policies"
          rowCount={rowCount}
          paginationModel={paginationModel}
          setPaginationModel={setPaginationModel}
          sortModel={sortModel}
          setSortModel={setSortModel}
          onRowClick={(row) => navigate(`/admin/policy/${row.policy_id}`)}
        />
      </PageSection>

      <EditDialog
        isLoading={isLoading}
        dialogTitle={'Add Policy'}
        open={openAddPolicyDialog}
        dialogSaveButtonLabel={'Create'}
        maxWidth="md"
        component={{
          element: <CreatePolicyForm />,
          initialValues: createPolicyFormInitialValues,
          validationSchema: createPolicyFormYupSchema
        }}
        onCancel={() => setOpenAddPolicyDialog(false)}
        onSave={handleAddPolicySave}
      />

      {editingPolicy && (
        <EditPolicyDialog
          open={openEditPolicyDialog}
          isLoading={isLoading}
          policy={editingPolicy}
          isStatusDisabled={editingPolicy.data_request_id !== null}
          onCancel={() => {
            setOpenEditPolicyDialog(false);
            setEditingPolicy(null);
          }}
          onSave={handleEditPolicySave}
        />
      )}
    </>
  );
};
