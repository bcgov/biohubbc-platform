import { DATE_FORMAT } from 'constants/dateTimeFormats';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISeriesSubmission, ISeriesSubmissionListResponse } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { getFormattedDate } from 'utils/Utils';
import { Mock } from 'vitest';
import { AdminSeriesSubmissionsContent } from './AdminSeriesSubmissionsContent';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

const moose2025: ISeriesSubmission = {
  submission_id: 12,
  name: 'Moose 2025',
  submitted_timestamp: '2026-10-01T18:00:00.000Z',
  upload_count: 2
};
const moose2026: ISeriesSubmission = { ...moose2025, submission_id: 13, name: 'Moose 2026', upload_count: 1 };

/**
 * Builds a response holding one page of a series' submissions.
 *
 * @param {ISeriesSubmission[]} submissions The submissions on the page.
 * @param {number} [total] The number of submissions on every page together.
 * @returns {ISeriesSubmissionListResponse} The submissions response.
 */
const submissionsResponse = (
  submissions: ISeriesSubmission[],
  total = submissions.length
): ISeriesSubmissionListResponse => ({
  submissions,
  pagination: { total, current_page: 1, last_page: Math.max(1, Math.ceil(total / 10)), per_page: 10 }
});

/**
 * Shows the current path, so a test can read where the table led.
 *
 * @returns {JSX.Element} The current path.
 */
const CurrentPath = () => <div data-testid="current-path">{useLocation().pathname}</div>;

/**
 * Reads the names of the submissions the table shows, in order.
 *
 * @returns {string[]} The second cell of each data row.
 */
const readSubmissionNames = (): string[] =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('gridcell')[1].textContent ?? '');

/**
 * Chooses Remove from series in the menu of a submission's row.
 *
 * @param {string} name The submission's name.
 * @returns {Promise<void>} Resolves once the menu item is clicked and the menu has closed.
 */
const chooseRemove = async (name: string) => {
  const row = (await screen.findByText(name)).closest<HTMLElement>('[role="row"]')!;
  fireEvent.click(within(row).getByTestId('custom-menu-icon-Actions'));
  fireEvent.click(await screen.findByText('Remove from series'));
  await waitFor(() => expect(screen.queryAllByRole('menu')).toHaveLength(0));
};

describe('AdminSeriesSubmissionsContent', () => {
  const getAdminSeriesSubmissions = vi.fn();
  const searchAssignableSubmissions = vi.fn();
  const updateSubmissionSeries = vi.fn();
  const setYesNoDialog = vi.fn();
  const setSnackbar = vi.fn();
  const setOkDialog = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    getAdminSeriesSubmissions.mockResolvedValue(submissionsResponse([moose2025]));
    updateSubmissionSeries.mockResolvedValue(undefined);
    (useApi as Mock).mockReturnValue({
      series: { getAdminSeriesSubmissions, searchAssignableSubmissions, updateSubmissionSeries }
    });
    (useDialogContext as Mock).mockReturnValue({ setYesNoDialog, setSnackbar, setOkDialog });
  });

  /**
   * Renders the tab of series 3 at its page's path.
   *
   * @returns The RTL render result.
   */
  const renderContent = () =>
    render(
      <MemoryRouter initialEntries={['/admin/series/3']}>
        <CurrentPath />
        <Routes>
          <Route path="/admin/series/:seriesId" element={<AdminSeriesSubmissionsContent seriesId={3} />} />
          <Route path="*" element={null} />
        </Routes>
      </MemoryRouter>
    );

  /**
   * Confirms the removal the page last asked about.
   *
   * @returns {void}
   */
  const confirmRemoval = () => {
    const confirmation = setYesNoDialog.mock.calls.filter(([dialog]) => dialog.open).at(-1)![0];
    act(() => confirmation.onYes());
  };

  it('lists the newest ten submissions with their id, name, submitted date and uploads, under the total', async () => {
    renderContent();
    await screen.findByText('Moose 2025');

    expect(getAdminSeriesSubmissions.mock.calls).toEqual([
      [3, { page: 1, limit: 10, sort: 'submitted_timestamp', order: 'desc' }, { signal: expect.any(AbortSignal) }]
    ]);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Submissions (1)');
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'ID',
      'Name',
      'Submitted',
      'Uploads',
      'Actions'
    ]);
    const cells = screen.getAllByRole('gridcell').map((cell) => cell.textContent);
    expect(cells.slice(0, 4)).toEqual([
      '12',
      'Moose 2025',
      getFormattedDate(DATE_FORMAT.ShortMediumDateFormat, moose2025.submitted_timestamp),
      '2'
    ]);
  });

  it('shows skeleton rows while the first page loads, then the submissions', async () => {
    let resolveList: (value: ISeriesSubmissionListResponse) => void = () => {};
    getAdminSeriesSubmissions.mockReturnValue(
      new Promise<ISeriesSubmissionListResponse>((resolve) => {
        resolveList = resolve;
      })
    );
    const { container } = renderContent();

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    expect(screen.queryAllByText('No submissions')).toHaveLength(0);

    resolveList(submissionsResponse([moose2025]));

    expect(await screen.findByText('Moose 2025')).toBeVisible();
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);
  });

  it('keeps the current rows on screen while the next page loads', async () => {
    getAdminSeriesSubmissions.mockResolvedValue(submissionsResponse([moose2025], 11));
    const { container } = renderContent();
    await screen.findByText('Moose 2025');
    let resolveNextPage: (value: ISeriesSubmissionListResponse) => void = () => {};
    getAdminSeriesSubmissions.mockReturnValue(
      new Promise<ISeriesSubmissionListResponse>((resolve) => {
        resolveNextPage = resolve;
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));

    await waitFor(() =>
      expect(getAdminSeriesSubmissions).toHaveBeenLastCalledWith(
        3,
        { page: 2, limit: 10, sort: 'submitted_timestamp', order: 'desc' },
        { signal: expect.any(AbortSignal) }
      )
    );
    expect(readSubmissionNames()).toEqual(['Moose 2025']);
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);

    resolveNextPage(submissionsResponse([moose2026], 11));

    expect(await screen.findByText('Moose 2026')).toBeVisible();
    expect(readSubmissionNames()).toEqual(['Moose 2026']);
  });

  it('says there are no submissions in an empty series', async () => {
    getAdminSeriesSubmissions.mockResolvedValue(submissionsResponse([]));
    renderContent();

    expect(await screen.findByText('No submissions')).toBeVisible();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Submissions (0)');
  });

  it('sorts on the server by the column whose header is clicked', async () => {
    renderContent();
    await screen.findByText('Moose 2025');

    fireEvent.click(screen.getByRole('columnheader', { name: 'Uploads' }));

    await waitFor(() =>
      expect(getAdminSeriesSubmissions).toHaveBeenLastCalledWith(
        3,
        { page: 1, limit: 10, sort: 'upload_count', order: 'asc' },
        { signal: expect.any(AbortSignal) }
      )
    );
  });

  it("opens a submission's administrative page from its row", async () => {
    renderContent();

    fireEvent.click(await screen.findByText('Moose 2025'));

    expect(screen.getByTestId('current-path').textContent).toBe('/admin/submissions/12');
  });

  it('asks for confirmation, then takes the submission out of the series and drops its row', async () => {
    getAdminSeriesSubmissions.mockResolvedValueOnce(submissionsResponse([moose2025, moose2026]));
    getAdminSeriesSubmissions.mockResolvedValueOnce(submissionsResponse([moose2026]));
    renderContent();

    await chooseRemove('Moose 2025');

    // The menu belongs to the row, but using it does not open the submission.
    expect(screen.getByTestId('current-path').textContent).toBe('/admin/series/3');
    expect(setYesNoDialog.mock.calls.map(([dialog]) => [dialog.dialogTitle, dialog.yesButtonLabel])).toEqual([
      ['Remove submission from series?', 'Remove']
    ]);
    expect(updateSubmissionSeries).toHaveBeenCalledTimes(0);

    confirmRemoval();

    await waitFor(() => expect(readSubmissionNames()).toEqual(['Moose 2026']));
    expect(setYesNoDialog).toHaveBeenLastCalledWith({ open: false });
    expect(updateSubmissionSeries.mock.calls).toEqual([[12, null, 3]]);
    expect(getAdminSeriesSubmissions).toHaveBeenCalledTimes(2);
    expect(setSnackbar.mock.calls).toEqual([
      [{ open: true, snackbarMessage: 'Removed submission Moose 2025 from the series' }]
    ]);
  });

  it('keeps the submission in the series when the confirmation is declined', async () => {
    renderContent();
    await chooseRemove('Moose 2025');

    act(() => setYesNoDialog.mock.calls[0][0].onNo());

    expect(setYesNoDialog).toHaveBeenLastCalledWith({ open: false });
    expect(updateSubmissionSeries).toHaveBeenCalledTimes(0);
    expect(readSubmissionNames()).toEqual(['Moose 2025']);
  });

  it('returns to the previous page when the only submission on the last page is removed', async () => {
    let removed = false;
    getAdminSeriesSubmissions.mockImplementation(async (_seriesId: number, { page }: { page: number }) => {
      if (page === 1) {
        return submissionsResponse([moose2026], removed ? 10 : 11);
      }
      return submissionsResponse(removed ? [] : [moose2025], removed ? 10 : 11);
    });
    updateSubmissionSeries.mockImplementation(async () => {
      removed = true;
    });
    renderContent();
    await screen.findByText('Moose 2026');
    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));

    await chooseRemove('Moose 2025');
    confirmRemoval();

    await waitFor(() => expect(readSubmissionNames()).toEqual(['Moose 2026']));
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Submissions (10)');
  });

  it('sends both requests and reports both failures when two submissions are removed in quick succession', async () => {
    getAdminSeriesSubmissions.mockResolvedValue(submissionsResponse([moose2025, moose2026]));
    const rejections: ((error: Error) => void)[] = [];
    updateSubmissionSeries.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejections.push(reject);
        })
    );
    renderContent();

    await chooseRemove('Moose 2025');
    confirmRemoval();
    await chooseRemove('Moose 2026');
    confirmRemoval();

    await waitFor(() =>
      expect(updateSubmissionSeries.mock.calls).toEqual([
        [12, null, 3],
        [13, null, 3]
      ])
    );
    await act(async () => rejections[0](new Error('First failed')));
    await act(async () => rejections[1](new Error('Second failed')));

    await waitFor(() =>
      expect(setSnackbar.mock.calls.map(([options]) => options.snackbarMessage)).toEqual([
        'First failed',
        'Second failed'
      ])
    );
    expect(readSubmissionNames()).toEqual(['Moose 2025', 'Moose 2026']);
  });

  it('opens the add dialog from Create, and shows the submission in the table once it is added', async () => {
    getAdminSeriesSubmissions.mockResolvedValueOnce(submissionsResponse([moose2025]));
    getAdminSeriesSubmissions.mockResolvedValueOnce(submissionsResponse([moose2025, moose2026]));
    searchAssignableSubmissions.mockResolvedValue({
      submissions: [{ submission_id: 13, name: 'Moose 2026', series_id: null, series_path: null }]
    });
    renderContent();
    await screen.findByText('Moose 2025');

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: /Submission/ }));
    fireEvent.click(await screen.findByRole('option', { name: /13 Moose 2026/ }));
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(updateSubmissionSeries.mock.calls).toEqual([[13, 3]]);
    expect(getAdminSeriesSubmissions).toHaveBeenCalledTimes(2);
    expect(readSubmissionNames()).toEqual(['Moose 2025', 'Moose 2026']);
  });

  it('reports a failed load in the shared dialog', async () => {
    getAdminSeriesSubmissions.mockRejectedValue(new Error('Request failed'));
    renderContent();

    await waitFor(() =>
      expect(setOkDialog.mock.calls.map(([dialog]) => [dialog.dialogTitle, dialog.dialogText])).toEqual([
        ['Failed to load series submissions', 'Request failed']
      ])
    );
  });
});
