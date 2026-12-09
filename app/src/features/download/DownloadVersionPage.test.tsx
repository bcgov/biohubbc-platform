import { DialogContextProvider } from 'contexts/dialogContext';
import { DownloadVersionExportTable } from './components/table/DownloadVersionExportTable';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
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
      listDownloadVersionExports: mockListDownloadVersionExports,
      getExport: mockGetExport
    }
  })
}));

vi.mock('utils/download', () => ({
  triggerIframeDownload: mockTriggerIframeDownload
}));

const DOWNLOAD_ID = '11111111-2222-3333-4444-555555555555';
const EXPORT_ID = '33333333-4444-5555-6666-777777777777';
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
  decision: 'approved',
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
    const exportsResponse: DownloadExportListResponse = {
      exports: [
        {
          download_version_export_id: EXPORT_ID,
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

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('clears the previous version exports while another version loads', async () => {
    const { findByRole, queryByRole, rerender } = render(
      <DownloadVersionExportTable
        downloadId={DOWNLOAD_ID}
        downloadVersionId={VERSION_ID}
        versionStatus="ready"
        pollUntil={Date.now() + 30000}
      />
    );
    await findByRole('button', { name: 'Download' });
    mockListDownloadVersionExports.mockReturnValue(new Promise(() => undefined));
    rerender(
      <DownloadVersionExportTable
        downloadId={DOWNLOAD_ID}
        downloadVersionId="other-version"
        versionStatus="ready"
        pollUntil={Date.now() + 30000}
      />
    );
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

  it('renders the download header with Exports and Features tabs, opening on Exports, and no Export action', async () => {
    const { findByRole, getAllByRole, getByRole, queryByRole } = renderPage();

    expect(await findByRole('heading', { name: 'Bears in BC' })).toBeVisible();
    expect(getByRole('link', { name: 'Bears in BC' })).toHaveAttribute('href', `/download/${DOWNLOAD_ID}`);
    const breadcrumb = getByRole('navigation', { name: 'download version breadcrumb' });
    // The open route serves anonymous links, so the trail does not lead into the Portal.
    expect(within(breadcrumb).queryByRole('link', { name: 'Portal' })).not.toBeInTheDocument();
    expect(within(breadcrumb).queryByRole('link', { name: 'Downloads' })).not.toBeInTheDocument();
    expect(within(breadcrumb).queryByText('Search')).not.toBeInTheDocument();
    expect(breadcrumb).toHaveTextContent('March 1, 2026');
    expect(within(breadcrumb).queryByRole('link', { name: 'March 1, 2026' })).not.toBeInTheDocument();
    expect(queryByRole('button', { name: 'Export' })).not.toBeInTheDocument();
    expect(await findByRole('heading', { name: 'Exports (1)' })).toBeVisible();
    expect(getAllByRole('tab').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
      ['Exports', 'true'],
      ['Features', 'false']
    ]);
    expect(mockGetDownloadVersion).toHaveBeenCalledWith(DOWNLOAD_ID, VERSION_ID, { signal: expect.any(AbortSignal) });
  });

  /** Renders the page and opens its Features tab; the page opens on Exports. */
  const renderFeaturesTab = async () => {
    const page = renderPage();
    fireEvent.click(await page.findByRole('tab', { name: 'Features' }));

    return page;
  };

  it('lists the version features on the Features tab, asking for the first page only', async () => {
    const { findByText, getByRole } = await renderFeaturesTab();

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
    const { findByText, queryByRole } = await renderFeaturesTab();

    expect(
      await findByText('This version was built before feature lists were recorded. Its exports are still available.')
    ).toBeVisible();
    expect(queryByRole('dialog')).not.toBeInTheDocument();
    // The header still counts the version's features, from the version record.
    expect(queryByRole('heading', { name: 'Features (42)' })).toBeVisible();
  });

  it('does not ask again for the features of a version that has no feature list when the tab is reopened', async () => {
    mockListDownloadVersionFeatures.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409 }));
    const { findByRole, findByText } = await renderFeaturesTab();
    const message = 'This version was built before feature lists were recorded. Its exports are still available.';

    expect(await findByText(message)).toBeVisible();
    fireEvent.click(await findByRole('tab', { name: 'Exports' }));
    fireEvent.click(await findByRole('tab', { name: 'Features' }));

    expect(await findByText(message)).toBeVisible();
    expect(mockListDownloadVersionFeatures).toHaveBeenCalledTimes(1);
  });

  it('shows a skeleton, not an empty table, while the first page of features loads', async () => {
    mockListDownloadVersionFeatures.mockReturnValue(new Promise(() => undefined));
    const { findByRole, queryByRole, queryByText } = await renderFeaturesTab();

    // The header already counts the version's features, so the table must not say there are none.
    expect(await findByRole('heading', { name: 'Features (42)' })).toBeVisible();
    expect(queryByText('No features')).not.toBeInTheDocument();
    expect(queryByRole('grid')).not.toBeInTheDocument();
  });

  it('keeps the table and says the features could not be loaded, not that there are none, when the request fails', async () => {
    mockListDownloadVersionFeatures.mockRejectedValue(Object.assign(new Error('server error'), { status: 500 }));
    const { findByText, findByRole, getByRole, queryByText } = await renderFeaturesTab();

    expect(await findByText('Unable to load features.')).toBeVisible();
    expect(await findByRole('dialog')).toHaveTextContent('Failed to load features');
    expect(queryByText('No features')).not.toBeInTheDocument();
    expect(queryByText('No results found.')).not.toBeInTheDocument();
    // The table stays and the header keeps the version's count.
    // The open dialog hides the page behind it from the accessibility tree.
    expect(getByRole('grid', { hidden: true })).toBeVisible();
    expect(await findByRole('heading', { name: 'Features (42)', hidden: true })).toBeVisible();
  });

  it('says a failed version has no features, without asking for them', async () => {
    mockGetDownloadVersion.mockResolvedValue({ ...version, status: 'failed', feature_count: null });
    const { findByText, queryByText } = await renderFeaturesTab();

    expect(await findByText('This version failed to build, so it has no features.')).toBeVisible();
    expect(queryByText('Features are listed when the version has been built.')).not.toBeInTheDocument();
    expect(mockListDownloadVersionFeatures).not.toHaveBeenCalled();
  });

  it('does not request features for a version that is not ready', async () => {
    mockGetDownloadVersion.mockResolvedValue({ ...version, status: 'processing', feature_count: null });
    const { findByText, getByRole } = await renderFeaturesTab();

    expect(await findByText('Features are listed when the version has been built.')).toBeVisible();
    // No count yet, rather than a false "(0)".
    expect(getByRole('heading', { name: 'Features' })).toBeVisible();
    expect(mockListDownloadVersionFeatures).not.toHaveBeenCalled();
  });

  it('lists the exports of this version by format, time and status, each with its Download action', async () => {
    const { findByRole, getAllByRole } = renderPage();

    expect(await findByRole('button', { name: 'Download' })).toBeEnabled();
    expect(getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Format', 'Time', 'Status', '']);
    expect(mockListDownloadVersionExports).toHaveBeenCalledWith(
      DOWNLOAD_ID,
      VERSION_ID,
      expect.objectContaining({ page: 1, limit: 10, sort: 'started_at', order: 'desc' }),
      { signal: expect.any(AbortSignal) }
    );
  });

  it('downloads every part of a ready export to the client', async () => {
    const { findByRole } = renderPage();

    fireEvent.click(await findByRole('button', { name: 'Download' }));

    await waitFor(() => {
      expect(mockGetExport).toHaveBeenCalledWith(DOWNLOAD_ID, EXPORT_ID);
      expect(mockTriggerIframeDownload).toHaveBeenCalledTimes(2);
    });
    expect(mockTriggerIframeDownload).toHaveBeenNthCalledWith(1, 'https://object-store.example/export-part-1');
    expect(mockTriggerIframeDownload).toHaveBeenNthCalledWith(2, 'https://object-store.example/export-part-2');
  });

  it('shows the export of a version that is still being built once it is ready, without a reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockGetDownloadVersion.mockResolvedValueOnce({ ...version, status: 'processing' });
    const { findByRole, queryByRole } = renderPage();

    expect(await findByRole('heading', { name: 'Exports (0)' })).toBeVisible();
    expect(mockListDownloadVersionExports).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(5000));

    expect(await findByRole('button', { name: 'Download' })).toBeEnabled();
    expect(mockGetDownloadVersion).toHaveBeenCalledTimes(2);

    // A built version with a built export is not checked again.
    await act(() => vi.advanceTimersByTimeAsync(15000));
    expect(mockGetDownloadVersion).toHaveBeenCalledTimes(2);
    expect(mockListDownloadVersionExports).toHaveBeenCalledTimes(1);
    expect(queryByRole('button', { name: 'Export' })).not.toBeInTheDocument();
  });

  it('enables Download for an export that is still being built once it is ready, without a reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const readyResponse: DownloadExportListResponse = await mockListDownloadVersionExports();
    mockListDownloadVersionExports.mockClear();
    mockListDownloadVersionExports.mockResolvedValueOnce({
      ...readyResponse,
      exports: [{ ...readyResponse.exports[0], status: 'processing', part_count: 0, completed_at: null }]
    });
    const { findByRole } = renderPage();

    expect(await findByRole('button', { name: 'Download' })).toBeDisabled();

    await act(() => vi.advanceTimersByTimeAsync(5000));

    await waitFor(async () => expect(await findByRole('button', { name: 'Download' })).toBeEnabled());
    expect(mockListDownloadVersionExports).toHaveBeenCalledTimes(2);
  });
});

describe('DownloadVersionPage — approved versions only', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDownload.mockResolvedValue(download);
    mockListDownloadVersionFeatures.mockResolvedValue(featuresResponse);
  });

  afterEach(cleanup);

  it('AC4 — shows the "not available" card when the version answers 404, though the download itself loads', async () => {
    // Verifies: a version the server withholds (pending or denied, for a non-admin) is not reachable by
    // its URL. The download request succeeds, so the page must act on the version request's 404 alone.

    // Step 1: The download loads, and the version request is refused as not found
    mockGetDownloadVersion.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));

    // Step 2: Open the withheld version's URL
    const { findByRole, getByText, queryByRole } = renderPage();

    // Step 3: The page is the shared "not available" card
    expect(await findByRole('heading', { name: 'Download not available' })).toBeVisible();
    expect(getByText('This download link is invalid or no longer accessible.')).toBeVisible();

    // Step 4: Nothing of the version is shown: no header, tabs, export action, features or error dialog
    expect(queryByRole('heading', { name: 'Bears in BC' })).not.toBeInTheDocument();
    expect(queryByRole('tab', { name: 'Features' })).not.toBeInTheDocument();
    expect(queryByRole('tab', { name: 'Exports' })).not.toBeInTheDocument();
    expect(queryByRole('button', { name: 'Export' })).not.toBeInTheDocument();
    expect(queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockListDownloadVersionFeatures).not.toHaveBeenCalled();
  });
});
