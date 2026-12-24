import Typography from '@mui/material/Typography';
import { useQuery } from '@tanstack/react-query';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import SearchTextField from 'components/fields/SearchTextField';
import { PageSection } from 'components/section/PageSection';
import { SERIES_NAME_MAX_LENGTH } from 'constants/series';
import { useApi } from 'hooks/useApi';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { ISeriesListParams } from 'interfaces/useSeriesApi.interface';
import { useState } from 'react';
import { keepPreviousDataWithin } from 'utils/query-client';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { SeriesDialog } from '../dialog/SeriesDialog';
import { AdminSeriesTable } from './AdminSeriesTable';

/**
 * Series section of the administrative series page: the searchable, server-paginated list of the root series of every
 * contributor, with a Create action that opens the create series dialog. Each series opens its own page.
 *
 * @returns {JSX.Element} The series table and the create series dialog.
 */
export const AdminSeriesContent = () => {
  const api = useApi();

  const [isDialogOpen, setIsDialogOpen] = useState(false);

  const grid = useServerPaginatedGridState({ defaultSort: { field: 'name', sort: 'asc' } });
  const listParams: ISeriesListParams = { keyword: grid.debouncedSearchTerm, ...grid.apiPagination };
  const seriesQuery = useQuery({
    queryKey: seriesQueryKeys.adminList(null, listParams),
    queryFn: ({ signal }) => api.series.getAdminSeriesList(listParams, { signal }),
    placeholderData: keepPreviousDataWithin(seriesQueryKeys.adminListScope(null))
  });

  return (
    <>
      <QueryErrorDialog error={seriesQuery.error} label="series" />
      <PageSection
        id="series"
        label={
          <>
            Series
            {seriesQuery.data && (
              <Typography sx={{ fontSize: 'inherit' }} component="span" color="textSecondary">
                {' '}
                ({seriesQuery.data.pagination.total})
              </Typography>
            )}
          </>
        }
        onAdd={() => setIsDialogOpen(true)}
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
          dataTestId="series-table"
          rows={seriesQuery.data?.series ?? []}
          rowCount={seriesQuery.data?.pagination.total ?? 0}
          loading={seriesQuery.isLoading}
          grid={grid}
        />
      </PageSection>

      <SeriesDialog open={isDialogOpen} onClose={() => setIsDialogOpen(false)} />
    </>
  );
};
