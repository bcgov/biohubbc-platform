import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISeriesDetailResponse, ISeriesListItem, ISeriesListResponse } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { AdminSeriesListPage } from './AdminSeriesListPage';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

/**
 * Builds a series list row.
 *
 * @param {number} seriesId The series id.
 * @param {string} name The series name.
 * @returns {ISeriesListItem} The row.
 */
const buildSeries = (seriesId: number, name: string): ISeriesListItem => ({
  series_id: seriesId,
  name,
  description: null,
  contributor_id: 3,
  contributor_name: 'SIMS',
  subseries_count: 2,
  submission_count: 5
});

/**
 * Builds a series list response out of 26 series.
 *
 * @param {ISeriesListItem[]} series The series on the page.
 * @param {number} page The page number.
 * @returns {ISeriesListResponse} The series list response.
 */
const seriesResponse = (series: ISeriesListItem[], page = 1): ISeriesListResponse => ({
  series,
  pagination: { total: 26, current_page: page, last_page: 3, per_page: 10 }
});

const moose = buildSeries(7, 'Moose');
const elk = buildSeries(8, 'Elk');
const wolf = buildSeries(9, 'Wolf');

const createdSeries: ISeriesDetailResponse = {
  series: {
    series_id: 42,
    parent_series_id: null,
    contributor_id: 4,
    contributor_name: 'MOE',
    name: 'Caribou',
    description: null,
    depth: 1,
    can_have_subseries: true,
    path: [{ series_id: 42, name: 'Caribou' }]
  }
};

/**
 * Stands in for the series page a row or a create opens.
 *
 * @returns {JSX.Element} The id of the series in the path.
 */
const SeriesRoute = () => <div data-testid="series-page">{useParams().seriesId}</div>;

/**
 * Reads the names of the series the table shows, in order.
 *
 * @returns {string[]} The first cell of each data row.
 */
const readSeriesNames = (): string[] =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('gridcell')[0].textContent ?? '');

describe('AdminSeriesListPage', () => {
  const getAdminSeriesList = vi.fn();
  const createAdminSeries = vi.fn();
  const listContributors = vi.fn();
  const setOkDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getAdminSeriesList.mockResolvedValue(seriesResponse([moose, elk]));
    listContributors.mockResolvedValue({
      contributors: [
        { contributor_id: 3, client_id: 'SIMS', description: null, record_end_date: null },
        { contributor_id: 4, client_id: 'MOE', description: null, record_end_date: null }
      ],
      pagination: { total: 2, current_page: 1, last_page: 1, per_page: 10 }
    });
    (useApi as Mock).mockReturnValue({
      series: { getAdminSeriesList, createAdminSeries },
      contributors: { listContributors }
    });
    (useDialogContext as Mock).mockReturnValue({ setOkDialog });
  });

  /**
   * Renders the page at its route, beside a stand-in for the series page.
   *
   * @returns The RTL render result.
   */
  const renderPage = () =>
    render(
      <MemoryRouter initialEntries={['/admin/series']}>
        <Routes>
          <Route path="/admin/series" element={<AdminSeriesListPage />} />
          <Route path="/admin/series/:seriesId" element={<SeriesRoute />} />
        </Routes>
      </MemoryRouter>
    );

  /**
   * Opens the create dialog, and fills it with a contributor and a name.
   *
   * @returns {Promise<void>} Resolves once the dialog is filled.
   */
  const fillCreateDialog = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.mouseDown(await screen.findByLabelText(/Contributor/));
    fireEvent.click(await screen.findByRole('option', { name: 'MOE' }));
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Caribou' } });
  };

  it('titles the page Series under the Administration breadcrumb, with one Series tab', async () => {
    renderPage();
    await screen.findByText('Moose');

    expect(screen.getByRole('heading', { level: 1, name: 'Series' })).toBeVisible();
    const breadcrumbs = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(
      within(breadcrumbs)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual(['Administration', 'Series']);
    expect(within(breadcrumbs).getByRole('link', { name: 'Administration' })).toHaveAttribute('href', '/admin');
    expect(screen.getAllByRole('tab').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
      ['Series', 'true']
    ]);
  });

  it('requests the first ten root series by name, and shows skeleton rows until they arrive', async () => {
    let resolveList: (value: ISeriesListResponse) => void = () => {};
    getAdminSeriesList.mockReturnValue(
      new Promise<ISeriesListResponse>((resolve) => {
        resolveList = resolve;
      })
    );
    const { container } = renderPage();

    expect(getAdminSeriesList.mock.calls).toEqual([
      [{ keyword: '', page: 1, limit: 10, sort: 'name', order: 'asc' }, { signal: expect.any(AbortSignal) }]
    ]);
    // Three skeleton rows of eight cells each, in place of the no-rows message.
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(24);
    expect(screen.queryAllByText('No series')).toHaveLength(0);

    resolveList(seriesResponse([moose, elk]));

    expect(await screen.findByText('Moose')).toBeVisible();
    expect(readSeriesNames()).toEqual(['Moose', 'Elk']);
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);
  });

  it('keeps the current rows on screen while the next page loads', async () => {
    const { container } = renderPage();
    await screen.findByText('Moose');
    let resolveNextPage: (value: ISeriesListResponse) => void = () => {};
    getAdminSeriesList.mockReturnValue(
      new Promise<ISeriesListResponse>((resolve) => {
        resolveNextPage = resolve;
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));

    await waitFor(() =>
      expect(getAdminSeriesList).toHaveBeenLastCalledWith(
        { keyword: '', page: 2, limit: 10, sort: 'name', order: 'asc' },
        { signal: expect.any(AbortSignal) }
      )
    );
    expect(readSeriesNames()).toEqual(['Moose', 'Elk']);
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);

    resolveNextPage(seriesResponse([wolf], 2));

    expect(await screen.findByText('Wolf')).toBeVisible();
    expect(readSeriesNames()).toEqual(['Wolf']);
  });

  it('searches by name from the first page once typing settles', async () => {
    renderPage();
    await screen.findByText('Moose');
    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));
    await waitFor(() => expect(getAdminSeriesList).toHaveBeenCalledTimes(2));

    fireEvent.change(screen.getByPlaceholderText('Search by series name'), { target: { value: 'moo' } });

    await waitFor(() =>
      expect(getAdminSeriesList).toHaveBeenLastCalledWith(
        { keyword: 'moo', page: 1, limit: 10, sort: 'name', order: 'asc' },
        { signal: expect.any(AbortSignal) }
      )
    );
  });

  it('sorts on the server by the column whose header is clicked', async () => {
    renderPage();
    await screen.findByText('Moose');

    fireEvent.click(screen.getByRole('columnheader', { name: 'Submissions' }));

    await waitFor(() =>
      expect(getAdminSeriesList).toHaveBeenLastCalledWith(
        { keyword: '', page: 1, limit: 10, sort: 'submission_count', order: 'asc' },
        { signal: expect.any(AbortSignal) }
      )
    );
  });

  it("opens a series' page from its row", async () => {
    renderPage();

    fireEvent.click(await screen.findByText('Elk'));

    expect((await screen.findByTestId('series-page')).textContent).toBe('8');
  });

  it('creates a root series and opens the page of the series the server returned', async () => {
    createAdminSeries.mockResolvedValue(createdSeries);
    renderPage();
    await screen.findByText('Moose');

    await fillCreateDialog();
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    expect((await screen.findByTestId('series-page')).textContent).toBe('42');
    expect(createAdminSeries.mock.calls).toEqual([
      [{ contributorId: 4, name: 'Caribou', description: null, parentSeriesId: null }]
    ]);
  });

  it('shows a duplicate name error in the dialog and stays on the list', async () => {
    createAdminSeries.mockRejectedValue(
      Object.assign(new Error('A series with this name already exists'), { status: 409 })
    );
    renderPage();
    await screen.findByText('Moose');

    await fillCreateDialog();
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    const dialog = await screen.findByRole('dialog', { name: 'Create Series' });
    expect(await within(dialog).findByText('A series with this name already exists')).toBeVisible();
    expect(within(dialog).getByLabelText(/Name/)).toHaveValue('Caribou');
    // The list is still behind the dialog: the page did not navigate.
    expect(screen.getByText('Moose')).toBeInTheDocument();
    expect(createAdminSeries).toHaveBeenCalledTimes(1);
  });

  it('sends one create request when Create is clicked twice in the same tick', async () => {
    let resolveCreate: (value: ISeriesDetailResponse) => void = () => {};
    createAdminSeries.mockReturnValue(
      new Promise<ISeriesDetailResponse>((resolve) => {
        resolveCreate = resolve;
      })
    );
    renderPage();
    await screen.findByText('Moose');
    await fillCreateDialog();

    const saveButton = screen.getByTestId('edit-dialog-save-button');
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => expect(createAdminSeries).toHaveBeenCalledTimes(1));
    resolveCreate(createdSeries);
    expect((await screen.findByTestId('series-page')).textContent).toBe('42');
    expect(createAdminSeries).toHaveBeenCalledTimes(1);
  });
});
