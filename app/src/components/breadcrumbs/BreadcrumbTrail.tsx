import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { IBreadcrumbItem } from 'interfaces/breadcrumb.interface';
import { Link as RouterLink } from 'react-router-dom';

interface IBreadcrumbTrailProps {
  /** Accessible name of the breadcrumb navigation. */
  ariaLabel: string;
  /** The crumbs, from the outermost page to the current one. */
  items: IBreadcrumbItem[];
}

/**
 * Breadcrumb trail built from a list of crumbs: a crumb with a destination is a link, one without is plain text, and
 * the last crumb is marked as the current page.
 *
 * @param {IBreadcrumbTrailProps} props The accessible name and the crumbs.
 * @returns {JSX.Element} The breadcrumb navigation.
 */
export const BreadcrumbTrail = (props: IBreadcrumbTrailProps) => {
  const { ariaLabel, items } = props;
  const currentKey = items.at(-1)?.key;

  return (
    <Breadcrumbs aria-label={ariaLabel}>
      {items.map((item) => {
        const ariaCurrent = item.key === currentKey ? 'page' : undefined;

        return item.to ? (
          <Link
            key={item.key}
            component={RouterLink}
            to={item.to}
            underline="hover"
            color="inherit"
            aria-current={ariaCurrent}>
            {item.label}
          </Link>
        ) : (
          <Typography key={item.key} variant="inherit" color="text.primary" aria-current={ariaCurrent}>
            {item.label}
          </Typography>
        );
      })}
    </Breadcrumbs>
  );
};
