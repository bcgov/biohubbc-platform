import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import {
  IPortalSeriesListItem,
  IPortalSeriesListResponse,
  ISeriesDetailResponse
} from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { PortalSeriesPage } from './PortalSeriesPage';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

const signal = { signal: expect.any(AbortSignal) };
const firstPage = { keyword: undefined, page: 1, limit: 10, sort: 'path', order: 'asc' };

const moose2025: IPortalSeriesListItem = {
  series_id: 7,
  name: '2025',
  contributor_name: 'SIMS',
  create_date: '2026-10-05',
  path: [
    { series_id: 1, name: 'Moose' },
    { series_id: 7, name: '2025' }
  ]
};
const wolf: IPortalSeriesListItem = {
  series_id: 8,
  name: 'Wolf',
  contributor_name: 'SIMS',
  create_date: '2026-11-12',
  path: [{ series_id: 8, name: 'Wolf' }]
};

const createdSeries: ISeriesDetailResponse = {
  series: {
    series_id: 31,
    parent_series_id: null,
    contributor_id: 3,
    contributor_name: 'SIMS',
    name: 'Caribou',
    description: null,
    depth: 1,
    can_have_subseries: true,
    path: [{ series_id: 31, name: 'Caribou' }]
  }
};

/**
 * Builds a page of a list of 25 series.
 *
 * @param {IPortalSeriesListItem[]} series The series on the page.
 * @returns {IPortalSeriesListResponse} The series list response.
 */
const seriesResponse = (series: IPortalSeriesListItem[]): IPortalSeriesListResponse => ({
  series,
  pagination: { total: 25, current_page: 1, last_page: 3, per_page: 10 }
});

/**
 * Stands in for the series page a row or a create opens.
 *
 * @returns {JSX.Element} The current path.
 */
const SeriesRoute = () => <div data-testid="series-page">{useLocation().pathname}</div>;

describe('PortalSeriesPage', () => {
  const getSeriesList = vi.fn();
  const createSeries = vi.fn();
  const listMyContributors = vi.fn();
  const listContributorSubmitters = vi.fn();
  const setOkDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getSeriesList.mockResolvedValue(seriesResponse([moose2025]));
    listMyContributors.mockResolvedValue({ contributors: [{ contributor_id: 3, client_id: 'SIMS' }] });
    listContributorSubmitters.mockResolvedValue({ submitters: [] });
    (useApi as Mock).mockReturnValue({
      series: { getSeriesList, createSeries },
      contributors: { listMyContributors, listContributorSubmitters }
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
      <MemoryRouter initialEntries={['/portal/series']}>
        <Routes>
          <Route path="/portal/series" element={<PortalSeriesPage />} />
          <Route path="/portal/series/:seriesId" element={<SeriesRoute />} />
        </Routes>
      </MemoryRouter>
    );

  it("lists the first page of the user's series by path", async () => {
    renderPage();

    expect(screen.getByRole('heading', { level: 1, name: 'Series' })).toBeVisible();
    expect(await screen.findByRole('gridcell', { name: 'Moose / 2025' })).toBeVisible();
    expect(screen.getByRole('gridcell', { name: 'SIMS' })).toBeVisible();
    expect(screen.getByRole('gridcell', { name: 'Oct 5, 2026' })).toBeVisible();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Series (25)');
    expect(getSeriesList.mock.calls).toEqual([[firstPage, signal]]);
  });

  it('searches on the server with the trimmed text, from the first page', async () => {
    renderPage();
    await screen.findByText('Moose / 2025');
    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));
    await waitFor(() => expect(getSeriesList).toHaveBeenLastCalledWith({ ...firstPage, page: 2 }, signal));

    fireEvent.change(screen.getByRole('textbox', { name: 'Search series' }), { target: { value: ' moose / 2025 ' } });

    await waitFor(() =>
      expect(getSeriesList).toHaveBeenLastCalledWith({ ...firstPage, keyword: 'moose / 2025' }, signal)
    );
  });

  it.each([
    ['Contributor', 'contributor_name'],
    ['Created', 'create_date']
  ])('sorts on the server when the %s header is clicked', async (headerName, sort) => {
    renderPage();
    await screen.findByText('Moose / 2025');

    fireEvent.click(screen.getByRole('columnheader', { name: headerName }));

    await waitFor(() => expect(getSeriesList).toHaveBeenLastCalledWith({ ...firstPage, sort }, signal));
  });

  it('keeps the current rows on screen while the next page loads', async () => {
    renderPage();
    await screen.findByText('Moose / 2025');
    let resolveNextPage: (value: IPortalSeriesListResponse) => void = () => {};
    getSeriesList.mockReturnValue(
      new Promise<IPortalSeriesListResponse>((resolve) => {
        resolveNextPage = resolve;
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));

    await waitFor(() => expect(getSeriesList).toHaveBeenLastCalledWith({ ...firstPage, page: 2 }, signal));
    expect(screen.getByRole('gridcell', { name: 'Moose / 2025' })).toBeVisible();

    resolveNextPage(seriesResponse([wolf]));

    expect(await screen.findByRole('gridcell', { name: 'Wolf' })).toBeVisible();
    expect(screen.queryByText('Moose / 2025')).toBeNull();
  });

  it("opens a series' page from its row", async () => {
    renderPage();

    fireEvent.click(await screen.findByText('Moose / 2025'));

    expect((await screen.findByTestId('series-page')).textContent).toBe('/portal/series/7');
  });

  it('creates a root series and opens the page of the series the server returned', async () => {
    createSeries.mockResolvedValue(createdSeries);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Create' }));
    expect(await screen.findByRole('dialog', { name: 'Create Series' })).toBeVisible();
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Caribou' } });
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    expect((await screen.findByTestId('series-page')).textContent).toBe('/portal/series/31');
    expect(createSeries.mock.calls).toEqual([
      [{ clientId: 'SIMS', name: 'Caribou', description: null, parentSeriesId: null, submitters: [] }]
    ]);
  });

  it('closes the create dialog on cancel', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Create' }));
    await screen.findByRole('dialog', { name: 'Create Series' });

    fireEvent.click(screen.getByTestId('edit-dialog-cancel-button'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(createSeries).toHaveBeenCalledTimes(0);
  });

  it('lists the series without a Create action for a user who is a member of no contributor', async () => {
    listMyContributors.mockResolvedValue({ contributors: [] });
    renderPage();

    expect(await screen.findByRole('gridcell', { name: 'Moose / 2025' })).toBeVisible();
    expect(listMyContributors.mock.calls).toEqual([[signal]]);
    await waitFor(() => expect(listMyContributors.mock.settledResults[0].type).toBe('fulfilled'));
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  });

  it('reports a failed list and a failed contributor read in the shared dialog', async () => {
    getSeriesList.mockRejectedValue(new Error('List failed'));
    listMyContributors.mockRejectedValue(new Error('Contributors failed'));
    renderPage();

    await waitFor(() => expect(setOkDialog).toHaveBeenCalledTimes(2));
    const reported = setOkDialog.mock.calls.map(([dialog]) => [dialog.dialogTitle, dialog.dialogText]);
    expect(reported).toEqual([
      ['Failed to load series', 'List failed'],
      ['Failed to load contributors', 'Contributors failed']
    ]);
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  });
});
