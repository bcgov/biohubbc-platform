import { mdiDotsVertical, mdiLinkVariantOff } from '@mdi/js';
import Icon from '@mdi/react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { useQuery } from '@tanstack/react-query';
import { ServerPaginatedDataGrid } from 'components/data-grid/ServerPaginatedDataGrid';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { PageSection } from 'components/section/PageSection';
import { CustomMenuIconButton } from 'components/toolbar/ActionToolbars';
import { DATE_FORMAT } from 'constants/dateTimeFormats';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { ISeriesSubmission } from 'interfaces/useSeriesApi.interface';
import { useCallback, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { keepPreviousDataWithin } from 'utils/query-client';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { getFormattedDate } from 'utils/Utils';
import { AdminSeriesSubmissionDialog } from './AdminSeriesSubmissionDialog';
import { useRemoveSeriesSubmissionMutation } from './hooks/useRemoveSeriesSubmissionMutation';

interface IAdminSeriesSubmissionsContentProps {
  /** The series whose submissions are listed. */
  seriesId: number;
}

/**
 * Submissions tab of the administrative page of a series: the server-paginated list of the submissions filed directly
 * in the series. A row opens its submission's page, and a row's menu takes its submission out of the series once
 * confirmed. Create opens a dialog that files an existing submission in the series.
 *
 * @param {IAdminSeriesSubmissionsContentProps} props The series whose submissions are listed.
 * @returns {JSX.Element} The submissions table and the add submission dialog.
 */
export const AdminSeriesSubmissionsContent = (props: IAdminSeriesSubmissionsContentProps) => {
  const { seriesId } = props;
  const api = useApi();
  const navigate = useNavigate();
  const dialogContext = useDialogContext();

  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);

  const grid = useServerPaginatedGridState({ defaultSort: { field: 'submitted_timestamp', sort: 'desc' } });
  const submissionsQuery = useQuery({
    queryKey: seriesQueryKeys.adminSubmissions(seriesId, grid.apiPagination),
    queryFn: ({ signal }) => api.series.getAdminSeriesSubmissions(seriesId, grid.apiPagination, { signal }),
    placeholderData: keepPreviousDataWithin(seriesQueryKeys.adminSubmissionsAll(seriesId))
  });
  const { mutate: removeSubmission } = useRemoveSeriesSubmissionMutation(seriesId);

  /**
   * Asks for confirmation before taking a submission out of the series.
   *
   * @param {ISeriesSubmission} submission The submission to remove.
   * @returns {void}
   */
  const handleRemoveSubmission = useCallback(
    (submission: ISeriesSubmission) => {
      /**
       * Closes the confirmation.
       *
       * @returns {void}
       */
      const closeConfirmation = () => dialogContext.setYesNoDialog({ open: false });

      dialogContext.setYesNoDialog({
        open: true,
        dialogTitle: 'Remove submission from series?',
        dialogContent: (
          <Typography component="div" color="textSecondary">
            <strong>{submission.name}</strong> is taken out of this series. The submission itself is not affected.
          </Typography>
        ),
        yesButtonLabel: 'Remove',
        noButtonLabel: 'Cancel',
        yesButtonProps: { color: 'error' },
        onClose: closeConfirmation,
        onNo: closeConfirmation,
        onYes: () => {
          closeConfirmation();
          removeSubmission(submission);
        }
      });
    },
    [dialogContext, removeSubmission]
  );

  const columns: GridColDef<ISeriesSubmission>[] = useMemo(
    () => [
      { field: 'submission_id', headerName: 'ID', width: 110 },
      { field: 'name', headerName: 'Name', flex: 2, minWidth: 250 },
      {
        field: 'submitted_timestamp',
        headerName: 'Submitted',
        width: 160,
        valueFormatter: (value: string) => getFormattedDate(DATE_FORMAT.ShortMediumDateFormat, value)
      },
      { field: 'upload_count', headerName: 'Uploads', width: 120 },
      {
        field: 'actions',
        headerName: 'Actions',
        minWidth: 100,
        flex: 0.5,
        sortable: false,
        align: 'center',
        headerAlign: 'center',
        renderCell: (params) => (
          <Box onClick={(event) => event.stopPropagation()}>
            <CustomMenuIconButton
              buttonTitle="Actions"
              buttonIcon={<Icon path={mdiDotsVertical} size={1} />}
              menuItems={[
                {
                  menuIcon: <Icon path={mdiLinkVariantOff} size={0.875} />,
                  menuLabel: 'Remove from series',
                  menuOnClick: () => handleRemoveSubmission(params.row)
                }
              ]}
            />
          </Box>
        )
      }
    ],
    [handleRemoveSubmission]
  );

  return (
    <>
      <QueryErrorDialog error={submissionsQuery.error} label="series submissions" />
      <PageSection
        id="series-submissions"
        label={
          <>
            Submissions
            {submissionsQuery.data && (
              <Typography sx={{ fontSize: 'inherit' }} component="span" color="textSecondary">
                {' '}
                ({submissionsQuery.data.pagination.total})
              </Typography>
            )}
          </>
        }
        onAdd={() => setIsAddDialogOpen(true)}
        addLabel="Create">
        <ServerPaginatedDataGrid<ISeriesSubmission>
          dataTestId="series-submissions-table"
          rows={submissionsQuery.data?.submissions ?? []}
          columns={columns}
          getRowId={(row) => row.submission_id}
          noRowsMessage="No submissions"
          rowCount={submissionsQuery.data?.pagination.total ?? 0}
          loading={submissionsQuery.isLoading}
          paginationModel={grid.paginationModel}
          setPaginationModel={grid.handlePaginationChange}
          sortModel={grid.sortModel}
          setSortModel={grid.handleSortChange}
          onRowClick={(row) => navigate(`/admin/submissions/${row.submission_id}`)}
        />
      </PageSection>

      <AdminSeriesSubmissionDialog
        open={isAddDialogOpen}
        seriesId={seriesId}
        onClose={() => setIsAddDialogOpen(false)}
      />
    </>
  );
};
