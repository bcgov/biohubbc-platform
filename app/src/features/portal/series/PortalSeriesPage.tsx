import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { useApi } from 'hooks/useApi';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { ISeriesListParams } from 'interfaces/useSeriesApi.interface';
import { PortalPageLayout } from 'layouts/PortalPageLayout';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { contributorQueryKeys } from 'utils/query-keys/contributor-query-keys';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { buildPortalSeriesPath } from 'utils/routes';
import { PortalSeriesContent } from './content/PortalSeriesContent';
import { PortalSeriesDialog } from './dialog/PortalSeriesDialog';

/**
 * Portal series page: the active series whose team the current user is on, at any level, each opening its own page. A
 * user who is a member of a contributor can create a root series for it.
 *
 * @returns {JSX.Element} The series header, table and create dialog.
 */
export const PortalSeriesPage = () => {
  const api = useApi();
  const navigate = useNavigate();
  const [isDialogOpen, setIsDialogOpen] = useState(false);

  const grid = useServerPaginatedGridState({ defaultSort: { field: 'path', sort: 'asc' } });
  const listParams: ISeriesListParams = {
    keyword: grid.debouncedSearchTerm.trim() || undefined,
    ...grid.apiPagination
  };
  const seriesQuery = useQuery({
    queryKey: seriesQueryKeys.userList(listParams),
    queryFn: ({ signal }) => api.series.getSeriesList(listParams, { signal }),
    placeholderData: keepPreviousData
  });
  const contributorsQuery = useQuery({
    queryKey: contributorQueryKeys.mine(),
    queryFn: ({ signal }) => api.contributors.listMyContributors({ signal })
  });
  const contributors = contributorsQuery.data?.contributors;

  return (
    <PortalPageLayout title="Series">
      <QueryErrorDialog error={seriesQuery.error} label="series" />
      <QueryErrorDialog error={contributorsQuery.error} label="contributors" />
      <PortalSeriesContent
        rows={seriesQuery.data?.series ?? []}
        rowCount={seriesQuery.data?.pagination.total ?? 0}
        isLoading={seriesQuery.isPending}
        paginationModel={grid.paginationModel}
        setPaginationModel={grid.handlePaginationChange}
        sortModel={grid.sortModel}
        setSortModel={grid.handleSortChange}
        onRowClick={(seriesId) => navigate(buildPortalSeriesPath(seriesId))}
        searchTerm={grid.searchTerm}
        onSearch={grid.handleSearch}
        onCreate={contributors?.length ? () => setIsDialogOpen(true) : undefined}
      />

      <PortalSeriesDialog open={isDialogOpen} contributors={contributors} onClose={() => setIsDialogOpen(false)} />
    </PortalPageLayout>
  );
};
