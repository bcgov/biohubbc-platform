import { act, fireEvent, screen } from '@testing-library/react';
import { DownloadStatus } from 'interfaces/useDownloadApi.interface';
import { render } from 'test-helpers/test-utils';
import { DownloadVersionExportButton } from './DownloadVersionExportButton';

const mocks = vi.hoisted(() => ({
  listExports: vi.fn(),
  getFeatureTypes: vi.fn(),
  createExport: vi.fn(),
  getExport: vi.fn(),
  triggerIframeDownload: vi.fn(),
  setSnackbar: vi.fn(),
  setErrorDialog: vi.fn()
}));

vi.mock('hooks/useApi', () => ({
  useApi: () => ({
    downloadExport: {
      listDownloadVersionExports: mocks.listExports,
      getDownloadVersionFeatureTypes: mocks.getFeatureTypes,
      createExport: mocks.createExport,
      getExport: mocks.getExport
    }
  })
}));
vi.mock('hooks/useContext', () => ({
  useDialogContext: () => ({ setSnackbar: mocks.setSnackbar, setErrorDialog: mocks.setErrorDialog })
}));
vi.mock('utils/download', () => ({ triggerIframeDownload: mocks.triggerIframeDownload }));

const ready = { status: 'ready', parts: [{ url: 'https://store.example/1' }, { url: 'https://store.example/2' }] };
const building = { status: 'processing', parts: [] };

/**
 * The page of exports the button loads to find the version's latest export.
 *
 * @param {object} [latestExport] The latest export, or none when the version has no exports.
 * @return {object} The exports response.
 */
const exportsPage = (latestExport?: { status: string; part_count: number }) => ({
  exports: latestExport ? [{ download_version_export_id: 'export-0', ...latestExport }] : [],
  pagination: { total: latestExport ? 1 : 0, current_page: 1, last_page: 1 }
});

const renderButton = async (status: DownloadStatus = 'ready', featureCount: number | null = 3) => {
  const view = render(
    <DownloadVersionExportButton
      downloadId="download-1"
      downloadVersionId="version-1"
      status={status}
      featureCount={featureCount}
    />
  );
  // Let the latest export load.
  await advance(0);

  return view;
};

const clickExport = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
  });
};

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe('DownloadVersionExportButton', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    mocks.listExports.mockResolvedValue(exportsPage());
    mocks.getFeatureTypes.mockResolvedValue([{ feature_type: 'survey', columns: [] }]);
    mocks.createExport.mockResolvedValue({ download_version_export_id: 'export-1', status: 'pending' });
    mocks.getExport.mockResolvedValue(ready);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('downloads the latest export at once, without building another, when it is already built', async () => {
    mocks.listExports.mockResolvedValue(exportsPage({ status: 'ready', part_count: 2 }));
    await renderButton();
    await clickExport();

    expect(mocks.listExports).toHaveBeenCalledWith(
      'download-1',
      'version-1',
      { page: 1, limit: 1 },
      { signal: expect.any(AbortSignal) }
    );
    expect(mocks.createExport).not.toHaveBeenCalled();
    expect(mocks.getExport).toHaveBeenCalledWith('download-1', 'export-0');
    expect(mocks.triggerIframeDownload.mock.calls).toEqual([['https://store.example/1'], ['https://store.example/2']]);
    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled();
  });

  it('shows progress and cannot be clicked while the latest export is being built, until it is ready', async () => {
    mocks.listExports
      .mockResolvedValueOnce(exportsPage({ status: 'processing', part_count: 0 }))
      .mockResolvedValue(exportsPage({ status: 'ready', part_count: 2 }));
    await renderButton();

    expect(screen.getByRole('button')).toBeDisabled();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();

    await advance(5000);

    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled();
    expect(mocks.createExport).not.toHaveBeenCalled();
    expect(mocks.triggerIframeDownload).not.toHaveBeenCalled();

    // A built export is not checked again.
    await advance(6000);
    expect(mocks.listExports).toHaveBeenCalledTimes(2);
  });

  it('shows progress while the version is being built, without loading its exports', async () => {
    await renderButton('processing');

    expect(screen.getByRole('button')).toBeDisabled();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    expect(mocks.listExports).not.toHaveBeenCalled();
  });

  it('cannot be clicked, and loads no exports, for a ready version that holds no features', async () => {
    await renderButton('ready', 0);

    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(mocks.listExports).not.toHaveBeenCalled();
    expect(mocks.getFeatureTypes).not.toHaveBeenCalled();
    expect(mocks.createExport).not.toHaveBeenCalled();
  });

  it('can be clicked for a ready version built before features were counted', async () => {
    await renderButton('ready', null);
    await clickExport();

    expect(mocks.createExport).toHaveBeenCalled();
    expect(mocks.triggerIframeDownload.mock.calls).toEqual([['https://store.example/1'], ['https://store.example/2']]);
  });

  it('builds a new export when the last one failed, then downloads it', async () => {
    mocks.listExports.mockResolvedValue(exportsPage({ status: 'failed', part_count: 0 }));
    await renderButton();
    await clickExport();

    expect(mocks.createExport).toHaveBeenCalledTimes(1);
    expect(mocks.getExport).toHaveBeenCalledWith('download-1', 'export-1');
    expect(mocks.triggerIframeDownload).toHaveBeenCalledTimes(2);
  });

  it('stops checking an export that is still being built after 30 seconds, and keeps showing progress', async () => {
    mocks.listExports.mockResolvedValue(exportsPage({ status: 'processing', part_count: 0 }));
    await renderButton();

    await advance(30000);
    const checks = mocks.listExports.mock.calls.length;
    await advance(30000);

    expect(checks).toBeGreaterThan(1);
    expect(checks).toBeLessThanOrEqual(7);
    expect(mocks.listExports).toHaveBeenCalledTimes(checks);
    expect(screen.getByRole('button')).toBeDisabled();
  });

  it('stops waiting for a build it started after 30 seconds, without reporting an error', async () => {
    mocks.getExport.mockResolvedValue(building);
    await renderButton();
    await clickExport();

    await advance(30000);
    const checks = mocks.getExport.mock.calls.length;
    await advance(30000);

    expect(checks).toBeLessThanOrEqual(7);
    expect(mocks.getExport).toHaveBeenCalledTimes(checks);
    expect(mocks.triggerIframeDownload).not.toHaveBeenCalled();
    expect(mocks.setErrorDialog).not.toHaveBeenCalled();
  });

  it('has no start icon', async () => {
    await renderButton();

    expect(screen.getByRole('button', { name: 'Export' }).querySelector('svg')).toBeNull();
  });

  it('builds and downloads an export at once when the version has none', async () => {
    await renderButton();
    await clickExport();

    expect(mocks.getExport).toHaveBeenCalledTimes(1);
    expect(mocks.getExport).toHaveBeenCalledWith('download-1', 'export-1');
    expect(mocks.triggerIframeDownload.mock.calls).toEqual([['https://store.example/1'], ['https://store.example/2']]);
    expect(mocks.setSnackbar).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled();
  });

  it('waits for an export that is still being built, then downloads it', async () => {
    mocks.getExport.mockResolvedValueOnce(building).mockResolvedValueOnce(building);
    await renderButton();
    await clickExport();

    expect(mocks.setSnackbar).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button')).toBeDisabled();
    await advance(5000);
    expect(mocks.triggerIframeDownload).not.toHaveBeenCalled();
    await advance(5000);

    expect(mocks.triggerIframeDownload).toHaveBeenCalledTimes(2);
    expect(mocks.createExport).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled();
  });

  it('stops waiting, and downloads nothing, once it leaves the screen', async () => {
    mocks.getExport.mockResolvedValueOnce(building);
    const { unmount } = await renderButton();
    await clickExport();

    unmount();
    await advance(10000);

    expect(mocks.getExport).toHaveBeenCalledTimes(1);
    expect(mocks.triggerIframeDownload).not.toHaveBeenCalled();
    expect(mocks.setErrorDialog).not.toHaveBeenCalled();
  });

  it.each([
    ['the build failed', { status: 'failed', parts: [] }],
    ['the export has no parts', { status: 'ready', parts: [] }]
  ])('reports an error when %s', async (_reason, exportDetail) => {
    mocks.getExport.mockResolvedValue(exportDetail);
    await renderButton();
    await clickExport();

    expect(mocks.triggerIframeDownload).not.toHaveBeenCalled();
    expect(mocks.setErrorDialog).toHaveBeenCalledWith(expect.objectContaining({ open: true }));
    expect(screen.getByRole('button', { name: 'Export' })).toBeEnabled();
  });
});
