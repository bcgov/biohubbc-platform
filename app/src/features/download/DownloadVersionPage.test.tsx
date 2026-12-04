import { DialogContextProvider } from 'contexts/dialogContext';
import { DownloadVersionExportTable } from './components/table/DownloadVersionExportTable';
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import {
  DownloadDetail,
  DownloadVersion,
  DownloadVersionFeatureListResponse
} from 'interfaces/useDownloadApi.interface';
import { DownloadExportDetail, DownloadExportListResponse } from 'interfaces/useDownloadExportApi.interface';
import { DOWNLOAD_BASE_PATH, PORTAL_DOWNLOAD_BASE_PATH } from 'constants/download';
import { MemoryRouter, Route, Routes } from 'react-router';
import { render } from 'test-helpers/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { DownloadVersionPage } from './DownloadVersionPage';

const mockGetDownload = vi.fn();
const mockGetDownloadVersion = vi.fn();
const mockListDownloadVersionFeatures = vi.fn();
const mockGetDownloadVersionFeatureTypes = vi.fn();
const mockCreateExport = vi.fn();
const mockListDownloadVersionExports = vi.fn();
const mockGetExport = vi.fn();
const { mockTriggerIframeDownload } = vi.hoisted(() => ({ mockTriggerIframeDownload: vi.fn() }));

vi.mock('hooks/useApi', () => ({
  useApi: () => ({
    download: {
      getDownload: mockGetDownload,
      getDownloadVersion: mockGetDownloadVersion,
      listDownloadVersionFeatures: mockListDownloadVersionFeatures
    },
    downloadExport: {
      getDownloadVersionFeatureTypes: mockGetDownloadVersionFeatureTypes,
      createExport: mockCreateExport,
      listDownloadVersionExports: mockListDownloadVersionExports,
      getExport: mockGetExport
    }
  })
}));

vi.mock('utils/download', () => ({
  triggerIframeDownload: mockTriggerIframeDownload
}));

const DOWNLOAD_ID = '11111111-2222-3333-4444-555555555555';
const VERSION_ID = '22222222-3333-4444-5555-666666666666';

const download: DownloadDetail = {
  download_id: DOWNLOAD_ID,
  download_version_id: VERSION_ID,
  status: 'ready',
  name: 'Bears in BC',
  description: 'All bear observations within BC',
  started_at: null,
  completed_at: null,
  downloaded_at: null
};

const version: DownloadVersion = {
  download_version_id: VERSION_ID,
  download_id: DOWNLOAD_ID,
  status: 'ready',
  feature_count: 42,
  started_at: null,
  completed_at: null,
  materialized_at: null,
  error_message: null,
  create_date: '2026-03-01T12:00:00Z'
};

const featuresResponse: DownloadVersionFeatureListResponse = {
  features: [
    {
      submission_feature_id: 7,
      uuid: '44444444-5555-6666-7777-888888888888',
      submission_id: 3,
      feature_type_name: 'sample_site'
    }
  ],
  pagination: { total: 1, per_page: 10, current_page: 1, last_page: 1 }
};

/**
 * Render the download-version page at the open route, or at the Portal route when requested.
 *
 * @param {string} [path] - Initial route.
 * @return {ReturnType<typeof render>} Testing Library render utilities for the page.
 */
const renderPage = (path = `/download/${DOWNLOAD_ID}/version/${VERSION_ID}`): ReturnType<typeof render> =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/download/:downloadId/version/:downloadVersionId"
          element={<DownloadVersionPage basePath={DOWNLOAD_BASE_PATH} />}
        />
        <Route
          path="/portal/download/:downloadId/version/:downloadVersionId"
          element={<DownloadVersionPage basePath={PORTAL_DOWNLOAD_BASE_PATH} />}
        />
      </Routes>
    </MemoryRouter>,
    { wrapper: DialogContextProvider }
  );

describe('DownloadVersionPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDownload.mockResolvedValue(download);
    mockGetDownloadVersion.mockResolvedValue(version);
    mockListDownloadVersionFeatures.mockResolvedValue(featuresResponse);
    mockGetDownloadVersionFeatureTypes.mockResolvedValue([{ feature_type: 'observation', columns: ['uuid'] }]);
    mockCreateExport.mockResolvedValue({});
    const exportsResponse: DownloadExportListResponse = {
      exports: [
        {
          download_version_export_id: '33333333-4444-5555-6666-777777777777',
          download_id: DOWNLOAD_ID,
          format: 'csv',
          mode: 'per_feature_type',
          status: 'ready',
          max_part_size_bytes: '524288000',
          part_count: 2,
          started_at: '2026-03-02T00:00:00Z',
          completed_at: '2026-03-02T00:01:00Z',
          error_message: null
        }
      ],
      pagination: { total: 1, current_page: 1, last_page: 1 }
    };
    mockListDownloadVersionExports.mockResolvedValue(exportsResponse);
    const exportDetail: DownloadExportDetail = {
      ...exportsResponse.exports[0],
      parts: [
        { chunk_id: 1, file_size_bytes: '1024', url: 'https://object-store.example/export-part-1' },
        { chunk_id: 2, file_size_bytes: '2048', url: 'https://object-store.example/export-part-2' }
      ]
    };
    mockGetExport.mockResolvedValue(exportDetail);
  });

  afterEach(cleanup);

  it('clears the previous version exports while another version loads', async () => {
    const { findByRole, queryByRole, rerender } = render(
      <DownloadVersionExportTable downloadId={DOWNLOAD_ID} downloadVersionId={VERSION_ID} />
    );
    await findByRole('button', { name: 'Download' });
    mockListDownloadVersionExports.mockReturnValue(new Promise(() => undefined));
    rerender(<DownloadVersionExportTable downloadId={DOWNLOAD_ID} downloadVersionId="other-version" />);
    expect(queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
  });

  it('roots the breadcrumb at the Portal under the Portal route', async () => {
    const { findByRole, getByRole } = renderPage(`/portal/download/${DOWNLOAD_ID}/version/${VERSION_ID}`);

    expect(await findByRole('heading', { name: 'Bears in BC' })).toBeVisible();
    const breadcrumb = getByRole('navigation', { name: 'download version breadcrumb' });
    const links = within(breadcrumb).getAllByRole('link');

    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Portal', '/portal'],
      ['Downloads', '/portal/download'],
      ['Bears in BC', `/portal/download/${DOWNLOAD_ID}`]
    ]);
    expect(breadcrumb).toHaveTextContent('March 1, 2026');
  });

  it('renders the download header with Features and Exports tabs', async () => {
    const { findByRole, getByRole } = renderPage();

    expect(await findByRole('heading', { name: 'Bears in BC' })).toBeVisible();
    expect(getByRole('link', { name: 'Bears in BC' })).toHaveAttribute('href', `/download/${DOWNLOAD_ID}`);
    const breadcrumb = getByRole('navigation', { name: 'download version breadcrumb' });
    // The open route serves anonymous links, so the trail does not lead into the Portal.
    expect(within(breadcrumb).queryByRole('link', { name: 'Portal' })).not.toBeInTheDocument();
    expect(within(breadcrumb).queryByRole('link', { name: 'Downloads' })).not.toBeInTheDocument();
    expect(within(breadcrumb).queryByText('Search')).not.toBeInTheDocument();
    expect(breadcrumb).toHaveTextContent('March 1, 2026');
    expect(within(breadcrumb).queryByRole('link', { name: 'March 1, 2026' })).not.toBeInTheDocument();
    expect(getByRole('button', { name: 'Export' })).toBeVisible();
    expect(getByRole('heading', { name: /^Features/ })).toBeVisible();
    expect(getByRole('tab', { name: 'Features' })).toBeVisible();
    expect(getByRole('tab', { name: 'Exports' })).toBeVisible();
    expect(mockGetDownloadVersion).toHaveBeenCalledWith(DOWNLOAD_ID, VERSION_ID, { signal: expect.any(AbortSignal) });
  });

  it('lists the version features on the Features tab, asking for the first page only', async () => {
    const { findByText, getByRole } = renderPage();

    expect(await findByText('44444444-5555-6666-7777-888888888888')).toBeVisible();
    // The feature type is shown by its display label, not the API's raw name.
    expect(await findByText('Sampling Site')).toBeVisible();
    expect(getByRole('heading', { name: 'Features (1)' })).toBeVisible();
    expect(mockListDownloadVersionFeatures).toHaveBeenCalledWith(
      DOWNLOAD_ID,
      VERSION_ID,
      { page: 1, limit: expect.any(Number) },
      { signal: expect.any(AbortSignal) }
    );
  });

  it('explains, without an error dialog, that a version built before feature lists has none', async () => {
    mockListDownloadVersionFeatures.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409 }));
    const { findByText, queryByRole } = renderPage();

    expect(
      await findByText('This version was built before feature lists were recorded. Its exports are still available.')
    ).toBeVisible();
    expect(queryByRole('dialog')).not.toBeInTheDocument();
    // The header still counts the version's features, from the version record.
    expect(queryByRole('heading', { name: 'Features (42)' })).toBeVisible();
  });

  it('does not ask again for the features of a version that has no feature list when the tab is reopened', async () => {
    mockListDownloadVersionFeatures.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409 }));
    const { findByRole, findByText } = renderPage();
    const message = 'This version was built before feature lists were recorded. Its exports are still available.';

    expect(await findByText(message)).toBeVisible();
    fireEvent.click(await findByRole('tab', { name: 'Exports' }));
    fireEvent.click(await findByRole('tab', { name: 'Features' }));

    expect(await findByText(message)).toBeVisible();
    expect(mockListDownloadVersionFeatures).toHaveBeenCalledTimes(1);
  });

  it('shows a skeleton, not an empty table, while the first page of features loads', async () => {
    mockListDownloadVersionFeatures.mockReturnValue(new Promise(() => undefined));
    const { findByRole, queryByRole, queryByText } = renderPage();

    // The header already counts the version's features, so the table must not say there are none.
    expect(await findByRole('heading', { name: 'Features (42)' })).toBeVisible();
    expect(queryByText('No features')).not.toBeInTheDocument();
    expect(queryByRole('grid')).not.toBeInTheDocument();
  });

  it('keeps the table and says the features could not be loaded, not that there are none, when the request fails', async () => {
    mockListDownloadVersionFeatures.mockRejectedValue(Object.assign(new Error('server error'), { status: 500 }));
    const { findByText, findByRole, getByRole, queryByText } = renderPage();

    expect(await findByText('Unable to load features.')).toBeVisible();
    expect(await findByRole('dialog')).toHaveTextContent('Failed to load features');
    expect(queryByText('No features')).not.toBeInTheDocument();
    // The table stays, with the version's count, so its pager can still ask for another page.
    // The open dialog hides the page behind it from the accessibility tree.
    expect(getByRole('grid', { hidden: true })).toBeVisible();
    expect(await findByRole('heading', { name: 'Features (42)', hidden: true })).toBeVisible();
  });

  it('says a failed version has no features, without asking for them', async () => {
    mockGetDownloadVersion.mockResolvedValue({ ...version, status: 'failed', feature_count: null });
    const { findByText, queryByText } = renderPage();

    expect(await findByText('This version failed to build, so it has no features.')).toBeVisible();
    expect(queryByText('Features are listed when the version has been built.')).not.toBeInTheDocument();
    expect(mockListDownloadVersionFeatures).not.toHaveBeenCalled();
  });

  it('does not request features for a version that is not ready', async () => {
    mockGetDownloadVersion.mockResolvedValue({ ...version, status: 'processing', feature_count: null });
    const { findByText, getByRole } = renderPage();

    expect(await findByText('Features are listed when the version has been built.')).toBeVisible();
    // No count yet, rather than a false "(0)".
    expect(getByRole('heading', { name: 'Features' })).toBeVisible();
    expect(mockListDownloadVersionFeatures).not.toHaveBeenCalled();
  });

  it('lists only this version exports on the Exports tab', async () => {
    const { findByRole, findByText, queryByText } = renderPage();

    fireEvent.click(await findByRole('tab', { name: 'Exports' }));

    expect(await findByText('33333333-4444-5555-6666-777777777777')).toBeVisible();
    expect(await findByRole('button', { name: 'Download' })).toBeVisible();
    expect(queryByText('Actions')).not.toBeInTheDocument();
    expect(mockListDownloadVersionExports).toHaveBeenCalledWith(
      DOWNLOAD_ID,
      VERSION_ID,
      expect.objectContaining({ page: 1, limit: 10, sort: 'started_at', order: 'desc' }),
      { signal: expect.any(AbortSignal) }
    );
  });

  it('downloads every part of a ready export to the client', async () => {
    const { findByRole } = renderPage();

    fireEvent.click(await findByRole('tab', { name: 'Exports' }));
    fireEvent.click(await findByRole('button', { name: 'Download' }));

    await waitFor(() => {
      expect(mockGetExport).toHaveBeenCalledWith(DOWNLOAD_ID, '33333333-4444-5555-6666-777777777777');
      expect(mockTriggerIframeDownload).toHaveBeenCalledTimes(2);
    });
    expect(mockTriggerIframeDownload).toHaveBeenNthCalledWith(1, 'https://object-store.example/export-part-1');
    expect(mockTriggerIframeDownload).toHaveBeenNthCalledWith(2, 'https://object-store.example/export-part-2');
  });

  it('starts an export for this version from the header CTA', async () => {
    const { findByRole } = renderPage();

    fireEvent.click(await findByRole('button', { name: 'Export' }));

    await waitFor(() => {
      expect(mockGetDownloadVersionFeatureTypes).toHaveBeenCalledWith(DOWNLOAD_ID, VERSION_ID);
      expect(mockCreateExport).toHaveBeenCalledWith(
        DOWNLOAD_ID,
        VERSION_ID,
        expect.objectContaining({ feature_types: ['observation'] })
      );
    });
  });

  it("reloads this version's exports after an export starts, leaving the download and version records alone", async () => {
    const { findByRole, findByText } = renderPage();
    fireEvent.click(await findByRole('tab', { name: 'Exports' }));
    await findByText('33333333-4444-5555-6666-777777777777');

    fireEvent.click(await findByRole('button', { name: 'Export' }));

    await waitFor(() => expect(mockListDownloadVersionExports).toHaveBeenCalledTimes(2));
    expect([mockGetDownload, mockGetDownloadVersion].map((load) => load.mock.calls.length)).toEqual([1, 1]);
  });
});
