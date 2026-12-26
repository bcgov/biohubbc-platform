import Typography from '@mui/material/Typography';
import { useQuery } from '@tanstack/react-query';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import SearchTextField from 'components/fields/SearchTextField';
import { PageSection } from 'components/section/PageSection';
import { SERIES_NAME_MAX_LENGTH } from 'constants/series';
import { useApi } from 'hooks/useApi';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { ISeriesDetail, ISeriesListParams } from 'interfaces/useSeriesApi.interface';
import { useState } from 'react';
import { keepPreviousDataWithin } from 'utils/query-client';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { AdminSeriesTable } from '../content/AdminSeriesTable';
import { SeriesDialog } from '../dialog/SeriesDialog';

interface IAdminSeriesSubseriesContentProps {
  /** The series whose subseries are listed. */
  series: ISeriesDetail;
}

/**
 * Subseries tab of the administrative page of a series: the searchable, server-paginated list of the series directly
 * under it. Each subseries opens its own page. Create opens the dialog for a new subseries, which belongs to the same
 * contributor; it is offered only while the API reports that the series can have subseries.
 *
 * @param {IAdminSeriesSubseriesContentProps} props The series whose subseries are listed.
 * @returns {JSX.Element} The subseries table and the create subseries dialog.
 */
export const AdminSeriesSubseriesContent = (props: IAdminSeriesSubseriesContentProps) => {
  const { series } = props;
  const api = useApi();

  const [isDialogOpen, setIsDialogOpen] = useState(false);

  const grid = useServerPaginatedGridState({ defaultSort: { field: 'name', sort: 'asc' } });
  const listParams: ISeriesListParams = { keyword: grid.debouncedSearchTerm, ...grid.apiPagination };
  const subseriesQuery = useQuery({
    queryKey: seriesQueryKeys.adminList(series.series_id, listParams),
    queryFn: ({ signal }) => api.series.getAdminSubseriesList(series.series_id, listParams, { signal }),
    placeholderData: keepPreviousDataWithin(seriesQueryKeys.adminListScope(series.series_id))
  });

  return (
    <>
      <QueryErrorDialog error={subseriesQuery.error} label="subseries" />
      <PageSection
        id="series-subseries"
        label={
          <>
            Subseries
            {subseriesQuery.data && (
              <Typography sx={{ fontSize: 'inherit' }} component="span" color="textSecondary">
                {' '}
                ({subseriesQuery.data.pagination.total})
              </Typography>
            )}
          </>
        }
        onAdd={series.can_have_subseries ? () => setIsDialogOpen(true) : undefined}
        addLabel="Create"
        headerContent={
          <SearchTextField
            size="small"
            placeholder="Search by series name"
            value={grid.searchTerm}
            onChange={(event) => grid.handleSearch(event.target.value)}
            slotProps={{ htmlInput: { maxLength: SERIES_NAME_MAX_LENGTH } }}
          />
        }>
        <AdminSeriesTable
          dataTestId="series-subseries-table"
          rows={subseriesQuery.data?.series ?? []}
          rowCount={subseriesQuery.data?.pagination.total ?? 0}
          loading={subseriesQuery.isLoading}
          grid={grid}
        />
      </PageSection>

      <SeriesDialog open={isDialogOpen} onClose={() => setIsDialogOpen(false)} parent={series} />
    </>
  );
};
