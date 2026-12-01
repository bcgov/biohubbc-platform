import { ITabGroupItem } from 'components/tabs/TabGroup';
import { URL_PARAMS } from 'constants/query-params';
import { FeatureTypeCount } from 'interfaces/useSubmissionsApi.interface';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { getFeatureTypeDisplayLabel } from 'utils/feature-type';

/**
 * Feature-type tabs of a features table and the selected one.
 */
export interface IFeatureTypeTabsState {
  /** A tab for each feature type; the same array until the feature types change. */
  featureTypes: ITabGroupItem[];
  /** Selected feature type, or undefined while there are none. */
  activeFeatureType: string | undefined;
  /** Number of features of the selected feature type, or undefined while there are none. */
  totalCount: number | undefined;
  /** Selects another feature type and returns the table to its first page. */
  onFeatureTypeChange: (featureTypeName: string) => void;
}

/**
 * Selects one of a features table's feature types from the `feature_type` query parameter.
 *
 * A missing or unknown type falls back to the first. Selecting a type replaces the current history entry and removes
 * the cursor, which returns the table to its first page.
 *
 * @param {FeatureTypeCount[] | undefined} featureTypeCounts Feature types the table holds, in tab order;
 * undefined while they load. Pass the query's own array, since the tabs are rebuilt whenever it changes.
 * @returns {IFeatureTypeTabsState} The tabs, the selected feature type, and the change handler: the props of
 * `FeatureTypeFilterTabs`.
 */
export const useFeatureTypeTabs = (featureTypeCounts: FeatureTypeCount[] | undefined): IFeatureTypeTabsState => {
  const [searchParams, setSearchParams] = useSearchParams();

  const featureTypes = useMemo(
    () =>
      (featureTypeCounts ?? []).map(({ feature_type_name }) => ({
        value: feature_type_name,
        label: getFeatureTypeDisplayLabel(feature_type_name)
      })),
    [featureTypeCounts]
  );

  const requestedFeatureType = searchParams.get(URL_PARAMS.FEATURE_TYPE);
  const requestedTab = featureTypes.find((tab) => tab.value === requestedFeatureType);
  const activeFeatureType = (requestedTab ?? featureTypes.at(0))?.value;

  const onFeatureTypeChange = (featureTypeName: string) => {
    const next = new URLSearchParams(searchParams);
    next.set(URL_PARAMS.FEATURE_TYPE, featureTypeName);
    next.delete(URL_PARAMS.CURSOR);
    setSearchParams(next, { replace: true });
  };

  const totalCount = featureTypeCounts?.find((type) => type.feature_type_name === activeFeatureType)?.count;

  return { featureTypes, activeFeatureType, totalCount, onFeatureTypeChange };
};
