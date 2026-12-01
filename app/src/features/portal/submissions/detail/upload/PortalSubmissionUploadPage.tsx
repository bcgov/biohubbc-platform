import Breadcrumbs from '@mui/material/Breadcrumbs';
import Container from '@mui/material/Container';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { skipToken, useQuery } from '@tanstack/react-query';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { PageHeader } from 'components/header/PageHeader';
import { TabGroup } from 'components/tabs/TabGroup';
import { URL_PARAMS } from 'constants/query-params';
import { useSearchPagination } from 'features/search/result/hooks/useSearchPagination';
import { useSearchResultPagingSort } from 'features/search/result/hooks/useSearchResultPagingSort';
import { SubmissionFeatureTable } from 'features/submissions/components/SubmissionFeatureTable';
import { APIError } from 'hooks/api/useAxios';
import { useApi } from 'hooks/useApi';
import { useFeatureTypeTabs } from 'hooks/useFeatureTypeTabs';
import { FeatureTableRow } from 'interfaces/useSearchApi.interface';
import { useMemo } from 'react';
import { Link as RouterLink, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { toCursorPagination } from 'utils/pagination';
import { keepPreviousDataWithin } from 'utils/query-client';
import { submissionQueryKeys } from 'utils/query-keys/submission-query-keys';
import { buildSubmissionPropertyValuePathResolvers, parseRouteId } from 'utils/routes';
import { PortalSubmissionUploadAbout } from './content/PortalSubmissionUploadAbout';

type PortalSubmissionUploadTab = 'features' | 'about';

/**
 * Portal page of one of a submission's uploads, for the submission's team.
 *
 * Lists every feature of the selected feature type the upload stored, whatever its lifecycle: unreviewed features of
 * an upload awaiting review, and features a later upload has since superseded. Selecting a feature opens its Portal
 * feature page. A caller who is
 * neither in the submission's team nor an administrator is sent to the forbidden page, and an upload that is not in the
 * submission is not found.
 *
 * The Features tab lists the upload's features and the About tab its metadata; the selected tab is kept in the `tab`
 * query parameter, and the feature type in `feature_type`.
 *
 * @returns {JSX.Element} Portal submission upload page.
 */
export const PortalSubmissionUploadPage = () => {
  const api = useApi();
  const navigate = useNavigate();
  const params = useParams<{ submissionId: string; submissionUploadId: string }>();
  const submissionId = parseRouteId(params.submissionId);
  const submissionUploadId = params.submissionUploadId;
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab: PortalSubmissionUploadTab = searchParams.get('tab') === 'about' ? 'about' : 'features';

  const submissionQuery = useQuery({
    queryKey: submissionQueryKeys.record(submissionId ?? 0),
    queryFn:
      submissionId === null
        ? skipToken
        : ({ signal }) => api.submissions.getSubmissionRecordWithSecurity(submissionId, { signal })
  });

  const submissionUuid = submissionQuery.data?.uuid;
  const uploadQuery = useQuery({
    queryKey: submissionQueryKeys.upload(submissionId ?? 0, submissionUploadId ?? ''),
    queryFn:
      submissionUuid === undefined || !submissionUploadId
        ? skipToken
        : ({ signal }) => api.submissions.getSubmissionUpload(submissionUuid, submissionUploadId, { signal })
  });

  const { cursorPagination, setSearchParams: setPaginationParams } = useSearchPagination();
  const featureTypesQuery = useQuery({
    queryKey: submissionQueryKeys.uploadFeatureTypes(submissionId ?? 0, submissionUploadId ?? ''),
    queryFn:
      submissionId === null || !submissionUploadId
        ? skipToken
        : ({ signal }) => api.submissions.getSubmissionUploadFeatureTypes(submissionId, submissionUploadId, { signal })
  });
  const featureTypeTabs = useFeatureTypeTabs(featureTypesQuery.data?.feature_types);
  const activeFeatureType = featureTypeTabs.activeFeatureType;
  // Features are requested once the feature type is known, and each type keeps its own previous page while paging.
  const featuresQuery = useQuery({
    queryKey: submissionQueryKeys.uploadFeatures(
      submissionId ?? 0,
      submissionUploadId ?? '',
      activeFeatureType ?? '',
      cursorPagination
    ),
    queryFn:
      submissionId === null || !submissionUploadId || !activeFeatureType
        ? skipToken
        : ({ signal }) =>
            api.submissions.getSubmissionUploadFeatures(
              submissionId,
              submissionUploadId,
              { feature_type: activeFeatureType },
              cursorPagination,
              { signal }
            ),
    placeholderData: keepPreviousDataWithin(
      submissionQueryKeys.uploadFeaturesOfType(submissionId ?? 0, submissionUploadId ?? '', activeFeatureType ?? '')
    )
  });

  const cursor = toCursorPagination(cursorPagination, featuresQuery.data?.pagination);
  const { handlePageChange, handlePageSizeChange } = useSearchResultPagingSort({
    cursor,
    setSearchParams: setPaginationParams
  });
  // The feature page links back to the upload it was opened from.
  const featureSearch = `?${new URLSearchParams({ [URL_PARAMS.UPLOAD]: submissionUploadId ?? '' })}`;
  const pathResolvers = useMemo(
    () => buildSubmissionPropertyValuePathResolvers('/portal/submission', featureSearch),
    [featureSearch]
  );

  const submissionErrorStatus = (submissionQuery.error as APIError | null)?.status;
  const featureTypesErrorStatus = (featureTypesQuery.error as APIError | null)?.status;
  const featuresErrorStatus = (featuresQuery.error as APIError | null)?.status;
  const uploadErrorStatus = (uploadQuery.error as APIError | null)?.status;
  const errorStatuses = [submissionErrorStatus, featureTypesErrorStatus, featuresErrorStatus, uploadErrorStatus];
  if (errorStatuses.some((status) => status === 401 || status === 403)) {
    return <Navigate to="/forbidden" replace />;
  }

  if (submissionId === null || !submissionUploadId || errorStatuses.includes(404)) {
    return <Navigate to="/page-not-found" replace />;
  }

  const handleRowClick = (feature: FeatureTableRow) => {
    navigate(pathResolvers.getSubmissionFeaturePath(submissionId, feature.submission_feature_id));
  };

  return (
    <>
      <QueryErrorDialog error={submissionQuery.error} label="submission" />
      <QueryErrorDialog error={featureTypesQuery.error} label="upload feature types" />
      <QueryErrorDialog error={featuresQuery.error} label="upload features" />
      <QueryErrorDialog error={uploadQuery.error} label="upload" />
      <PageHeader
        maxWidth="lg"
        label="Upload"
        subheader={<Typography color="text.secondary">{submissionUploadId}</Typography>}
        breadcrumbs={
          <Breadcrumbs aria-label="breadcrumb">
            <Link component={RouterLink} to="/portal" underline="hover" color="inherit">
              Portal
            </Link>
            <Link component={RouterLink} to="/portal/submission" underline="hover" color="inherit">
              Submissions
            </Link>
            <Link
              component={RouterLink}
              to={`/portal/submission/${submissionId}?tab=uploads`}
              underline="hover"
              color="inherit">
              {submissionQuery.data?.name ?? 'Submission'}
            </Link>
            <Typography color="text.primary">Upload</Typography>
          </Breadcrumbs>
        }
        tabs={
          <TabGroup<PortalSubmissionUploadTab>
            value={activeTab}
            onChange={(value) => {
              const next = new URLSearchParams(searchParams);
              next.set('tab', value);
              setSearchParams(next);
            }}
            ariaLabel="Upload sections"
            tabs={[
              { value: 'features', label: 'Features' },
              { value: 'about', label: 'About' }
            ]}
          />
        }
      />
      <Container maxWidth="lg" sx={{ py: 4 }}>
        {activeTab === 'features' && (
          <SubmissionFeatureTable
            featureTypeTabs={featureTypeTabs}
            page={featuresQuery.data}
            isLoading={featureTypesQuery.isLoading || featuresQuery.isLoading}
            cursor={cursor}
            pathResolvers={pathResolvers}
            noRowsMessage="No features found for this submission."
            onPageChange={handlePageChange}
            onPageSizeChange={handlePageSizeChange}
            onRowClick={handleRowClick}
          />
        )}
        {activeTab === 'about' && uploadQuery.data && <PortalSubmissionUploadAbout upload={uploadQuery.data} />}
      </Container>
    </>
  );
};
