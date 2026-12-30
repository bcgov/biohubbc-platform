import Link from '@mui/material/Link';
import { SERIES_PATH_SEPARATOR } from 'constants/series';
import { ISeriesPathItem } from 'interfaces/useSeriesApi.interface';
import { Fragment } from 'react';
import { Link as RouterLink } from 'react-router-dom';

interface ISeriesPathLinksProps {
  /** The path to show, root series first. */
  path: ISeriesPathItem[];
  /** Builds the path of one series' page. */
  buildPath: (seriesId: number) => string;
}

/**
 * Series path written inline, with each series linked to its page.
 *
 * @param {ISeriesPathLinksProps} props The path and the builder of each series' page path.
 * @returns {JSX.Element} The linked path.
 */
export const SeriesPathLinks = (props: ISeriesPathLinksProps) => {
  const { path, buildPath } = props;

  return (
    <>
      {path.map((item, index) => (
        <Fragment key={item.series_id}>
          {index > 0 && SERIES_PATH_SEPARATOR}
          <Link component={RouterLink} to={buildPath(item.series_id)} underline="hover">
            {item.name}
          </Link>
        </Fragment>
      ))}
    </>
  );
};
