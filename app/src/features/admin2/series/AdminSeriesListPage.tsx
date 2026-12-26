import Box from '@mui/material/Box';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { AdminPageLayout } from 'layouts/AdminPageLayout';
import { Link as RouterLink } from 'react-router-dom';
import { AdminSeriesContent } from './content/AdminSeriesContent';

/**
 * Administrative series page: the root series of every contributor on its only tab, where a series can be opened or
 * created.
 *
 * @returns {JSX.Element} The series page.
 */
export const AdminSeriesListPage = () => {
  return (
    <AdminPageLayout
      title="Series"
      breadcrumbs={
        <Breadcrumbs aria-label="breadcrumb">
          <Link component={RouterLink} to="/admin" underline="hover" color="inherit">
            Administration
          </Link>
          <Typography variant="inherit" color="text.primary" aria-current="page">
            Series
          </Typography>
        </Breadcrumbs>
      }
      tabs={[{ value: 'series', label: 'Series', id: 'series-tab-series', ariaControls: 'series-panel' }]}
      activeTab="series"
      onTabChange={() => {}}>
      <Box id="series-panel" role="tabpanel" aria-labelledby="series-tab-series">
        <AdminSeriesContent />
      </Box>
    </AdminPageLayout>
  );
};
