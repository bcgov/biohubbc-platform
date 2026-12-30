import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { useQuery } from '@tanstack/react-query';
import CustomDataGrid from 'components/data-grid/CustomDataGrid';
import { PageSection } from 'components/section/PageSection';
import { SYSTEM_ROLE } from 'constants/roles';
import { useApi } from 'hooks/useApi';
import { useAuthStateContext } from 'hooks/useAuthStateContext';
import { SubmissionRecordWithSecurity } from 'interfaces/useSubmissionsApi.interface';
import { ReactNode, useMemo, useState } from 'react';
import { hasAtLeastOneValidValue } from 'utils/authUtils';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { submissionQueryKeys } from 'utils/query-keys/submission-query-keys';
import { buildAdminSeriesPath } from 'utils/routes';
import { formatSeriesPath } from 'utils/series';
import { SubmissionDefaultBlueprintDialog } from '../dialog/SubmissionDefaultBlueprintDialog';
import { SeriesPathLinks } from './SeriesPathLinks';

interface SubmissionMetadataRow {
  id: string;
  property: string;
  /** The value as text or a number, which is also the cell's tooltip. */
  value: string | number | null;
  /** What the cell shows in place of the plain value, for a value that holds links. Its row grows to show all of it. */
  content?: ReactNode;
  onEdit?: () => void;
}

/**
 * Display submission identity, contributor, series, creation fields and the default blueprint in the standard metadata
 * grid. Each series of the submission's series path links to its administrative page. System administrators can edit the
 * default blueprint that the submission's future uploads use.
 *
 * @param props Submission whose metadata is displayed.
 * @returns {JSX.Element} Metadata page section and its default blueprint dialog.
 */
export const AdminSubmissionMetadata = ({ submission }: { submission: SubmissionRecordWithSecurity }) => {
  const api = useApi();
  const authStateContext = useAuthStateContext();
  const [blueprintDialogOpen, setBlueprintDialogOpen] = useState(false);
  const columns = useMemo<GridColDef<SubmissionMetadataRow>[]>(
    () => [
      { field: 'property', headerName: 'Property', flex: 0.3 },
      {
        field: 'value',
        headerName: 'Value',
        flex: 0.7,
        renderCell: (params) => (
          <Typography
            variant="body2"
            noWrap={!params.row.content}
            title={String(params.value ?? '')}
            className={params.row.content ? 'wrapped-value' : undefined}
            sx={{ width: '100%', py: params.row.content ? 2 : 0 }}>
            {params.row.content ?? params.value}
          </Typography>
        )
      },
      {
        field: 'actions',
        headerName: 'Actions',
        width: 100,
        align: 'right',
        headerAlign: 'right',
        sortable: false,
        renderCell: ({ row }) =>
          row.onEdit && (
            <Button variant="text" color="primary" aria-label={`Edit ${row.property}`} onClick={row.onEdit}>
              Edit
            </Button>
          )
      }
    ],
    []
  );
  const submissionId = submission.submission_id;
  const defaultBlueprintQuery = useQuery({
    queryKey: submissionQueryKeys.defaultBlueprint(submissionId),
    queryFn: ({ signal }) => api.admin.getSubmissionDefaultBlueprint(submissionId, { signal })
  });
  const defaultBlueprint = defaultBlueprintQuery.data ?? null;
  const canEditDefaultBlueprint =
    !defaultBlueprintQuery.isPending &&
    hasAtLeastOneValidValue([SYSTEM_ROLE.SYSTEM_ADMIN], authStateContext.biohubUserWrapper.roleNames);

  const seriesQuery = useQuery({
    queryKey: seriesQueryKeys.submissionSeries(submissionId),
    queryFn: ({ signal }) => api.series.getAdminSubmissionSeries(submissionId, { signal })
  });
  // Undefined until the series has loaded; null once it is known that the submission is in no series.
  const seriesPath = seriesQuery.data?.series_path;

  const rows: SubmissionMetadataRow[] = [
    { id: 'submission_id', property: 'submission_id', value: submission.submission_id },
    { id: 'uuid', property: 'uuid', value: submission.uuid },
    { id: 'contributor_name', property: 'contributor_name', value: submission.contributor_name },
    seriesPath
      ? {
          id: 'series',
          property: 'series',
          value: formatSeriesPath(seriesPath),
          content: <SeriesPathLinks path={seriesPath} buildPath={buildAdminSeriesPath} />
        }
      : { id: 'series', property: 'series', value: seriesPath === null ? 'None' : null },
    {
      id: 'default_blueprint',
      property: 'default_blueprint',
      value: defaultBlueprint ? `${defaultBlueprint.name} (Version ${defaultBlueprint.version_number})` : null,
      onEdit: canEditDefaultBlueprint ? () => setBlueprintDialogOpen(true) : undefined
    },
    { id: 'create_date', property: 'create_date', value: submission.create_date },
    { id: 'create_user', property: 'create_user', value: submission.create_user }
  ];

  return (
    <PageSection id="submission-metadata" label="About">
      <CustomDataGrid
        autoHeight
        rows={rows}
        columns={columns}
        getRowHeight={({ model }) => (model.content ? 'auto' : null)}
        disableColumnSelector
        hideFooter
        rowSelection={false}
        sx={{
          // The grid cuts every cell's text to one line; a value that holds links wraps, so that each link can be used.
          '& .MuiDataGrid-cell .wrapped-value.MuiTypography-root, & .MuiDataGrid-cell .wrapped-value .MuiTypography-root':
            {
              overflow: 'visible',
              overflowWrap: 'anywhere',
              whiteSpace: 'normal'
            }
        }}
      />
      <SubmissionDefaultBlueprintDialog
        open={blueprintDialogOpen}
        submissionId={submissionId}
        blueprint={defaultBlueprint}
        onClose={() => setBlueprintDialogOpen(false)}
      />
    </PageSection>
  );
};
