import Link from '@mui/material/Link';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemText from '@mui/material/ListItemText';
import { PageSection } from 'components/section/PageSection';
import { ISubseries } from 'interfaces/useSeriesApi.interface';
import { Link as RouterLink } from 'react-router-dom';
import { buildSeriesPath } from 'utils/routes';

interface ISeriesSubseriesSectionProps {
  /** The public direct subseries of the series on the page, in the order they are listed. */
  subseries: ISubseries[];
}

/**
 * Subseries section of a public series page: each subseries' name, linking to its own page, over its description.
 * Renders nothing for a series with no public subseries.
 *
 * @param {ISeriesSubseriesSectionProps} props The subseries to list.
 * @returns {JSX.Element | null} The section, or null when there are no subseries.
 */
export const SeriesSubseriesSection = (props: ISeriesSubseriesSectionProps) => {
  const { subseries } = props;

  if (subseries.length === 0) {
    return null;
  }

  return (
    <PageSection id="series-subseries" label="Subseries">
      <List disablePadding>
        {subseries.map((item, index) => (
          <ListItem key={item.series_id} divider={index < subseries.length - 1}>
            <ListItemText
              primary={
                <Link component={RouterLink} to={buildSeriesPath(item.series_id)} underline="hover">
                  {item.name}
                </Link>
              }
              secondary={item.description}
              sx={{ overflowWrap: 'anywhere' }}
            />
          </ListItem>
        ))}
      </List>
    </PageSection>
  );
};
