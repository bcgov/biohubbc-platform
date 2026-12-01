import { ITabGroupItem } from 'components/tabs/TabGroup';
import { URL_PARAMS } from 'constants/query-params';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { getFeatureTypeDisplayLabel } from 'utils/feature-type';
import { IServerPaginatedGridState } from './useServerPaginatedGridState';

/**
 * Feature-type tabs of a features table and the selected one.
 */
export interface IFeatureTypeTabsState {
  /** A tab for each feature type; the same array until the feature types change. */
  featureTypes: ITabGroupItem[];
  /** Selected feature type, or undefined while there are none. */
  activeFeatureType: string | undefined;
  /** Selects another feature type and returns the table to its first page. */
  onFeatureTypeChange: (featureTypeName: string) => void;
}

/**
 * Selects one of a features table's feature types from the `feature_type` query parameter.
 *
 * A missing or unknown type falls back to the first. Selecting a type replaces the current history entry and returns
 * the grid to its first page.
 *
 * @param {{ feature_type_name: string }[] | undefined} featureTypeNames Feature types the table holds, in tab order;
 * undefined while they load. Pass the query's own array, since the tabs are rebuilt whenever it changes.
 * @param {IServerPaginatedGridState} grid Pagination state of the table the tabs filter.
 * @returns {IFeatureTypeTabsState} The tabs, the selected feature type, and the change handler: the props of
 * `FeatureTypeFilterTabs`.
 */
export const useFeatureTypeTabs = (
  featureTypeNames: { feature_type_name: string }[] | undefined,
  grid: IServerPaginatedGridState
): IFeatureTypeTabsState => {
  const [searchParams, setSearchParams] = useSearchParams();

  const featureTypes = useMemo(
    () =>
      (featureTypeNames ?? []).map(({ feature_type_name }) => ({
        value: feature_type_name,
        label: getFeatureTypeDisplayLabel(feature_type_name)
      })),
    [featureTypeNames]
  );

  const requestedFeatureType = searchParams.get(URL_PARAMS.FEATURE_TYPE);
  const requestedTab = featureTypes.find((tab) => tab.value === requestedFeatureType);
  const activeFeatureType = (requestedTab ?? featureTypes.at(0))?.value;

  const onFeatureTypeChange = (featureTypeName: string) => {
    const next = new URLSearchParams(searchParams);
    next.set(URL_PARAMS.FEATURE_TYPE, featureTypeName);
    setSearchParams(next, { replace: true });
    grid.handlePaginationChange({ ...grid.paginationModel, page: 0 });
  };

  return { featureTypes, activeFeatureType, onFeatureTypeChange };
};
