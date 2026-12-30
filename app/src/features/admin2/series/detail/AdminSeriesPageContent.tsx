import Box from '@mui/material/Box';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import Skeleton from '@mui/material/Skeleton';
import Typography from '@mui/material/Typography';
import { useQuery } from '@tanstack/react-query';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { SkeletonTable } from 'components/loading/SkeletonLoaders';
import { PageSection } from 'components/section/PageSection';
import { useApi } from 'hooks/useApi';
import { AdminPageLayout } from 'layouts/AdminPageLayout';
import { Navigate, Link as RouterLink, useSearchParams } from 'react-router-dom';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { getPageQueryState } from 'utils/page-query';
import { buildAdminSeriesPath } from 'utils/routes';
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
        <Breadcrumbs aria-label="breadcrumb">
          <Link component={RouterLink} to="/admin" underline="hover" color="inherit">
            Administration
          </Link>
          <Link component={RouterLink} to="/admin/series" underline="hover" color="inherit">
            Series
          </Link>
          {series?.path.slice(0, -1).map((ancestor) => (
            <Link
              key={ancestor.series_id}
              component={RouterLink}
              to={buildAdminSeriesPath(ancestor.series_id)}
              underline="hover"
              color="inherit">
              {ancestor.name}
            </Link>
          ))}
          <Typography variant="inherit" color="text.primary" aria-current="page">
            {seriesQuery.isPending ? <Skeleton variant="text" width={120} /> : (series?.name ?? 'Series')}
          </Typography>
        </Breadcrumbs>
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
