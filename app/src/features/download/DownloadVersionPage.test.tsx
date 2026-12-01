import { DownloadVersionExportTable } from './components/table/DownloadVersionExportTable';
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { DownloadDetail, DownloadVersion } from 'interfaces/useDownloadApi.interface';
import { DownloadExportDetail, DownloadExportListResponse } from 'interfaces/useDownloadExportApi.interface';
import { DOWNLOAD_BASE_PATH, PORTAL_DOWNLOAD_BASE_PATH } from 'constants/download';
import { MemoryRouter, Route, Routes } from 'react-router';
import { render } from 'test-helpers/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { DownloadVersionPage } from './DownloadVersionPage';

const mockGetDownload = vi.fn();
const mockGetDownloadVersion = vi.fn();
const mockListDownloadVersionExports = vi.fn();
const mockGetExport = vi.fn();
const { mockTriggerIframeDownload } = vi.hoisted(() => ({ mockTriggerIframeDownload: vi.fn() }));

vi.mock('hooks/useApi', () => ({
  useApi: () => ({
    download: {
      getDownload: mockGetDownload,
      getDownloadVersion: mockGetDownloadVersion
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
  feature_count: 42,
  started_at: null,
  completed_at: null,
  materialized_at: null,
  error_message: null,
  create_date: '2026-03-01T12:00:00Z'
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
    </MemoryRouter>
  );

describe('DownloadVersionPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDownload.mockResolvedValue(download);
    mockGetDownloadVersion.mockResolvedValue(version);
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

  it('renders the download header with only an Exports tab and no Export action', async () => {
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
      ['Exports', 'true']
    ]);
    expect(mockGetDownloadVersion).toHaveBeenCalledWith(DOWNLOAD_ID, VERSION_ID, { signal: expect.any(AbortSignal) });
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
