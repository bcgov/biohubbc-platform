import { getOptionalEnv } from './env-utils';

/**
 * Read the frontend's base URL from `APP_HOST`.
 *
 * Locally `APP_HOST` is a full origin (`http://localhost:7200`); in OpenShift it is a bare host name
 * (`dev-biohub-platform.apps.silver.devops.gov.bc.ca`), which is served over https. A value without a
 * scheme is therefore read as https.
 *
 * @throws {Error} If `APP_HOST` is not set, or is not a host or origin without a path, query or fragment.
 * @return {*}  {string} The origin, with no trailing slash.
 */
export const getAppBaseUrl = (): string => {
  const raw = getOptionalEnv('APP_HOST');

  if (!raw) {
    throw new Error('APP_HOST must be set to build links to the BioHub frontend');
  }

  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = URL.canParse(candidate) ? new URL(candidate) : null;

  if (!url || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username) {
    throw new Error(`APP_HOST must be a host name or an origin without a path, received: ${raw}`);
  }

  return url.origin;
};
