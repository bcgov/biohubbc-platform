import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { keepPreviousDataWithin } from 'utils/query-client';
import Chip from '@mui/material/Chip';
import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { skipToken, useQuery } from '@tanstack/react-query';
import { ServerPaginatedDataGrid } from 'components/data-grid/ServerPaginatedDataGrid';
import { PageSection } from 'components/section/PageSection';
import { DOWNLOAD_BUILD_POLL_INTERVAL_MS, DOWNLOAD_TABLE_STATUS_CHIP_COLORS } from 'constants/download';
import { useApi } from 'hooks/useApi';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { DownloadStatus } from 'interfaces/useDownloadApi.interface';
import { DownloadExport, DownloadExportStatus } from 'interfaces/useDownloadExportApi.interface';
import { useMemo } from 'react';
import { getRelativeTimeLabel } from 'utils/date';
import { downloadQueryKeys } from 'utils/query-keys/download-query-keys';
import { DownloadVersionExportDownloadButton } from '../DownloadVersionExportDownloadButton';

interface DownloadVersionExportTableProps {
  downloadId: string;
  downloadVersionId: string;
  /** Build status of the version, which has no exports until it has been built. */
  versionStatus: DownloadStatus;
  /** Time, in milliseconds since the epoch, after which exports that are still being built stop being checked. */
  pollUntil: number;
}

/**
 * Renders the paginated exports belonging to one download version, each with its format, time, status, and Download
 * action.
 *
 * A version gets its first CSV export as it finishes building, so the exports are loaded once the version has been
 * built, and are checked again while any of them is still being built, until the checks time out, so the Download
 * action becomes available without a reload.
 *
 * @param {DownloadVersionExportTableProps} props - Parent download, selected version, the version's build status,
 *   and when to stop checking.
 * @return {JSX.Element} The paginated version exports table.
 */
export const DownloadVersionExportTable = ({
  downloadId,
  downloadVersionId,
  versionStatus,
  pollUntil
}: DownloadVersionExportTableProps) => {
  const api = useApi();
  const exportsGrid = useServerPaginatedGridState({ defaultSort: { field: 'started_at', sort: 'desc' } });
  const exportsPagination = {
    ...exportsGrid.apiPagination,
    sort: exportsGrid.apiPagination.sort ?? 'started_at',
    order: exportsGrid.apiPagination.order ?? 'desc'
  };
  const isVersionBuilding = versionStatus === 'pending' || versionStatus === 'processing';
  const exportsQuery = useQuery({
    queryKey: downloadQueryKeys.versionExports(downloadId, downloadVersionId, exportsPagination),
    queryFn: isVersionBuilding
      ? skipToken
      : ({ signal }) =>
          api.downloadExport.listDownloadVersionExports(downloadId, downloadVersionId, exportsPagination, { signal }),
    refetchInterval: (query) => {
      const isExportBuilding = query.state.data?.exports.some(
        (downloadExport) => downloadExport.status === 'pending' || downloadExport.status === 'processing'
      );

      return isExportBuilding && Date.now() < pollUntil ? DOWNLOAD_BUILD_POLL_INTERVAL_MS : false;
    },
    placeholderData: keepPreviousDataWithin(downloadQueryKeys.versionExportsAll(downloadId, downloadVersionId))
  });
  const columns = useMemo<GridColDef<DownloadExport>[]>(
    () => [
      {
        field: 'format',
        headerName: 'Format',
        minWidth: 100,
        flex: 0.5,
        renderCell: (params) => <Typography variant="body2">{params.value}</Typography>
      },
      {
        field: 'started_at',
        headerName: 'Time',
        minWidth: 150,
        flex: 0.8,
        renderCell: (params) => (
          <Typography variant="body2" noWrap title={params.value || ''}>
            {getRelativeTimeLabel(typeof params.value === 'string' ? params.value : undefined)}
          </Typography>
        )
      },
      {
        field: 'status',
        headerName: 'Status',
        minWidth: 130,
        flex: 0.7,
        renderCell: (params) => (
          <Chip
            label={params.value}
            size="small"
            color={DOWNLOAD_TABLE_STATUS_CHIP_COLORS[params.value as DownloadExportStatus]}
            sx={{ fontWeight: 700, textTransform: 'capitalize' }}
          />
        )
      },
      {
        field: 'actions',
        headerName: '',
        minWidth: 140,
        flex: 0.7,
        sortable: false,
        renderCell: ({ row }) => (
          <DownloadVersionExportDownloadButton
            downloadId={downloadId}
            downloadVersionExportId={row.download_version_export_id}
            status={row.status}
            partCount={row.part_count}
          />
        )
      }
    ],
    [downloadId]
  );

  return (
    <PageSection
      id="download-version-exports"
      label={
        <>
          Exports{' '}
          <Typography sx={{ fontSize: 'inherit' }} component="span" color="textSecondary">
            ({exportsQuery.data?.pagination.total ?? 0})
          </Typography>
        </>
      }>
      <QueryErrorDialog error={exportsQuery.error} label="exports" />
      <ServerPaginatedDataGrid<DownloadExport>
        dataTestId="download-exports-table"
        rows={exportsQuery.data?.exports ?? []}
        columns={columns}
        getRowId={(row) => row.download_version_export_id}
        noRowsMessage="No exports"
        rowCount={exportsQuery.data?.pagination.total ?? 0}
        paginationModel={exportsGrid.paginationModel}
        setPaginationModel={exportsGrid.handlePaginationChange}
        sortModel={exportsGrid.sortModel}
        setSortModel={exportsGrid.handleSortChange}
      />
    </PageSection>
  );
};
