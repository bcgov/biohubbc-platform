import Typography from '@mui/material/Typography';
import { GridColDef } from '@mui/x-data-grid';
import { ServerPaginatedDataGrid } from 'components/data-grid/ServerPaginatedDataGrid';
import SearchTextField from 'components/fields/SearchTextField';
import { PageSection } from 'components/section/PageSection';
import { DATE_FORMAT } from 'constants/dateTimeFormats';
import { SERIES_SEARCH_KEYWORD_MAX_LENGTH } from 'constants/series';
import { IPortalSeriesListItem } from 'interfaces/useSeriesApi.interface';
import { useMemo } from 'react';
import { IServerPaginationProps } from 'types/pagination';
import { formatSeriesPath } from 'utils/series';
import { getFormattedDate } from 'utils/Utils';

interface IPortalSeriesContentProps extends IServerPaginationProps {
  /** The current page of series. */
  rows: IPortalSeriesListItem[];
  /** The number of series on every page together. */
  rowCount: number;
  /** Whether the first page is still loading; the table then shows skeleton rows. */
  isLoading: boolean;
  onRowClick: (seriesId: number) => void;
  searchTerm: string;
  onSearch: (term: string) => void;
  /** Opens the create dialog; omitted when the user has no contributor to create a series for. */
  onCreate?: () => void;
}

/**
 * Series table of the portal: each series' path, contributor and created date, with search and a Create action.
 *
 * @param {IPortalSeriesContentProps} props The page of series, pagination state, search, and the row and create
 * callbacks.
 * @returns {JSX.Element} The series section and table.
 */
export const PortalSeriesContent = (props: IPortalSeriesContentProps) => {
  const {
    rows,
    rowCount,
    isLoading,
    paginationModel,
    setPaginationModel,
    sortModel,
    setSortModel,
    onRowClick,
    searchTerm,
    onSearch,
    onCreate
  } = props;

  // Each sortable field is the sort name the API takes.
  const columns: GridColDef<IPortalSeriesListItem>[] = useMemo(
    () => [
      {
        field: 'path',
        headerName: 'Series',
        flex: 1,
        minWidth: 320,
        valueGetter: (_value, row) => formatSeriesPath(row.path)
      },
      { field: 'contributor_name', headerName: 'Contributor', width: 240 },
      {
        field: 'create_date',
        headerName: 'Created',
        width: 160,
        valueFormatter: (value: string) => getFormattedDate(DATE_FORMAT.ShortMediumDateFormat, value)
      }
    ],
    []
  );

  return (
    <PageSection
      id="portal-series"
      label={
        <>
          Series
          {!isLoading && (
            <Typography sx={{ fontSize: 'inherit' }} component="span" color="textSecondary">
              {' '}
              ({rowCount})
            </Typography>
          )}
        </>
      }
      onAdd={onCreate}
      addLabel="Create"
      headerContent={
        <SearchTextField
          size="small"
          placeholder="Search by series name"
          value={searchTerm}
          onChange={(event) => onSearch(event.target.value)}
          slotProps={{ htmlInput: { maxLength: SERIES_SEARCH_KEYWORD_MAX_LENGTH, 'aria-label': 'Search series' } }}
        />
      }>
      <ServerPaginatedDataGrid<IPortalSeriesListItem>
        dataTestId="portal-series-table"
        rows={rows}
        columns={columns}
        getRowId={(row) => row.series_id}
        rowCount={rowCount}
        loading={isLoading}
        paginationModel={paginationModel}
        setPaginationModel={setPaginationModel}
        sortModel={sortModel}
        setSortModel={setSortModel}
        noRowsMessage="No series found."
        onRowClick={(row) => onRowClick(row.series_id)}
      />
    </PageSection>
  );
};
