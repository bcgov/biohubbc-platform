import { Navigate, useParams } from 'react-router-dom';
import { parseRouteId } from 'utils/routes';
import { PortalSeriesDetailContent } from './PortalSeriesDetailContent';

/**
 * Portal page of one series: validates the route's series id, then shows the series. The content is keyed by series, so
 * moving to another series, such as a subseries just created, starts with fresh table and dialog state.
 *
 * @returns {JSX.Element} The series, or a redirect when the id identifies no series.
 */
export const PortalSeriesDetailPage = () => {
  const seriesId = parseRouteId(useParams<{ seriesId: string }>().seriesId);

  if (seriesId === null) {
    return <Navigate to="/page-not-found" replace />;
  }

  return <PortalSeriesDetailContent key={seriesId} seriesId={seriesId} />;
};
