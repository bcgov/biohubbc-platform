import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import {
  ISeriesDetail,
  ISeriesDetailResponse,
  ISeriesListItem,
  ISeriesListResponse
} from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { AdminSeriesSubseriesContent } from './AdminSeriesSubseriesContent';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

const rootSeries: ISeriesDetail = {
  series_id: 1,
  parent_series_id: null,
  contributor_id: 4,
  contributor_name: 'SIMS',
  name: 'Moose Monitoring',
  description: null,
  depth: 1,
  can_have_subseries: true,
  path: [{ series_id: 1, name: 'Moose Monitoring' }]
};
const thirdLevelSeries: ISeriesDetail = {
  ...rootSeries,
  series_id: 3,
  parent_series_id: 2,
  name: 'Calving',
  depth: 3,
  can_have_subseries: false,
  path: [
    { series_id: 1, name: 'Moose Monitoring' },
    { series_id: 2, name: '2025' },
    { series_id: 3, name: 'Calving' }
  ]
};
const createdSeries: ISeriesDetailResponse = {
  series: {
    ...rootSeries,
    series_id: 9,
    parent_series_id: 1,
    name: '2026',
    depth: 2,
    path: [
      { series_id: 1, name: 'Moose Monitoring' },
      { series_id: 9, name: '2026' }
    ]
  }
};
const subseries: ISeriesListItem = {
  series_id: 2,
  name: '2025',
  description: null,
  contributor_id: 4,
  contributor_name: 'SIMS',
  subseries_count: 1,
  submission_count: 5
};

/**
 * Builds a response holding one page of subseries.
 *
 * @param {ISeriesListItem[]} series The subseries on the page.
 * @param {number} [total] The number of subseries on every page together.
 * @returns {ISeriesListResponse} The subseries response.
 */
const subseriesResponse = (series: ISeriesListItem[], total = series.length): ISeriesListResponse => ({
  series,
  pagination: { total, current_page: 1, last_page: Math.max(1, Math.ceil(total / 10)), per_page: 10 }
});

/**
 * Shows the current path and query string, so a test can read where the tab led.
 *
 * @returns {JSX.Element} The current location.
 */
const CurrentLocation = () => {
  const { pathname, search } = useLocation();
  return <div data-testid="current-location">{`${pathname}${search}`}</div>;
};

/**
 * Reads the names of the subseries the table shows, in order.
 *
 * @returns {string[]} The first cell of each data row.
 */
const readSubseriesNames = (): string[] =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('gridcell')[0].textContent ?? '');

describe('AdminSeriesSubseriesContent', () => {
  const getAdminSubseriesList = vi.fn();
  const createAdminSeries = vi.fn();
  const listContributors = vi.fn();
  const setOkDialog = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    getAdminSubseriesList.mockResolvedValue(subseriesResponse([subseries]));
    (useApi as Mock).mockReturnValue({
      series: { getAdminSubseriesList, createAdminSeries },
      contributors: { listContributors }
    });
    (useDialogContext as Mock).mockReturnValue({ setOkDialog });
  });

  /**
   * Renders the tab at its series' page.
   *
   * @param {ISeriesDetail} [series] The series whose subseries are listed.
   * @returns The RTL render result.
   */
  const renderContent = (series: ISeriesDetail = rootSeries) =>
    render(
      <MemoryRouter initialEntries={[`/admin/series/${series.series_id}?tab=subseries`]}>
        <CurrentLocation />
        <AdminSeriesSubseriesContent series={series} />
      </MemoryRouter>
    );

  /**
   * Renders the tab at its series' page and waits for its subseries.
   *
   * @param {ISeriesDetail} [series] The series whose subseries are listed.
   * @returns {Promise<void>} Resolves once the subseries are listed.
   */
  const renderLoadedContent = async (series: ISeriesDetail = rootSeries) => {
    renderContent(series);
    await screen.findByText('2025');
  };

  it('lists the first ten direct subseries by name, under the total', async () => {
    await renderLoadedContent();

    expect(getAdminSubseriesList.mock.calls).toEqual([
      [1, { keyword: '', page: 1, limit: 10, sort: 'name', order: 'asc' }, { signal: expect.any(AbortSignal) }]
    ]);
    expect(readSubseriesNames()).toEqual(['2025']);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Subseries (1)');
  });

  it('shows skeleton rows while the first page loads, then the subseries', async () => {
    let resolveList: (value: ISeriesListResponse) => void = () => {};
    getAdminSubseriesList.mockReturnValue(
      new Promise<ISeriesListResponse>((resolve) => {
        resolveList = resolve;
      })
    );
    const { container } = renderContent();

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    expect(screen.queryAllByText('No series')).toHaveLength(0);

    resolveList(subseriesResponse([subseries]));

    expect(await screen.findByText('2025')).toBeVisible();
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);
  });

  it('searches the subseries on the server, and keeps the current rows until the result arrives', async () => {
    await renderLoadedContent();
    let resolveSearch: (value: ISeriesListResponse) => void = () => {};
    getAdminSubseriesList.mockReturnValue(
      new Promise<ISeriesListResponse>((resolve) => {
        resolveSearch = resolve;
      })
    );

    fireEvent.change(screen.getByPlaceholderText('Search by series name'), { target: { value: 'cal' } });

    await waitFor(() =>
      expect(getAdminSubseriesList).toHaveBeenLastCalledWith(
        1,
        { keyword: 'cal', page: 1, limit: 10, sort: 'name', order: 'asc' },
        { signal: expect.any(AbortSignal) }
      )
    );
    expect(readSubseriesNames()).toEqual(['2025']);

    resolveSearch(subseriesResponse([{ ...subseries, series_id: 5, name: 'Calving' }]));

    await waitFor(() => expect(readSubseriesNames()).toEqual(['Calving']));
  });

  it('takes a search text up to the longest name a series can have', async () => {
    await renderLoadedContent();

    expect(screen.getByPlaceholderText('Search by series name')).toHaveAttribute('maxlength', '200');
  });

  it("opens a subseries' page from its row", async () => {
    await renderLoadedContent();

    fireEvent.click(screen.getByText('2025'));

    expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/2');
  });

  it.each([
    ['one Create button on a series that can have subseries', rootSeries, 1],
    ['no Create button on a series three levels deep', thirdLevelSeries, 0]
  ])('shows %s', async (_description, series, buttonCount) => {
    await renderLoadedContent(series);

    expect(screen.queryAllByRole('button', { name: 'Create' })).toHaveLength(buttonCount);
  });

  it('creates a subseries of the series for the same contributor, and opens it', async () => {
    createAdminSeries.mockResolvedValue(createdSeries);
    await renderLoadedContent();

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Subseries' });
    expect(within(dialog).queryAllByRole('combobox')).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText(/Name/), { target: { value: ' 2026 ' } });
    fireEvent.change(within(dialog).getByLabelText(/Description/), { target: { value: 'Surveys of 2026' } });
    fireEvent.click(within(dialog).getByTestId('edit-dialog-save-button'));

    await waitFor(() => expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/9'));
    expect(createAdminSeries.mock.calls).toEqual([
      [{ contributorId: 4, name: '2026', description: 'Surveys of 2026', parentSeriesId: 1 }]
    ]);
    expect(listContributors).toHaveBeenCalledTimes(0);
  });

  it("keeps the dialog open with the server's error when the name is taken", async () => {
    createAdminSeries.mockRejectedValue(
      Object.assign(new Error('A series with this name already exists'), { status: 409 })
    );
    await renderLoadedContent();

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    const dialog = await screen.findByRole('dialog', { name: 'Create Subseries' });
    fireEvent.change(within(dialog).getByLabelText(/Name/), { target: { value: '2025' } });
    fireEvent.click(within(dialog).getByTestId('edit-dialog-save-button'));

    expect(await within(dialog).findByText('A series with this name already exists')).toBeVisible();
    expect(within(dialog).getByLabelText(/Name/)).toHaveValue('2025');
    expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/1?tab=subseries');
  });

  it('sends one create request when Create is clicked twice in the same tick', async () => {
    let resolveCreate: (value: ISeriesDetailResponse) => void = () => {};
    createAdminSeries.mockReturnValue(
      new Promise<ISeriesDetailResponse>((resolve) => {
        resolveCreate = resolve;
      })
    );
    await renderLoadedContent();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.change(await screen.findByLabelText(/Name/), { target: { value: '2026' } });

    const saveButton = screen.getByTestId('edit-dialog-save-button');
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => expect(createAdminSeries).toHaveBeenCalledTimes(1));
    await act(async () => resolveCreate(createdSeries));
    await waitFor(() => expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/9'));
    expect(createAdminSeries).toHaveBeenCalledTimes(1);
  });

  it('reports a failed load in the shared dialog', async () => {
    await renderLoadedContent();
    getAdminSubseriesList.mockRejectedValue(new Error('Request failed'));

    fireEvent.click(screen.getByRole('columnheader', { name: 'Submissions' }));

    await waitFor(() =>
      expect(setOkDialog.mock.calls.map(([dialog]) => [dialog.dialogTitle, dialog.dialogText])).toEqual([
        ['Failed to load subseries', 'Request failed']
      ])
    );
  });
});
