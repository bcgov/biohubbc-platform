import { skipToken, useQuery } from '@tanstack/react-query';
import { useSearchPagination } from 'features/search/result/hooks/useSearchPagination';
import { useSearchResultPagingSort } from 'features/search/result/hooks/useSearchResultPagingSort';
import { SubmissionFeatureTable } from 'features/submissions/components/SubmissionFeatureTable';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { useFeatureTypeTabs } from 'hooks/useFeatureTypeTabs';
import { useServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { ISubmissionUploadReviewDetail, ReconciliationFeatureScope } from 'interfaces/useAdminApi.interface';
import { useEffect, useMemo } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiPaginationRequestOptions } from 'types/pagination';
import { toCursorPagination } from 'utils/pagination';
import { buildPublicPropertyValuePathResolvers } from 'utils/routes';
import { keepPreviousDataWithin } from 'utils/query-client';
import { submissionUploadQueryKeys } from '../../submission-upload-query-keys';
import {
  ReconciliationTab,
  SubmissionUploadReviewValidationReconciliationHeader
} from '../header/SubmissionUploadReviewValidationReconciliationHeader';
import { SubmissionUploadReviewValidationReconciliationFeatureTypesTable } from '../table/SubmissionUploadReviewValidationReconciliationFeatureTypesTable';

interface SubmissionUploadReviewValidationReconciliationContentProps {
  scope: ReconciliationFeatureScope;
  review: ISubmissionUploadReviewDetail;
  label: string;
}

// The largest page the feature types endpoint serves, so the Features tab gets a tab for each of the outcome's types.
const FEATURE_TYPE_TABS_PAGINATION: ApiPaginationRequestOptions = {
  page: 1,
  limit: 200,
  sort: 'feature_type_name',
  order: 'asc'
};

/**
 * Compose the outcome header with the active tab: one page of the outcome's feature types, or one cursor
 * page of its features of the selected feature type. Only the active tab's page is loaded. The selected feature type
 * and the cursor are kept in the URL.
 * @param {SubmissionUploadReviewValidationReconciliationContentProps} props Validated outcome and review.
 * @returns {JSX.Element} Outcome layout with the active tab's table.
 */
export const SubmissionUploadReviewValidationReconciliationContent = ({
  scope,
  review,
  label
}: SubmissionUploadReviewValidationReconciliationContentProps) => {
  const api = useApi();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { setSnackbar } = useDialogContext();
  const activeTab: ReconciliationTab = searchParams.get('tab') === 'features' ? 'features' : 'feature-types';
  const featureTypesGrid = useServerPaginatedGridState({ defaultSort: { field: 'feature_type_name', sort: 'asc' } });
  const { cursorPagination, setSearchParams: setPaginationParams } = useSearchPagination();
  const featureTypesQuery = useQuery({
    queryKey: submissionUploadQueryKeys.featureTypes(scope, featureTypesGrid.apiPagination),
    queryFn:
      activeTab === 'feature-types'
        ? ({ signal }) => api.admin.listSubmissionUploadFeatureTypes(scope, featureTypesGrid.apiPagination, { signal })
        : skipToken,
    placeholderData: keepPreviousDataWithin(submissionUploadQueryKeys.featureTypesAll(scope))
  });
  const featureTypeTabsQuery = useQuery({
    queryKey: submissionUploadQueryKeys.featureTypes(scope, FEATURE_TYPE_TABS_PAGINATION),
    queryFn:
      activeTab === 'features'
        ? ({ signal }) => api.admin.listSubmissionUploadFeatureTypes(scope, FEATURE_TYPE_TABS_PAGINATION, { signal })
        : skipToken
  });
  const featureTypeTabs = useFeatureTypeTabs(featureTypeTabsQuery.data?.feature_types);
  const activeFeatureType = featureTypeTabs.activeFeatureType;
  // Features are requested once the feature type is known, and each type keeps its own previous page while paging.
  const featuresQuery = useQuery({
    queryKey: submissionUploadQueryKeys.reconciliationFeatures(scope, activeFeatureType ?? '', cursorPagination),
    queryFn:
      activeTab === 'features' && activeFeatureType
        ? ({ signal }) =>
            api.admin.getReconciliationFeatures(scope, { feature_type: activeFeatureType }, cursorPagination, {
              signal
            })
        : skipToken,
    placeholderData: keepPreviousDataWithin(
      submissionUploadQueryKeys.reconciliationFeaturesAll(scope, activeFeatureType ?? '')
    )
  });
  const cursor = toCursorPagination(cursorPagination, featuresQuery.data?.pagination);
  const { handlePageChange, handlePageSizeChange } = useSearchResultPagingSort({
    cursor,
    setSearchParams: setPaginationParams
  });
  const pathResolvers = useMemo(() => buildPublicPropertyValuePathResolvers(), []);
  const error = featureTypesQuery.error ?? featureTypeTabsQuery.error ?? featuresQuery.error;

  useEffect(() => {
    if (error) {
      setSnackbar({ open: true, snackbarMessage: error.message });
    }
  }, [error, setSnackbar]);

  return (
    <SubmissionUploadReviewValidationReconciliationHeader
      submissionId={scope.submissionId}
      review={review}
      label={label}
      activeTab={activeTab}
      onTabChange={(tab) => {
        const next = new URLSearchParams(searchParams);
        next.set('tab', tab);
        setSearchParams(next);
      }}>
      {activeTab === 'feature-types' ? (
        <SubmissionUploadReviewValidationReconciliationFeatureTypesTable
          featureTypes={featureTypesQuery.data?.feature_types ?? []}
          rowCount={featureTypesQuery.data?.pagination.total ?? 0}
          grid={featureTypesGrid}
          isLoading={featureTypesQuery.isLoading}
          hasError={featureTypesQuery.isError}
          onFeatureTypeClick={(featureTypeName) =>
            navigate(`${location.pathname}/feature-type/${encodeURIComponent(featureTypeName)}`)
          }
        />
      ) : (
        <SubmissionFeatureTable
          featureTypeTabs={featureTypeTabs}
          page={featuresQuery.data}
          isLoading={featureTypeTabsQuery.isLoading || featuresQuery.isLoading}
          cursor={cursor}
          pathResolvers={pathResolvers}
          noRowsMessage={
            featureTypeTabsQuery.isError || featuresQuery.isError ? 'Unable to load features.' : 'No features found.'
          }
          onPageChange={handlePageChange}
          onPageSizeChange={handlePageSizeChange}
        />
      )}
    </SubmissionUploadReviewValidationReconciliationHeader>
  );
};
