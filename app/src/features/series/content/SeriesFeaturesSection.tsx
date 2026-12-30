import Typography from '@mui/material/Typography';
import { QueryErrorDialog } from 'components/dialog/QueryErrorDialog';
import { PageSection } from 'components/section/PageSection';
import { FeatureTypeFilterTabs } from 'components/tabs/FeatureTypeFilterTabs';
import { URL_PARAMS } from 'constants/query-params';
import { SEARCH_RESULT_TABLE_VIEW_OPTIONS, SEARCH_RESULT_VIEW } from 'constants/search';
import { SearchResultContent } from 'features/search/result/content/SearchResultContent';
import { useSearchPagination } from 'features/search/result/hooks/useSearchPagination';
import { useSearchResultPagingSort } from 'features/search/result/hooks/useSearchResultPagingSort';
import { useSearchResults } from 'features/search/result/hooks/useSearchResults';
import { buildAllSearchFeatureTypeLinks } from 'features/search/utils/search-feature-type-links';
import { useCodesQuery } from 'hooks/useCodesQuery';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { buildFeaturePath, buildPublicPropertyValuePathResolvers } from 'utils/routes';

interface ISeriesFeaturesSectionProps {
  /** The series whose features, and those of every series under it, are listed. */
  seriesId: number;
}

/**
 * Features section of a public series page: the features of every submission in the series and in the series under it,
 * one feature type at a time, found by the feature search limited to the series.
 *
 * The tabs are those of the search results page, one for every active feature type. The selected one is kept in the
 * `feature_type` query parameter, beside the search's own sorting and paging parameters; a missing or unknown type
 * selects the first tab. Only the table view is offered, because map tiles cannot be limited to a series.
 *
 * @param {ISeriesFeaturesSectionProps} props The series searched.
 * @returns {JSX.Element} The feature-type tabs over the features found.
 */
export const SeriesFeaturesSection = (props: ISeriesFeaturesSectionProps) => {
  const { seriesId } = props;
  const navigate = useNavigate();
  const codesQuery = useCodesQuery();
  const { searchParams, setSearchParams } = useSearchPagination();
  const [view, setView] = useState<SEARCH_RESULT_VIEW>(SEARCH_RESULT_VIEW.TABLE);
  const pathResolvers = useMemo(() => buildPublicPropertyValuePathResolvers(), []);

  const featureTypes = useMemo(
    () => buildAllSearchFeatureTypeLinks(codesQuery.data?.feature_type_with_properties),
    [codesQuery.data?.feature_type_with_properties]
  );
  const requestedFeatureType = searchParams.get(URL_PARAMS.FEATURE_TYPE);
  const requestedTab = featureTypes.find((tab) => tab.value === requestedFeatureType);
  const activeFeatureType = (requestedTab ?? featureTypes.at(0))?.value;

  const { rows, properties, isLoading, cursor, totalCount } = useSearchResults(
    activeFeatureType,
    Boolean(activeFeatureType),
    null,
    undefined,
    seriesId
  );
  const { activeSort, sortOptions, handleSortChange, handlePageChange, handlePageSizeChange } =
    useSearchResultPagingSort({ cursor, setSearchParams });

  return (
    <PageSection
      id="series-features"
      label={
        <>
          Features{' '}
          {totalCount !== undefined && (
            <Typography sx={{ fontSize: 'inherit' }} color="textSecondary" component="span">
              ({totalCount})
            </Typography>
          )}
        </>
      }>
      <QueryErrorDialog error={codesQuery.error} label="feature types" />
      <FeatureTypeFilterTabs
        featureTypes={featureTypes}
        activeFeatureType={activeFeatureType}
        onFeatureTypeChange={(featureTypeName) => setSearchParams({ [URL_PARAMS.FEATURE_TYPE]: featureTypeName })}
      />
      <SearchResultContent
        rows={rows}
        featureTypeProperties={properties}
        pathResolvers={pathResolvers}
        isLoading={activeFeatureType ? isLoading : codesQuery.isPending}
        cursor={cursor}
        totalCount={totalCount}
        sortOptions={sortOptions}
        activeSort={activeSort}
        view={view}
        viewOptions={SEARCH_RESULT_TABLE_VIEW_OPTIONS}
        minHeight={520}
        toolbarPaddingY={2}
        onSortChange={handleSortChange}
        onViewChange={setView}
        onResultClick={(result) => navigate(buildFeaturePath(result.submission_feature_id))}
        onPageChange={handlePageChange}
        onPageSizeChange={handlePageSizeChange}
      />
    </PageSection>
  );
};
