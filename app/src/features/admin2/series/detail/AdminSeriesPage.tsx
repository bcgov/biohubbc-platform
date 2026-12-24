import { Navigate, useParams } from 'react-router-dom';
import { parseRouteId } from 'utils/routes';
import { AdminSeriesPageContent } from './AdminSeriesPageContent';

/**
 * Administrative page of one series: validates the route's series id, then shows the series. The content is keyed by
 * series, so moving to another series starts with fresh table and dialog state.
 *
 * @returns {JSX.Element} The series, or a redirect when the id identifies no series.
 */
export const AdminSeriesPage = () => {
  const seriesId = parseRouteId(useParams<{ seriesId: string }>().seriesId);

  if (seriesId === null) {
    return <Navigate to="/page-not-found" replace />;
  }

  return <AdminSeriesPageContent key={seriesId} seriesId={seriesId} />;
};
