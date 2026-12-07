import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { skipToken, useQuery } from '@tanstack/react-query';
import { ServerPaginatedDataGrid } from 'components/data-grid/ServerPaginatedDataGrid';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { LoadingGuard } from 'components/loading/LoadingGuard';
import { SkeletonTable } from 'components/loading/SkeletonLoaders';
import { PageSection } from 'components/section/PageSection';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { DownloadStatus, DownloadVersionFeature } from 'interfaces/useDownloadApi.interface';
import { keepPreviousDataWithin } from 'utils/query-client';
import { getFeatureTypeDisplayLabel } from 'utils/feature-type';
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
    sortable: false,
    valueGetter: (_value, row) => getFeatureTypeDisplayLabel(row.feature_type_name)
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
 * A version that is not ready has no list yet, a failed version never will, and a version built
 * before feature lists were recorded has none at all (the API answers 409); each shows a message
 * instead of the table. The first page shows a skeleton while it loads. After a failed request the
 * table says the features could not be loaded rather than that there are none.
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
    placeholderData: keepPreviousDataWithin(downloadQueryKeys.versionFeaturesAll(downloadId, downloadVersionId)),
    // A version with no feature list never gains one, so the 409 is not asked for again on remount.
    retryOnMount: (query) => (query.state.error as APIError | null)?.status !== 409
  });
  const hasNoFeatureList = (featuresQuery.error as APIError | null)?.status === 409;
  const total = featuresQuery.data?.pagination.total ?? featureCount;

  let unavailableMessage: string | null = null;
  if (status === 'failed') {
    unavailableMessage = 'This version failed to build, so it has no features.';
  } else if (!isReady) {
    unavailableMessage = 'Features are listed when the version has been built.';
  } else if (hasNoFeatureList) {
    unavailableMessage = 'This version was built before feature lists were recorded. Its exports are still available.';
  }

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
      <LoadingGuard
        isLoading={isReady && featuresQuery.isPending}
        isLoadingFallback={<SkeletonTable />}
        hasNoData={unavailableMessage !== null}
        hasNoDataFallback={<Typography sx={{ p: 2 }}>{unavailableMessage}</Typography>}>
        <ServerPaginatedDataGrid<DownloadVersionFeature>
          dataTestId="download-version-features-table"
          rows={featuresQuery.data?.features ?? []}
          columns={columns}
          getRowId={(row) => row.submission_feature_id}
          noRowsMessage={featuresQuery.isError ? 'Unable to load features.' : 'No features'}
          // A failed request has no rows to page through; with no count the table shows its message.
          rowCount={featuresQuery.isError ? 0 : (total ?? 0)}
          paginationModel={grid.paginationModel}
          setPaginationModel={grid.handlePaginationChange}
          sortModel={grid.sortModel}
          setSortModel={grid.handleSortChange}
        />
      </LoadingGuard>
    </PageSection>
  );
};
