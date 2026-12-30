import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISubmissionWithSeriesPath } from 'interfaces/useSeriesApi.interface';
import { act, fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { AdminSeriesSubmissionDialog } from './AdminSeriesSubmissionDialog';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

const filedSubmission: ISubmissionWithSeriesPath = {
  submission_id: 12,
  name: 'Moose 2025',
  series_id: 8,
  series_path: [
    { series_id: 7, name: 'Wolf Survey' },
    { series_id: 8, name: '2024' }
  ]
};
const unfiledSubmission: ISubmissionWithSeriesPath = {
  submission_id: 13,
  name: 'Moose 2026',
  series_id: null,
  series_path: null
};

/**
 * Chooses a submission in the open dialog.
 *
 * @param {RegExp} name The text of the option.
 * @returns {Promise<void>} Resolves once the submission is chosen.
 */
const chooseSubmission = async (name: RegExp) => {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submission/ }));
  fireEvent.click(await screen.findByRole('option', { name }));
};

describe('AdminSeriesSubmissionDialog', () => {
  const searchAssignableSubmissions = vi.fn();
  const updateSubmissionSeries = vi.fn();
  const setSnackbar = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    searchAssignableSubmissions.mockImplementation(async (_seriesId: number, keyword: string) => ({
      submissions: [filedSubmission, unfiledSubmission].filter(({ name }) => name.includes(keyword))
    }));
    updateSubmissionSeries.mockResolvedValue(undefined);
    (useApi as Mock).mockReturnValue({ series: { searchAssignableSubmissions, updateSubmissionSeries } });
    (useDialogContext as Mock).mockReturnValue({ setSnackbar });
  });

  it('searches the server with the text typed and lists what it returns', async () => {
    render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);
    expect(screen.getByRole('dialog', { name: 'Add Submission' })).toBeVisible();
    const field = screen.getByRole('combobox', { name: /Submission/ });

    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: '2026' } });

    await waitFor(() =>
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['13 Moose 2026No series'])
    );
    expect(searchAssignableSubmissions.mock.calls).toEqual([
      [3, '', { signal: expect.any(AbortSignal) }],
      [3, '2026', { signal: expect.any(AbortSignal) }]
    ]);
    expect(field).toHaveValue('2026');
  });

  it('keeps the text typed over a chosen submission while the search for it loads and settles', async () => {
    render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);
    await chooseSubmission(/12 Moose 2025/);
    const field = screen.getByRole('combobox', { name: /Submission/ });

    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: '2026' } });

    await waitFor(() =>
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['13 Moose 2026No series'])
    );
    expect(field).toHaveValue('2026');
  });

  it('files the chosen submission in this series, then closes', async () => {
    render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);

    await chooseSubmission(/13 Moose 2026/);
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(updateSubmissionSeries.mock.calls).toEqual([[13, 3]]);
    expect(setSnackbar.mock.calls).toEqual([[{ open: true, snackbarMessage: 'Added the submission to the series' }]]);
  });

  it("moves a submission that shows another series' path into this series", async () => {
    render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submission/ }));
    const option = await screen.findByRole('option', { name: /12 Moose 2025/ });
    expect(within(option).getByText('Wolf Survey / 2024')).toBeVisible();
    fireEvent.click(option);
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(updateSubmissionSeries.mock.calls).toEqual([[12, 3]]);
  });

  it("stays open with the server's error and the chosen submission when the save fails", async () => {
    updateSubmissionSeries.mockRejectedValue(
      Object.assign(new Error('Series belongs to another contributor'), { status: 409 })
    );
    render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);

    await chooseSubmission(/12 Moose 2025/);
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    const dialog = screen.getByRole('dialog', { name: 'Add Submission' });
    expect(await within(dialog).findByText('Series belongs to another contributor')).toBeVisible();
    expect(within(dialog).getByRole('combobox', { name: /Submission/ })).toHaveValue('12 Moose 2025');
    expect(onClose).toHaveBeenCalledTimes(0);
    expect(setSnackbar).toHaveBeenCalledTimes(0);
  });

  it('sends one request when Save is clicked twice in the same tick', async () => {
    let resolveSave: () => void = () => {};
    updateSubmissionSeries.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveSave = resolve;
      })
    );
    render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);
    await chooseSubmission(/13 Moose 2026/);

    const saveButton = screen.getByTestId('edit-dialog-save-button');
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => expect(updateSubmissionSeries).toHaveBeenCalledTimes(1));
    await act(async () => resolveSave());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(updateSubmissionSeries).toHaveBeenCalledTimes(1);
  });

  it('asks for a submission when saved with none chosen', async () => {
    render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);

    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    expect(await screen.findByText('Select a submission')).toBeVisible();
    expect(updateSubmissionSeries).toHaveBeenCalledTimes(0);
  });

  it('starts clean when it is opened again after a failed save is cancelled', async () => {
    updateSubmissionSeries.mockRejectedValue(new Error('Series belongs to another contributor'));
    const { rerender } = render(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);
    await chooseSubmission(/12 Moose 2025/);
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));
    await screen.findByText('Series belongs to another contributor');

    fireEvent.click(screen.getByTestId('edit-dialog-cancel-button'));
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(<AdminSeriesSubmissionDialog open={false} seriesId={3} onClose={onClose} />);
    rerender(<AdminSeriesSubmissionDialog open seriesId={3} onClose={onClose} />);

    expect(screen.getByRole('combobox', { name: /Submission/ })).toHaveValue('');
    expect(screen.queryAllByText('Series belongs to another contributor')).toHaveLength(0);
  });
});
