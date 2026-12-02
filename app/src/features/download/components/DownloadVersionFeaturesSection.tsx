import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { skipToken, useQuery } from '@tanstack/react-query';
import { ServerPaginatedDataGrid } from 'components/data-grid/ServerPaginatedDataGrid';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { PageSection } from 'components/section/PageSection';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { DownloadStatus, DownloadVersionFeature } from 'interfaces/useDownloadApi.interface';
import { keepPreviousDataWithin } from 'utils/query-client';
import { downloadQueryKeys } from 'utils/query-keys/download-query-keys';

interface DownloadVersionFeaturesSectionProps {
  downloadId: string;
  downloadVersionId: string;
  /** The version's status; its features are listed only once it is `ready`. */
  status: DownloadStatus;
  /** The version's feature count, null until it is built; the header shows it before a page loads. */
  featureCount: number | null;
}

// The list's order is fixed by the API (ascending id), so no column sorts.
const columns: GridColDef<DownloadVersionFeature>[] = [
  {
    field: 'submission_feature_id',
    headerName: 'Feature ID',
    minWidth: 120,
    flex: 0.6,
    sortable: false
  },
  {
    field: 'feature_type_name',
    headerName: 'Feature type',
    minWidth: 160,
    flex: 0.8,
    sortable: false
  },
  {
    field: 'submission_id',
    headerName: 'Submission ID',
    minWidth: 130,
    flex: 0.6,
    sortable: false
  },
  {
    field: 'uuid',
    headerName: 'UUID',
    minWidth: 280,
    flex: 1.4,
    sortable: false,
    renderCell: (params) => (
      <Typography variant="body2" noWrap title={params.value}>
        {params.value}
      </Typography>
    )
  }
];

/**
 * Renders the paginated features a download version was built with.
 *
 * A version that is not ready has no list yet, and a version built before feature lists were
 * recorded has none at all (the API answers 409); both show a message instead of the table.
 *
 * @param {DownloadVersionFeaturesSectionProps} props - Parent download, version and its status.
 * @return {JSX.Element} The Features section.
 */
export const DownloadVersionFeaturesSection = ({
  downloadId,
  downloadVersionId,
  status,
  featureCount
}: DownloadVersionFeaturesSectionProps) => {
  const api = useApi();
  const grid = useServerPaginatedGridState({ defaultSort: { field: 'submission_feature_id', sort: 'asc' } });
  const pagination = { page: grid.apiPagination.page, limit: grid.apiPagination.limit };
  const isReady = status === 'ready';
  const featuresQuery = useQuery({
    queryKey: downloadQueryKeys.versionFeatures(downloadId, downloadVersionId, pagination),
    queryFn: isReady
      ? ({ signal }) => api.download.listDownloadVersionFeatures(downloadId, downloadVersionId, pagination, { signal })
      : skipToken,
    placeholderData: keepPreviousDataWithin(downloadQueryKeys.versionFeaturesAll(downloadId, downloadVersionId))
  });
  const hasNoFeatureList = (featuresQuery.error as APIError | null)?.status === 409;
  const total = featuresQuery.data?.pagination.total ?? featureCount;

  const renderContent = () => {
    if (!isReady) {
      return <Typography sx={{ p: 2 }}>Features are listed when the version has been built.</Typography>;
    }

    if (hasNoFeatureList) {
      return (
        <Typography sx={{ p: 2 }}>
          This version was built before feature lists were recorded. Its exports are still available.
        </Typography>
      );
    }

    return (
      <ServerPaginatedDataGrid<DownloadVersionFeature>
        dataTestId="download-version-features-table"
        rows={featuresQuery.data?.features ?? []}
        columns={columns}
        getRowId={(row) => row.submission_feature_id}
        noRowsMessage="No features"
        rowCount={total ?? 0}
        paginationModel={grid.paginationModel}
        setPaginationModel={grid.handlePaginationChange}
        sortModel={grid.sortModel}
        setSortModel={grid.handleSortChange}
      />
    );
  };

  return (
    <PageSection
      id="download-version-features"
      label={
        total === null ? (
          'Features'
        ) : (
          <>
            Features{' '}
            <Typography sx={{ fontSize: 'inherit' }} component="span" color="textSecondary">
              ({total})
            </Typography>
          </>
        )
      }>
      <QueryErrorDialog error={hasNoFeatureList ? null : featuresQuery.error} label="features" />
      {renderContent()}
    </PageSection>
  );
};
