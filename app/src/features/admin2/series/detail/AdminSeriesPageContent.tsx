import Box from '@mui/material/Box';
import Skeleton from '@mui/material/Skeleton';
import { useQuery } from '@tanstack/react-query';
import { BreadcrumbTrail } from 'components/breadcrumbs/BreadcrumbTrail';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { SkeletonTable } from 'components/loading/SkeletonLoaders';
import { PageSection } from 'components/section/PageSection';
import { useApi } from 'hooks/useApi';
import { AdminPageLayout } from 'layouts/AdminPageLayout';
import { Navigate, useSearchParams } from 'react-router-dom';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { getPageQueryState } from 'utils/page-query';
import { buildAdminSeriesPath } from 'utils/routes';
import { buildSeriesBreadcrumbItems } from 'utils/series';
import { AdminSeriesSubmissionsContent } from './AdminSeriesSubmissionsContent';
import { AdminSeriesSubseriesContent } from './AdminSeriesSubseriesContent';

type SeriesTab = 'submissions' | 'subseries';

interface IAdminSeriesPageContentProps {
  /** The series shown. */
  seriesId: number;
}

/**
 * Content of the administrative page of a series: a header with the series' name, contributor and description, under
 * breadcrumbs that link each series above it, and its submissions and subseries through URL-addressable tabs. Only the
 * selected tab's content is mounted, so only it loads, and only once the series itself has loaded. Until then the
 * header and the section are skeletons. A series that does not exist or has ended leads to the not-found page, and one
 * the user may not read to the forbidden page.
 *
 * @param {IAdminSeriesPageContentProps} props The series shown.
 * @returns {JSX.Element} The series header and the selected tab's content.
 */
export const AdminSeriesPageContent = (props: IAdminSeriesPageContentProps) => {
  const { seriesId } = props;
  const api = useApi();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab: SeriesTab = searchParams.get('tab') === 'subseries' ? 'subseries' : 'submissions';

  const seriesQuery = getPageQueryState(
    useQuery({
      queryKey: seriesQueryKeys.adminDetail(seriesId),
      queryFn: ({ signal }) => api.series.getAdminSeries(seriesId, { signal })
    }),
    { 403: '/forbidden', 404: '/page-not-found' }
  );

  if (seriesQuery.redirectPath) {
    return <Navigate to={seriesQuery.redirectPath} replace />;
  }

  const series = seriesQuery.data?.series;

  return (
    <AdminPageLayout<SeriesTab>
      title={
        seriesQuery.isPending ? (
          <Skeleton variant="text" width={240} height={48} data-testid="series-title-skeleton" />
        ) : (
          (series?.name ?? 'Series')
        )
      }
      subtitle={seriesQuery.isPending ? <Skeleton variant="text" width={160} /> : series?.contributor_name}
      description={series?.description}
      descriptionDialogTitle="Series description"
      breadcrumbs={
        seriesQuery.isPending ? (
          <Skeleton variant="text" width={240} />
        ) : (
          <BreadcrumbTrail
            ariaLabel="breadcrumb"
            items={[
              { key: 'administration', label: 'Administration', to: '/admin' },
              { key: 'series-list', label: 'Series', to: '/admin/series' },
              ...buildSeriesBreadcrumbItems(series?.path.slice(0, -1) ?? [], buildAdminSeriesPath),
              { key: 'current', label: series?.name ?? 'Series' }
            ]}
          />
        )
      }
      tabs={[
        { value: 'submissions', label: 'Submissions', id: 'series-tab-submissions', ariaControls: 'series-panel' },
        { value: 'subseries', label: 'Subseries', id: 'series-tab-subseries', ariaControls: 'series-panel' }
      ]}
      activeTab={activeTab}
      onTabChange={(value) => {
        const next = new URLSearchParams(searchParams);
        next.set('tab', value);
        setSearchParams(next);
      }}>
      <QueryErrorDialog error={seriesQuery.error} label="series" />
      <Box id="series-panel" role="tabpanel" aria-labelledby={`series-tab-${activeTab}`}>
        {seriesQuery.isPending && (
          <Box data-testid="series-content-skeleton">
            <PageSection id="series-loading" label={<Skeleton variant="text" width={160} />}>
              <SkeletonTable />
            </PageSection>
          </Box>
        )}
        {series && activeTab === 'submissions' && <AdminSeriesSubmissionsContent seriesId={seriesId} />}
        {series && activeTab === 'subseries' && <AdminSeriesSubseriesContent series={series} />}
      </Box>
    </AdminPageLayout>
  );
};
