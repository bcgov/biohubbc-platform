import Container from '@mui/material/Container';
import Stack from '@mui/material/Stack';
import { useQuery } from '@tanstack/react-query';
import { BreadcrumbTrail } from 'components/breadcrumbs/BreadcrumbTrail';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { PageHeader } from 'components/header/PageHeader';
import { LoadingGuard } from 'components/loading/LoadingGuard';
import { SkeletonPage } from 'components/loading/SkeletonPage';
import { useApi } from 'hooks/useApi';
import { Navigate } from 'react-router-dom';
import { getPageQueryState } from 'utils/page-query';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { buildSeriesPath } from 'utils/routes';
import { buildSeriesBreadcrumbItems } from 'utils/series';
import { SeriesFeaturesSection } from './SeriesFeaturesSection';
import { SeriesSubseriesSection } from './SeriesSubseriesSection';

interface ISeriesPageContentProps {
  /** The series shown. */
  seriesId: number;
}

/**
 * Content of the public page of a series: its name and description under breadcrumbs, its public subseries, and the
 * features published in it and in every series under it. Every series above a public one is public too, so each
 * breadcrumb links to its page. A series that does not exist, has ended or is not public leads to the not-found page.
 *
 * @param {ISeriesPageContentProps} props The series shown.
 * @returns {JSX.Element} The series header, its subseries and its features.
 */
export const SeriesPageContent = (props: ISeriesPageContentProps) => {
  const { seriesId } = props;
  const api = useApi();

  const seriesQuery = getPageQueryState(
    useQuery({
      queryKey: seriesQueryKeys.publicDetail(seriesId),
      queryFn: ({ signal }) => api.series.getPublicSeries(seriesId, { signal })
    }),
    { 404: '/page-not-found' }
  );

  if (seriesQuery.redirectPath) {
    return <Navigate to={seriesQuery.redirectPath} replace />;
  }

  const data = seriesQuery.data;

  return (
    <>
      <QueryErrorDialog error={seriesQuery.error} label="series" />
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
                    { key: 'search', label: 'Search', to: '/search' },
                    ...buildSeriesBreadcrumbItems(data.series.path.slice(0, -1), buildSeriesPath),
                    { key: 'current', label: data.series.name }
                  ]}
                />
              }
            />
            <Container maxWidth="lg" sx={{ py: 4 }}>
              <Stack gap={3}>
                <SeriesSubseriesSection subseries={data.subseries} />
                <SeriesFeaturesSection seriesId={seriesId} />
              </Stack>
            </Container>
          </>
        )}
      </LoadingGuard>
    </>
  );
};
