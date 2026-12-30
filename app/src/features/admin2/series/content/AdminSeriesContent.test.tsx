import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISeriesListItem, ISeriesListResponse } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { AdminSeriesContent } from './AdminSeriesContent';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

const moose: ISeriesListItem = {
  series_id: 7,
  name: 'Moose',
  description: 'Moose surveys',
  contributor_id: 3,
  contributor_name: 'SIMS',
  subseries_count: 2,
  submission_count: 5
};

/**
 * Builds a series list response.
 *
 * @param {ISeriesListItem[]} series The series on the page.
 * @param {number} total The number of series on every page together.
 * @returns {ISeriesListResponse} The series list response.
 */
const seriesResponse = (series: ISeriesListItem[], total: number): ISeriesListResponse => ({
  series,
  pagination: { total, current_page: 1, last_page: Math.max(1, Math.ceil(total / 10)), per_page: 10 }
});

describe('AdminSeriesContent', () => {
  const getAdminSeriesList = vi.fn();
  const listContributors = vi.fn();
  const createAdminSeries = vi.fn();
  const setOkDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getAdminSeriesList.mockResolvedValue(seriesResponse([moose], 26));
    listContributors.mockResolvedValue({ contributors: [], pagination: { total: 0, current_page: 1, last_page: 1 } });
    (useApi as Mock).mockReturnValue({
      series: { getAdminSeriesList, createAdminSeries },
      contributors: { listContributors }
    });
    (useDialogContext as Mock).mockReturnValue({ setOkDialog });
  });

  /**
   * Renders the series section.
   *
   * @returns The RTL render result.
   */
  const renderContent = () =>
    render(
      <MemoryRouter>
        <AdminSeriesContent />
      </MemoryRouter>
    );

  it('lists the root series under a heading with the server total', async () => {
    renderContent();

    expect(await screen.findByText('Moose')).toBeVisible();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Series (26)');
    expect(getAdminSeriesList.mock.calls).toEqual([
      [{ keyword: '', page: 1, limit: 10, sort: 'name', order: 'asc' }, { signal: expect.any(AbortSignal) }]
    ]);
  });

  it('says there are no series when none match', async () => {
    getAdminSeriesList.mockResolvedValue(seriesResponse([], 0));
    renderContent();

    expect(await screen.findByText('No series')).toBeVisible();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Series (0)');
  });

  it('takes a search text up to the longest name a series can have', async () => {
    renderContent();
    await screen.findByText('Moose');

    expect(screen.getByPlaceholderText('Search by series name')).toHaveAttribute('maxlength', '200');
  });

  it('reports a failed load in the shared dialog', async () => {
    getAdminSeriesList.mockRejectedValue(new Error('Request failed'));
    renderContent();

    await waitFor(() =>
      expect(setOkDialog.mock.calls.map(([dialog]) => [dialog.dialogTitle, dialog.dialogText])).toEqual([
        ['Failed to load series', 'Request failed']
      ])
    );
  });

  it('opens the create series dialog from the Create button, and closes it on cancel', async () => {
    renderContent();
    await screen.findByText('Moose');
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(await screen.findByRole('dialog', { name: 'Create Series' })).toBeVisible();

    fireEvent.click(screen.getByTestId('edit-dialog-cancel-button'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(createAdminSeries.mock.calls).toEqual([]);
  });
});
