import { QueryClient } from '@tanstack/react-query';
import { ISeriesOption } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { createTestQueryClient, spyOnInvalidatedQueryKeys } from 'test-helpers/query-client';
import { fireEvent, render, screen, waitFor } from 'test-helpers/test-utils';
import { describe, expect, it } from 'vitest';
import { CreateSubmissionPage } from './CreateSubmissionPage';
import { SubmissionYupSchema } from './form/CreateSubmissionYupSchema';

// Each page test chains form and autocomplete interactions, which can exceed the default 5s ceiling when the whole app
// suite is running.
vi.setConfig({ testTimeout: 20000 });

const mocks = vi.hoisted(() => ({
  searchSeries: vi.fn(),
  getSubmissionUploadUrls: vi.fn(),
  completeSubmissionUpload: vi.fn(),
  uploadMultipartTar: vi.fn(),
  setSnackbar: vi.fn()
}));
vi.mock('hooks/useApi', () => ({
  useApi: () => ({
    series: { searchSeries: mocks.searchSeries },
    submissions: {
      getSubmissionUploadUrls: mocks.getSubmissionUploadUrls,
      completeSubmissionUpload: mocks.completeSubmissionUpload
    }
  })
}));
vi.mock('hooks/useContext', () => ({
  useDialogContext: () => ({ setSnackbar: mocks.setSnackbar, setOkDialog: vi.fn() }),
  useConfigContext: () => ({ MAX_UPLOAD_TARBALL_SIZE: 1024 })
}));
vi.mock('utils/submission-upload-utils', () => ({ uploadMultipartTar: mocks.uploadMultipartTar }));
// The drop zone is replaced by one button that hands the form a seven-byte .tar.gz archive.
vi.mock('components/attachments/FileUpload', () => ({
  default: ({ uploadHandler }: { uploadHandler: (file: File) => Promise<void> }) => (
    <button type="button" onClick={() => void uploadHandler(new File(['archive'], 'moose.tar.gz'))}>
      Attach archive
    </button>
  )
}));

const series: ISeriesOption[] = [
  { series_id: 1, name: 'Moose Monitoring', path: [{ series_id: 1, name: 'Moose Monitoring' }] },
  {
    series_id: 2,
    name: '2025',
    path: [
      { series_id: 1, name: 'Moose Monitoring' },
      { series_id: 2, name: '2025' }
    ]
  },
  {
    series_id: 4,
    name: '2025',
    path: [
      { series_id: 3, name: 'Wolf Survey' },
      { series_id: 4, name: '2025' }
    ]
  }
];

/**
 * Renders the Create Submission page.
 *
 * @param {QueryClient} [queryClient] The query client, for a test that inspects the cache.
 * @returns The RTL render result.
 */
const renderPage = (queryClient?: QueryClient) =>
  render(
    <MemoryRouter initialEntries={['/admin/submissions/create']}>
      <CreateSubmissionPage />
    </MemoryRouter>,
    { queryClient }
  );

/**
 * Finds the series field.
 *
 * @returns {HTMLElement} The field's text input.
 */
const getSeriesField = () => screen.getByRole('combobox', { name: 'Series' });

/**
 * Types a contributor client ID.
 *
 * @param {string} clientId The client ID to type.
 */
const enterClientId = (clientId: string) => {
  fireEvent.change(screen.getByLabelText('Contributor client ID'), { target: { value: clientId } });
};

/**
 * Opens the series field and chooses a series.
 *
 * @param {string} path The path the series is listed by.
 */
const chooseSeries = async (path: string) => {
  fireEvent.mouseDown(getSeriesField());
  fireEvent.click(await screen.findByRole('option', { name: path }));
};

/** Fills in the name, description and comment, and attaches the archive. */
const fillRequiredFields = () => {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Moose 2025' } });
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Spring survey' } });
  fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'First upload' } });
  fireEvent.click(screen.getByRole('button', { name: 'Attach archive' }));
};

/** Submits the form from the button in the page header. */
const submit = () => {
  fireEvent.click(screen.getAllByRole('button', { name: 'Submit' })[0]);
};

describe('submission archive validation', () => {
  it.each(['submission.tar', 'submission.tar.gz', 'SUBMISSION.TAR.GZ'])(
    'accepts %s without relying on browser MIME types',
    async (name) => {
      await expect(
        SubmissionYupSchema.validateAt('file', { file: new File(['archive'], name) })
      ).resolves.toBeInstanceOf(File);
    }
  );

  it.each(['submission.gz', 'submission.zip', 'submission.tar.gz.exe'])(
    'rejects unsupported archive %s',
    async (name) => {
      await expect(SubmissionYupSchema.validateAt('file', { file: new File(['archive'], name) })).rejects.toThrow(
        'Only .tar and .tar.gz files are supported'
      );
    }
  );
});

describe('CreateSubmissionPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.searchSeries.mockResolvedValue({ series });
    mocks.getSubmissionUploadUrls.mockResolvedValue({
      uploadId: 'upload-1',
      s3UploadId: 's3-1',
      key: 'key-1',
      presignedUrls: []
    });
    mocks.uploadMultipartTar.mockResolvedValue([]);
    mocks.completeSubmissionUpload.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("searches the signed-in client's series when no contributor is entered", async () => {
    renderPage();

    await waitFor(() => expect(mocks.searchSeries).toHaveBeenCalledTimes(1));
    expect(mocks.searchSeries.mock.calls[0][0]).toStrictEqual({ keyword: '' });
  });

  it("searches the entered contributor's series as the series keyword is typed", async () => {
    renderPage();

    enterClientId(' sims-svc-4464 ');
    await waitFor(() =>
      expect(mocks.searchSeries).toHaveBeenLastCalledWith(
        { clientId: 'sims-svc-4464', keyword: '' },
        { signal: expect.any(AbortSignal) }
      )
    );

    // The field keeps typed text only while it has focus.
    fireEvent.focus(getSeriesField());
    fireEvent.change(getSeriesField(), { target: { value: '2025' } });
    await waitFor(() =>
      expect(mocks.searchSeries).toHaveBeenLastCalledWith(
        { clientId: 'sims-svc-4464', keyword: '2025' },
        { signal: expect.any(AbortSignal) }
      )
    );
  });

  it('lists each series by its full path', async () => {
    renderPage();

    fireEvent.mouseDown(getSeriesField());

    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
      'Moose Monitoring',
      'Moose Monitoring / 2025',
      'Wolf Survey / 2025'
    ]);
  });

  it('clears the chosen series when the contributor changes and then sends no series', async () => {
    renderPage();
    await chooseSeries('Moose Monitoring / 2025');
    await waitFor(() => expect(getSeriesField()).toHaveValue('Moose Monitoring / 2025'));

    enterClientId('other-client');

    await waitFor(() => expect(getSeriesField()).toHaveValue(''));
    expect(screen.getByLabelText('Contributor client ID')).toHaveValue('other-client');
    fillRequiredFields();
    submit();
    await waitFor(() => expect(mocks.getSubmissionUploadUrls).toHaveBeenCalledTimes(1));
    expect(mocks.getSubmissionUploadUrls.mock.calls[0]).toStrictEqual([
      {
        name: 'Moose 2025',
        description: 'Spring survey',
        comment: 'First upload',
        client_id: 'other-client',
        seriesId: null,
        bytes: 7,
        archiveFormat: 'tar.gz'
      }
    ]);
  });

  it('sends the chosen series id with the create request, then refreshes the submissions, series and tickets', async () => {
    const queryClient = createTestQueryClient();
    const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
    renderPage(queryClient);
    enterClientId('sims-svc-4464');
    await chooseSeries('Moose Monitoring / 2025');
    fillRequiredFields();

    submit();

    await waitFor(() =>
      expect(mocks.setSnackbar).toHaveBeenCalledExactlyOnceWith({
        snackbarMessage: 'Successfully submitted "Moose 2025"',
        open: true
      })
    );
    // Strict and whole: the endpoint refuses any other key, the chosen series itself included.
    expect(mocks.getSubmissionUploadUrls.mock.calls).toStrictEqual([
      [
        {
          name: 'Moose 2025',
          description: 'Spring survey',
          comment: 'First upload',
          client_id: 'sims-svc-4464',
          seriesId: 2,
          bytes: 7,
          archiveFormat: 'tar.gz'
        }
      ]
    ]);
    expect(invalidatedQueryKeys()).toEqual([
      ['submission'],
      ['series'],
      ['ticket', 'admin', 'list'],
      ['ticket', 'user', 'list']
    ]);
  });

  it('sends a null series id when no series is chosen', async () => {
    renderPage();
    fillRequiredFields();

    submit();

    await waitFor(() => expect(mocks.getSubmissionUploadUrls).toHaveBeenCalledTimes(1));
    expect(mocks.getSubmissionUploadUrls.mock.calls[0]).toStrictEqual([
      {
        name: 'Moose 2025',
        description: 'Spring survey',
        comment: 'First upload',
        seriesId: null,
        bytes: 7,
        archiveFormat: 'tar.gz'
      }
    ]);
  });

  it.each([
    [400, 'Series not found'],
    [409, 'Series belongs to another contributor']
  ])('shows the message of a request rejected with %i and keeps what was entered', async (status, message) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.getSubmissionUploadUrls.mockRejectedValue(Object.assign(new Error(message), { status }));
    const queryClient = createTestQueryClient();
    const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
    renderPage(queryClient);
    enterClientId('sims-svc-4464');
    await chooseSeries('Moose Monitoring / 2025');
    fillRequiredFields();

    submit();

    await waitFor(() =>
      expect(mocks.setSnackbar).toHaveBeenCalledExactlyOnceWith({ snackbarMessage: message, open: true })
    );
    expect(screen.getByLabelText('Contributor client ID')).toHaveValue('sims-svc-4464');
    expect(getSeriesField()).toHaveValue('Moose Monitoring / 2025');
    expect(screen.getByLabelText('Name')).toHaveValue('Moose 2025');
    expect(screen.getByLabelText('Description')).toHaveValue('Spring survey');
    expect(screen.getByLabelText('Comment')).toHaveValue('First upload');
    expect(mocks.uploadMultipartTar).toHaveBeenCalledTimes(0);
    expect(invalidatedQueryKeys()).toEqual([]);
  });
});
