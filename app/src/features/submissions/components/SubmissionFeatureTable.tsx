import Box from '@mui/material/Box';
import Divider from '@mui/material/Divider';
import Typography from '@mui/material/Typography';
import { LoadingGuard } from 'components/loading/LoadingGuard';
import { SkeletonTable } from 'components/loading/SkeletonLoaders';
import { CustomPagination } from 'components/pagination/CustomPagination';
import { PageSection } from 'components/section/PageSection';
import { FeatureTypeFilterTabs } from 'components/tabs/FeatureTypeFilterTabs';
import { SearchResultTableLayout } from 'features/search/result/layout/table/SearchResultTableLayout';
import { IFeatureTypeTabsState } from 'hooks/useFeatureTypeTabs';
import { FeatureTableRow } from 'interfaces/useSearchApi.interface';
import { SubmissionFeaturesResponse } from 'interfaces/useSubmissionsApi.interface';
import { ReactNode } from 'react';
import { CursorPagination } from 'types/pagination';
import { SubmissionPropertyValuePathResolvers } from 'utils/routes.interface';

interface SubmissionFeatureTableProps {
  /** Feature types the table holds and the selected one. */
  featureTypeTabs: IFeatureTypeTabsState;
  /** Page of features of the selected type, or undefined until one has loaded. */
  page: SubmissionFeaturesResponse | undefined;
  /** Whether there is no page to show yet. */
  isLoading: boolean;
  /** Cursor pagination state of the page. */
  cursor: CursorPagination;
  /** Link targets of property values. */
  pathResolvers: SubmissionPropertyValuePathResolvers;
  /** Message shown when there are no features. */
  noRowsMessage: string;
  /** Navigates to the supplied cursor position. */
  onPageChange: (cursor: string) => void;
  /** Applies a new row count per page. */
  onPageSizeChange: (pageSize: number) => void;
  /** Opens the selected feature. */
  onRowClick?: (feature: FeatureTableRow) => void;
  /** Actions shown beside the Features heading. */
  headerContent?: ReactNode;
}

/**
 * Renders one cursor page of features of the selected feature type in a Features section, with a tab for each feature
 * type and a column for each of the selected type's properties, as search results show them.
 *
 * @param {SubmissionFeatureTableProps} props Feature type tabs, the page of features, and pagination controls.
 * @returns {JSX.Element} Feature table within its Features section.
 */
export const SubmissionFeatureTable = ({
  featureTypeTabs,
  page,
  isLoading,
  cursor,
  pathResolvers,
  noRowsMessage,
  onPageChange,
  onPageSizeChange,
  onRowClick,
  headerContent
}: SubmissionFeatureTableProps) => {
  const features = page?.features ?? [];

  return (
    <PageSection id="submission-features" headerContent={headerContent} label="Features">
      <FeatureTypeFilterTabs {...featureTypeTabs} />
      <LoadingGuard
        isLoading={isLoading}
        isLoadingFallback={<SkeletonTable />}
        hasNoData={features.length === 0}
        hasNoDataFallback={
          <Box display="flex" justifyContent="center" alignItems="center" minHeight={300} p={2}>
            <Typography variant="body2" color="text.secondary">
              {noRowsMessage}
            </Typography>
          </Box>
        }>
        <SearchResultTableLayout
          results={features}
          featureTypeProperties={page?.properties ?? []}
          pathResolvers={pathResolvers}
          onClick={onRowClick}
        />
      </LoadingGuard>
      <Divider />
      <Box sx={{ px: 2, py: 1 }}>
        <CustomPagination
          cursor={cursor}
          rowCount={features.length}
          totalCount={featureTypeTabs.totalCount}
          onPageChange={onPageChange}
          onPageSizeChange={onPageSizeChange}
        />
      </Box>
    </PageSection>
  );
};
