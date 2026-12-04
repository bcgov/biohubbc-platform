import Box from '@mui/material/Box';
import Divider from '@mui/material/Divider';
import { FeatureTypeTabs } from 'components/tabs/FeatureTypeTabs';
import { IFeatureTypeTabsState } from 'hooks/useFeatureTypeTabs';

/**
 * Renders the feature-type tabs that filter a features table, as a row above the table. Renders nothing while there
 * are no feature types.
 *
 * @param {IFeatureTypeTabsState} props The tabs, the selected feature type, and the change handler, as
 * `useFeatureTypeTabs` returns them.
 * @returns {JSX.Element | null} The tab row and the divider beneath it.
 */
export const FeatureTypeFilterTabs = ({
  featureTypes,
  activeFeatureType,
  onFeatureTypeChange
}: IFeatureTypeTabsState) => {
  if (!activeFeatureType) {
    return null;
  }

  return (
    <>
      <Box px={2}>
        <FeatureTypeTabs
          activeFeatureType={activeFeatureType}
          featureTypes={featureTypes}
          onFeatureTypeChange={onFeatureTypeChange}
          ariaLabel="Feature types"
        />
      </Box>
      <Divider />
    </>
  );
};
