import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { keepPreviousDataWithin } from 'utils/query-client';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { GridRowParams, MuiEvent } from '@mui/x-data-grid';
import { skipToken, useQuery } from '@tanstack/react-query';
import { FeatureTypeFilterTabs } from 'components/tabs/FeatureTypeFilterTabs';
import { TabGroup } from 'components/tabs/TabGroup';
import { SubmissionDownloadButton } from 'features/submissions/components/download/SubmissionDownloadButton';
import { SubmissionDetailContent } from 'features/submissions/components/SubmissionDetailContent';
import { SubmissionFeatureTable } from 'features/submissions/components/SubmissionFeatureTable';
import { SubmissionFeatureRow } from 'features/submissions/components/SubmissionFeatureTable.interface';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useFeatureTypeTabs } from 'hooks/useFeatureTypeTabs';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { useMemo } from 'react';
import { Link as RouterLink, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { submissionQueryKeys } from 'utils/query-keys/submission-query-keys';
import { PortalSubmissionAbout } from './content/PortalSubmissionAbout';
import { PortalSubmissionUploads } from './content/PortalSubmissionUploads';

type PortalSubmissionTab = 'features' | 'uploads' | 'about';

const PORTAL_SUBMISSION_TABS = new Set<PortalSubmissionTab>(['features', 'uploads', 'about']);

/**
 * Portal submission detail page for the current user's submission. Submissions are private to their team and
 * administrators, so any other caller is sent to the forbidden page.
 *
 * The Features tab lists the submission's approved, current features of the selected feature type; the Uploads tab
 * lists its uploads, whose pages also show features that are unreviewed or superseded; the About tab lists its
 * metadata. The selected tab is kept in the `tab` query parameter, and the feature type in `feature_type`.
 *
 * @returns {JSX.Element}
 */
export const PortalSubmissionDetailPage = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab') as PortalSubmissionTab | null;
  const activeTab: PortalSubmissionTab =
    requestedTab && PORTAL_SUBMISSION_TABS.has(requestedTab) ? requestedTab : 'features';
  const { submissionId } = useParams<{ submissionId: string }>();
  const numericSubmissionId = submissionId ? Number(submissionId) : undefined;
  const api = useApi();

  const submissionQuery = useQuery({
    queryKey: submissionQueryKeys.record(numericSubmissionId ?? 0),
    queryFn: numericSubmissionId
      ? ({ signal }) => api.submissions.getSubmissionRecordWithSecurity(numericSubmissionId, { signal })
      : skipToken
  });

  const featureGrid = useServerPaginatedGridState({ defaultSort: { field: 'submission_feature_id', sort: 'asc' } });
  const featureTypesQuery = useQuery({
    queryKey: submissionQueryKeys.featureTypes(numericSubmissionId ?? 0),
    queryFn:
      numericSubmissionId && activeTab === 'features'
        ? ({ signal }) => api.submissions.getSubmissionFeatureTypes(numericSubmissionId, { signal })
        : skipToken
  });
  const featureTypeTabs = useFeatureTypeTabs(featureTypesQuery.data?.feature_types, featureGrid);
  const activeFeatureType = featureTypeTabs.activeFeatureType;
  // Features are requested once the feature type is known, and each type keeps its own previous page while paging.
  const featuresQuery = useQuery({
    queryKey: submissionQueryKeys.features(
      numericSubmissionId ?? 0,
      activeFeatureType ?? '',
      featureGrid.apiPagination
    ),
    queryFn:
      numericSubmissionId && activeTab === 'features' && activeFeatureType
        ? ({ signal }) =>
            api.submissions.getSubmissionFeatures(
              numericSubmissionId,
              { feature_type: activeFeatureType },
              featureGrid.apiPagination,
              { signal }
            )
        : skipToken,
    placeholderData: keepPreviousDataWithin(
      submissionQueryKeys.featuresOfType(numericSubmissionId ?? 0, activeFeatureType ?? '')
    )
  });
  const featureRows = useMemo(
    () =>
      featuresQuery.data?.features.map((feature) => ({
        submission_feature_id: feature.submission_feature_id,
        feature_type_name: feature.feature_type_name
      })) ?? [],
    [featuresQuery.data]
  );

  const submission = submissionQuery.data;

  const handleRowClick = (params: GridRowParams<SubmissionFeatureRow>, _event: MuiEvent<React.MouseEvent>) => {
    navigate(`/portal/submission/${submissionId}/feature/${params.row.submission_feature_id}${location.search}`);
  };

  const submissionErrorStatus = (submissionQuery.error as APIError | null)?.status;
  const featureTypesErrorStatus = (featureTypesQuery.error as APIError | null)?.status;
  const featuresErrorStatus = (featuresQuery.error as APIError | null)?.status;
  const errorStatuses = [submissionErrorStatus, featureTypesErrorStatus, featuresErrorStatus];
  if (errorStatuses.some((status) => status === 401 || status === 403)) {
    return <Navigate to="/forbidden" replace />;
  }

  return (
    <>
      <QueryErrorDialog error={submissionQuery.error} label="submission" />
      <QueryErrorDialog error={featureTypesQuery.error} label="submission feature types" />
      <QueryErrorDialog error={featuresQuery.error} label="submission features" />
      <SubmissionDetailContent
        isSubmissionLoading={submissionQuery.isPending}
        submission={submission}
        breadcrumbs={
          <Breadcrumbs aria-label="breadcrumb">
            <Link component={RouterLink} to="/portal" underline="hover" color="inherit">
              Portal
            </Link>
            <Link component={RouterLink} to="/portal/submission" underline="hover" color="inherit">
              Submissions
            </Link>
            <Typography color="text.primary">{submission?.name}</Typography>
          </Breadcrumbs>
        }
        subheader={submission?.description && <Typography color="text.secondary">{submission.description}</Typography>}
        tabs={
          <TabGroup<PortalSubmissionTab>
            value={activeTab}
            onChange={(value) => {
              const next = new URLSearchParams(searchParams);
              next.set('tab', value);
              setSearchParams(next);
            }}
            ariaLabel="Submission sections"
            tabs={[
              { value: 'features', label: 'Features' },
              { value: 'uploads', label: 'Uploads' },
              { value: 'about', label: 'About' }
            ]}
          />
        }>
        {activeTab === 'features' && (
          <SubmissionFeatureTable
            featureTypeTabs={<FeatureTypeFilterTabs {...featureTypeTabs} />}
            rows={featureRows}
            rowCount={featuresQuery.data?.pagination.total ?? 0}
            isLoading={featureTypesQuery.isLoading || (featuresQuery.isFetching && !featuresQuery.data)}
            onRowClick={handleRowClick}
            paginationModel={featureGrid.paginationModel}
            onPaginationModelChange={featureGrid.handlePaginationChange}
            sortModel={featureGrid.sortModel}
            onSortModelChange={featureGrid.handleSortChange}
            headerContent={submission && <SubmissionDownloadButton submissionId={submission.submission_id} />}
          />
        )}
        {activeTab === 'uploads' && submission && (
          <PortalSubmissionUploads submissionId={submission.submission_id} submissionUuid={submission.uuid} />
        )}
        {activeTab === 'about' && submission && <PortalSubmissionAbout submission={submission} />}
      </SubmissionDetailContent>
    </>
  );
};
