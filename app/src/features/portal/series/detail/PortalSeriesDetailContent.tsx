import Container from '@mui/material/Container';
import Stack from '@mui/material/Stack';
import { GridColDef } from '@mui/x-data-grid';
import { useQuery } from '@tanstack/react-query';
import { BreadcrumbTrail } from 'components/breadcrumbs/BreadcrumbTrail';
import CustomDataGrid from 'components/data-grid/CustomDataGrid';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { PageHeader } from 'components/header/PageHeader';
import { LoadingGuard } from 'components/loading/LoadingGuard';
import { SkeletonPage } from 'components/loading/SkeletonPage';
import { PageSection } from 'components/section/PageSection';
import { DATE_FORMAT } from 'constants/dateTimeFormats';
import { useApi } from 'hooks/useApi';
import { ISeriesSubmission, ISubseries } from 'interfaces/useSeriesApi.interface';
import { useMemo, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { getPageQueryState } from 'utils/page-query';
import { contributorQueryKeys } from 'utils/query-keys/contributor-query-keys';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { buildPortalSeriesPath } from 'utils/routes';
import { buildSeriesBreadcrumbItems } from 'utils/series';
import { getFormattedDate } from 'utils/Utils';
import { PortalSeriesDialog } from '../dialog/PortalSeriesDialog';

interface IPortalSeriesDetailContentProps {
  /** The series shown. */
  seriesId: number;
}

/**
 * Content of the Portal page of a series: its name and description under breadcrumbs, the subseries the user can open,
 * and the submissions filed in it that the user can open. A series above it links to its own page only when the user is
 * on that series' team. Create adds a subseries, and is offered only while the series can have one and only to a member
 * of the series' contributor, since nobody else may create one. A user who is not on the series' team is led to the
 * forbidden page, and a series that does not exist or has ended to the not-found page.
 *
 * @param {IPortalSeriesDetailContentProps} props The series shown.
 * @returns {JSX.Element} The series header, its subseries and its submissions.
 */
export const PortalSeriesDetailContent = (props: IPortalSeriesDetailContentProps) => {
  const { seriesId } = props;
  const api = useApi();
  const navigate = useNavigate();
  const [isDialogOpen, setIsDialogOpen] = useState(false);

  const seriesQuery = getPageQueryState(
    useQuery({
      queryKey: seriesQueryKeys.userDetail(seriesId),
      queryFn: ({ signal }) => api.series.getSeries(seriesId, { signal })
    }),
    { 403: '/forbidden', 404: '/page-not-found' }
  );
  const contributorsQuery = useQuery({
    queryKey: contributorQueryKeys.mine(),
    queryFn: ({ signal }) => api.contributors.listMyContributors({ signal })
  });

  const subseriesColumns: GridColDef<ISubseries>[] = useMemo(
    () => [
      { field: 'name', headerName: 'Name', flex: 1, minWidth: 240 },
      { field: 'description', headerName: 'Description', flex: 2, minWidth: 320, sortable: false }
    ],
    []
  );
  const submissionColumns: GridColDef<ISeriesSubmission>[] = useMemo(
    () => [
      { field: 'submission_id', headerName: 'ID', width: 100 },
      { field: 'name', headerName: 'Name', flex: 1, minWidth: 320 },
      {
        field: 'submitted_timestamp',
        headerName: 'Submitted',
        width: 220,
        valueFormatter: (value: string) => getFormattedDate(DATE_FORMAT.ShortMediumDateTimeFormat, value)
      },
      { field: 'upload_count', headerName: 'Uploads', width: 120 }
    ],
    []
  );

  if (seriesQuery.redirectPath) {
    return <Navigate to={seriesQuery.redirectPath} replace />;
  }

  const data = seriesQuery.data;
  const canCreateSubseries =
    Boolean(data?.series.can_have_subseries) &&
    Boolean(
      contributorsQuery.data?.contributors.some(
        (contributor) => contributor.contributor_id === data?.series.contributor_id
      )
    );

  return (
    <>
      <QueryErrorDialog error={seriesQuery.error} label="series" />
      <QueryErrorDialog error={contributorsQuery.error} label="contributors" />
      <LoadingGuard isLoading={seriesQuery.isPending} isLoadingFallback={<SkeletonPage maxWidth="lg" />}>
        {data && (
          <>
            <PageHeader
              maxWidth="lg"
              label={data.series.name}
              description={data.series.description}
              descriptionDialogTitle="Series description"
              breadcrumbs={
                <BreadcrumbTrail
                  ariaLabel="breadcrumb"
                  items={[
                    { key: 'portal', label: 'Portal', to: '/portal' },
                    { key: 'series-list', label: 'Series', to: '/portal/series' },
                    ...buildSeriesBreadcrumbItems(
                      data.series.path.slice(0, -1),
                      buildPortalSeriesPath,
                      (item) => item.is_accessible
                    ),
                    { key: 'current', label: data.series.name }
                  ]}
                />
              }
            />
            <Container maxWidth="lg" sx={{ py: 4 }}>
              <Stack gap={3}>
                <PageSection
                  id="portal-series-subseries"
                  label="Subseries"
                  onAdd={canCreateSubseries ? () => setIsDialogOpen(true) : undefined}
                  addLabel="Create">
                  <CustomDataGrid<ISubseries>
                    autoHeight
                    rows={data.subseries}
                    columns={subseriesColumns}
                    getRowId={(row) => row.series_id}
                    onRowClick={({ row }) => navigate(buildPortalSeriesPath(row.series_id))}
                    initialState={{ pagination: { paginationModel: { pageSize: 10 } } }}
                    pageSizeOptions={[10, 25, 50]}
                    rowSelection={false}
                    disableColumnSelector
                    noRowsMessage="No subseries found."
                  />
                </PageSection>
                <PageSection id="portal-series-submissions" label="Submissions">
                  <CustomDataGrid<ISeriesSubmission>
                    autoHeight
                    rows={data.submissions}
                    columns={submissionColumns}
                    getRowId={(row) => row.submission_id}
                    onRowClick={({ row }) => navigate(`/portal/submission/${row.submission_id}`)}
                    initialState={{ pagination: { paginationModel: { pageSize: 10 } } }}
                    pageSizeOptions={[10, 25, 50]}
                    rowSelection={false}
                    disableColumnSelector
                    noRowsMessage="No submissions found."
                  />
                </PageSection>
              </Stack>
            </Container>

            <PortalSeriesDialog open={isDialogOpen} parent={data.series} onClose={() => setIsDialogOpen(false)} />
          </>
        )}
      </LoadingGuard>
    </>
  );
};
