import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { skipToken, useQuery } from '@tanstack/react-query';
import { SubmissionFeaturePropertiesSection } from 'components/property/SubmissionFeaturePropertiesSection';
import { URL_PARAMS } from 'constants/query-params';
import { SubmissionFeatureLayout } from 'features/submissions/page/features/components/SubmissionFeatureLayout';
import { CreateSubmissionFeatureTileSession } from 'features/submissions/page/features/components/map/useSubmissionFeatureTileSession';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { useCallback, useMemo } from 'react';
import { Link as RouterLink, Navigate, useLocation, useParams } from 'react-router-dom';
import { getFeatureTypeDisplayLabel } from 'utils/feature-type';
import { keepPreviousDataWithin } from 'utils/query-client';
import { submissionQueryKeys } from 'utils/query-keys/submission-query-keys';
import { buildSubmissionFeaturePath, buildSubmissionPropertyValuePathResolvers, parseRouteId } from 'utils/routes';

/**
 * Portal submission feature detail page scoped to the current user's submission.
 *
 * Owns portal route parsing, submission and feature loading, authorization error handling, and portal-scoped feature
 * detail layout. The page is for the submission's team and reads through the submission's own feature routes, so it
 * also shows unreviewed and superseded features (a superseded one carries the superseded banner). A caller outside the
 * team who is not an administrator, or whose team policy grants do not reach the feature within this submission, is sent to the forbidden page. A
 * feature the submission does not have is therefore not found for system administrators, and forbidden to everyone else.
 *
 * A feature opened from an upload carries it in the `upload` query parameter, and its breadcrumb returns there.
 *
 * @returns {JSX.Element} Portal submission feature detail page.
 */
export const PortalSubmissionFeaturePage = () => {
  const location = useLocation();
  const api = useApi();
  const params = useParams<{ submissionId: string; submissionFeatureId: string }>();
  const submissionId = parseRouteId(params.submissionId);
  const submissionFeatureId = parseRouteId(params.submissionFeatureId);

  // The submission names the breadcrumb; it is private to its team, so the feature itself does not carry it.
  const submissionQuery = useQuery({
    queryKey: submissionQueryKeys.record(submissionId ?? 0),
    queryFn:
      submissionId === null || submissionFeatureId === null
        ? skipToken
        : ({ signal }) => api.submissions.getSubmissionRecordWithSecurity(submissionId, { signal })
  });
  const featureQuery = useQuery({
    queryKey: submissionQueryKeys.submissionFeatureDetail(submissionId ?? 0, submissionFeatureId ?? 0),
    queryFn:
      submissionId === null || submissionFeatureId === null
        ? skipToken
        : ({ signal }) => api.features.getSubmissionFeatureBySubmissionId(submissionId, submissionFeatureId, { signal })
  });
  const feature = featureQuery.data?.feature;
  const submissionUploadId = new URLSearchParams(location.search).get(URL_PARAMS.UPLOAD);
  const submissionSearch = submissionUploadId ? '?tab=uploads' : location.search;
  const pathResolvers = useMemo(
    () => ({
      ...buildSubmissionPropertyValuePathResolvers('/portal/submission', location.search),
      // The query string describes this submission, so it is not carried to a feature of another one.
      getSubmissionFeaturePath: (referencedSubmissionId: number, referencedFeatureId: number) =>
        buildSubmissionFeaturePath(
          '/portal/submission',
          referencedSubmissionId,
          referencedFeatureId,
          referencedSubmissionId === submissionId ? location.search : ''
        )
    }),
    [location.search, submissionId]
  );

  const propertyGrid = useServerPaginatedGridState({ defaultSort: { field: 'property', sort: 'asc' } });
  const propertyParams = { search: propertyGrid.debouncedSearchTerm, ...propertyGrid.apiPagination };
  const propertiesQuery = useQuery({
    queryKey: submissionQueryKeys.submissionFeatureProperties(
      submissionId ?? 0,
      submissionFeatureId ?? 0,
      propertyParams
    ),
    queryFn:
      submissionId === null || submissionFeatureId === null
        ? skipToken
        : ({ signal }) =>
            api.features.getSubmissionFeaturePropertiesBySubmissionId(
              submissionId,
              submissionFeatureId,
              propertyParams,
              {
                signal
              }
            ),
    placeholderData: keepPreviousDataWithin(
      submissionQueryKeys.submissionFeature(submissionId ?? 0, submissionFeatureId ?? 0)
    )
  });

  const createTileSession = useCallback<CreateSubmissionFeatureTileSession>(
    (featureId, signal) =>
      api.martin.createSubmissionFeatureTileSessionBySubmissionId(submissionId ?? 0, featureId, { signal }),
    [api, submissionId]
  );

  // Portal pages belong to the submission's team, so access to the submission governs the page as well as the feature.
  const submissionErrorStatus = (submissionQuery.error as APIError | null)?.status;
  const featureErrorStatus = (featureQuery.error as APIError | null)?.status;
  if ([submissionErrorStatus, featureErrorStatus].some((status) => status === 401 || status === 403)) {
    return <Navigate to="/forbidden" replace />;
  }

  // The route's grant check refuses a feature id that is not in the submission (forbidden above). System administrators
  // bypass it, so for them the feature is not found.
  if (submissionId === null || submissionFeatureId === null || featureErrorStatus === 404) {
    return <Navigate to="/page-not-found" replace />;
  }

  return (
    <SubmissionFeatureLayout
      isLoading={featureQuery.isLoading}
      feature={feature}
      rootBreadcrumbLabel="Submissions"
      rootBreadcrumbTo="/portal/submission"
      getFeaturePath={(featureId) =>
        buildSubmissionFeaturePath('/portal/submission', submissionId, featureId, location.search)
      }
      createTileSession={createTileSession}
      breadcrumbs={
        feature && (
          <Breadcrumbs aria-label="breadcrumb">
            <Link component={RouterLink} to="/portal" underline="hover" color="inherit">
              Portal
            </Link>
            <Link component={RouterLink} to="/portal/submission" underline="hover" color="inherit">
              Submissions
            </Link>
            <Link
              component={RouterLink}
              to={`/portal/submission/${submissionId}${submissionSearch}`}
              underline="hover"
              color="inherit">
              {submissionQuery.data?.name ?? 'Submission'}
            </Link>
            {submissionUploadId && (
              <Link
                component={RouterLink}
                to={`/portal/submission/${submissionId}/upload/${encodeURIComponent(submissionUploadId)}`}
                underline="hover"
                color="inherit">
                Upload
              </Link>
            )}
            <Typography color="text.primary">{getFeatureTypeDisplayLabel(feature.feature_type_name)}</Typography>
          </Breadcrumbs>
        )
      }>
      <SubmissionFeaturePropertiesSection
        submissionId={submissionId}
        pathResolvers={pathResolvers}
        rows={propertiesQuery.data?.properties ?? []}
        rowCount={propertiesQuery.data?.pagination.total ?? 0}
        isLoading={propertiesQuery.isFetching && !propertiesQuery.data}
        paginationModel={propertyGrid.paginationModel}
        setPaginationModel={propertyGrid.handlePaginationChange}
        sortModel={propertyGrid.sortModel}
        setSortModel={propertyGrid.handleSortChange}
        searchTerm={propertyGrid.searchTerm}
        onSearch={propertyGrid.handleSearch}
      />
    </SubmissionFeatureLayout>
  );
};
