import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { ServerPaginatedDataGrid } from 'components/data-grid/ServerPaginatedDataGrid';
import { IServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { ISeriesListItem } from 'interfaces/useSeriesApi.interface';
import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { buildAdminSeriesPath } from 'utils/routes';

interface IAdminSeriesTableProps {
  /** The current page of series. */
  rows: ISeriesListItem[];
  /** The number of series on every page together. */
  rowCount: number;
  /** Whether the first page is still loading; the table then shows skeleton rows. */
  loading: boolean;
  /** The pagination and sort of the list the table shows. */
  grid: IServerPaginatedGridState;
  dataTestId: string;
}

/**
 * Server-paginated table of series: each series' name, its contributor, and the number of subseries and submissions
 * directly in it, sortable by every column. A row opens its series' page.
 *
 * @param {IAdminSeriesTableProps} props The page of series, whether it is loading, and the grid's pagination and sort.
 * @returns {JSX.Element} The series table.
 */
export const AdminSeriesTable = (props: IAdminSeriesTableProps) => {
  const { rows, rowCount, loading, grid, dataTestId } = props;
  const navigate = useNavigate();

  const columns: GridColDef<ISeriesListItem>[] = useMemo(
    () => [
      {
        field: 'name',
        headerName: 'Name',
        minWidth: 240,
        flex: 2,
        renderCell: (params) => (
          <Typography variant="body2" noWrap title={params.row.name}>
            {params.row.name}
          </Typography>
        )
      },
      {
        field: 'contributor_name',
        headerName: 'Contributor',
        minWidth: 200,
        flex: 1.5,
        renderCell: (params) => (
          <Typography variant="body2" noWrap title={params.row.contributor_name}>
            {params.row.contributor_name}
          </Typography>
        )
      },
      { field: 'subseries_count', headerName: 'Subseries', minWidth: 140, flex: 0.6 },
      { field: 'submission_count', headerName: 'Submissions', minWidth: 140, flex: 0.6 }
    ],
    []
  );

  return (
    <ServerPaginatedDataGrid<ISeriesListItem>
      dataTestId={dataTestId}
      rows={rows}
      columns={columns}
      getRowId={(row) => row.series_id}
      noRowsMessage="No series"
      rowCount={rowCount}
      loading={loading}
      paginationModel={grid.paginationModel}
      setPaginationModel={grid.handlePaginationChange}
      sortModel={grid.sortModel}
      setSortModel={grid.handleSortChange}
      onRowClick={(row) => navigate(buildAdminSeriesPath(row.series_id))}
    />
  );
};
