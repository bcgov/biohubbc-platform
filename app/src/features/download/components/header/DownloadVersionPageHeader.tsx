import Breadcrumbs from '@mui/material/Breadcrumbs';
import Link from '@mui/material/Link';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import { PageHeader } from 'components/header/PageHeader';
import { DATE_FORMAT } from 'constants/dateTimeFormats';
import { PORTAL_DOWNLOAD_BASE_PATH } from 'constants/download';
import { DownloadDetail, DownloadVersion } from 'interfaces/useDownloadApi.interface';
import { Link as RouterLink } from 'react-router';
import { getFormattedDate } from 'utils/Utils';

interface DownloadVersionPageHeaderProps {
  download: DownloadDetail;
  version: DownloadVersion;
  /** Base route the page is served under, either the open or the Portal download route. */
  basePath: string;
}

/**
 * Renders the selected version breadcrumb, title, description, and Exports tab.
 *
 * The Portal trail is shown only under the Portal route: the open route also serves anonymous
 * download links, whose users cannot open the Portal.
 *
 * @param {DownloadVersionPageHeaderProps} props - Download, version, and base route.
 * @return {JSX.Element} The download version page header.
 */
export const DownloadVersionPageHeader = ({ download, version, basePath }: DownloadVersionPageHeaderProps) => (
  <PageHeader
    maxWidth="lg"
    breadcrumbs={
      <Breadcrumbs aria-label="download version breadcrumb">
        {basePath === PORTAL_DOWNLOAD_BASE_PATH && (
          <Link component={RouterLink} to="/portal" underline="hover" color="inherit">
            Portal
          </Link>
        )}
        {basePath === PORTAL_DOWNLOAD_BASE_PATH && (
          <Link component={RouterLink} to={PORTAL_DOWNLOAD_BASE_PATH} underline="hover" color="inherit">
            Downloads
          </Link>
        )}
        <Link component={RouterLink} to={`${basePath}/${download.download_id}`} underline="hover" color="inherit">
          {download.name}
        </Link>
        <Link component="span" underline="hover" color="inherit" aria-current="page">
          {getFormattedDate(DATE_FORMAT.MediumDateFormat, version.create_date)}
        </Link>
      </Breadcrumbs>
    }
    label={download.name}
    subheader={download.description}
    tabs={
      <Tabs value="exports" aria-label="download version tabs">
        <Tab
          value="exports"
          label="Exports"
          id="download-version-exports-tab"
          aria-controls="download-version-exports"
        />
      </Tabs>
    }
  />
);
