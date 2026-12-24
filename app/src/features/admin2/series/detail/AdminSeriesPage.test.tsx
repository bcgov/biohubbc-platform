import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISeriesDetail } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { AdminSeriesPage } from './AdminSeriesPage';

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
const secondLevelSeries: ISeriesDetail = {
  ...rootSeries,
  series_id: 2,
  parent_series_id: 1,
  name: '2025',
  depth: 2,
  path: [...rootSeries.path, { series_id: 2, name: '2025' }]
};
const thirdLevelSeries: ISeriesDetail = {
  ...rootSeries,
  series_id: 3,
  parent_series_id: 2,
  name: 'Calving',
  depth: 3,
  can_have_subseries: false,
  path: [...secondLevelSeries.path, { series_id: 3, name: 'Calving' }]
};
const allSeries = [rootSeries, secondLevelSeries, thirdLevelSeries];
const emptyPage = { total: 0, current_page: 1, last_page: 1, per_page: 10 };

/**
 * Shows the current location beside a button that goes one history step back.
 *
 * @returns {JSX.Element} The location and the back button.
 */
const HistoryControls = () => {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <div data-testid="current-location">{`${pathname}${search}`}</div>
      <button onClick={() => navigate(-1)}>Back</button>
    </>
  );
};

/**
 * Renders the page's route at a location, beside a stand-in for the not-found page.
 *
 * @param {string} location The path and query string to open.
 * @returns The RTL render result.
 */
const renderPage = (location: string) =>
  render(
    <MemoryRouter initialEntries={[location]}>
      <HistoryControls />
      <Routes>
        <Route path="/admin/series/:seriesId" element={<AdminSeriesPage />} />
        <Route path="/page-not-found" element={<div>Not found</div>} />
      </Routes>
    </MemoryRouter>
  );

/**
 * Reads the text and destination of each breadcrumb link, in order.
 *
 * @returns {(string | null)[][]} The text and href of each link.
 */
const readBreadcrumbLinks = (): (string | null)[][] =>
  within(screen.getByRole('navigation', { name: 'breadcrumb' }))
    .getAllByRole('link')
    .map((link) => [link.textContent, link.getAttribute('href')]);

/**
 * Reads the header tabs and which one is selected.
 *
 * @returns {(string | null)[][]} The text and `aria-selected` of each tab.
 */
const readTabs = (): (string | null)[][] =>
  screen.getAllByRole('tab').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')]);

const submissionsSelected = [
  ['Submissions', 'true'],
  ['Subseries', 'false']
];
const subseriesSelected = [
  ['Submissions', 'false'],
  ['Subseries', 'true']
];

describe('AdminSeriesPage', () => {
  const getAdminSeries = vi.fn();
  const getAdminSeriesSubmissions = vi.fn();
  const getAdminSubseriesList = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getAdminSeries.mockImplementation(async (seriesId: number) => {
      const series = allSeries.find((item) => item.series_id === seriesId);
      if (!series) {
        throw Object.assign(new Error('Series not found'), { status: 404 });
      }
      return { series };
    });
    getAdminSeriesSubmissions.mockResolvedValue({ submissions: [], pagination: emptyPage });
    getAdminSubseriesList.mockResolvedValue({
      series: [
        {
          series_id: 2,
          name: '2025',
          description: null,
          contributor_id: 4,
          contributor_name: 'SIMS',
          subseries_count: 1,
          submission_count: 0
        }
      ],
      pagination: { ...emptyPage, total: 1 }
    });
    (useApi as Mock).mockReturnValue({
      series: { getAdminSeries, getAdminSeriesSubmissions, getAdminSubseriesList }
    });
    (useDialogContext as Mock).mockReturnValue({
      setOkDialog: vi.fn(),
      setYesNoDialog: vi.fn(),
      setSnackbar: vi.fn()
    });
  });

  it.each(['abc', '0', '-1', '1.5', '2147483648'])(
    'shows the not-found page for the id %s without a request',
    async (seriesId) => {
      renderPage(`/admin/series/${seriesId}`);

      expect(await screen.findByText('Not found')).toBeVisible();
      expect(getAdminSeries).toHaveBeenCalledTimes(0);
    }
  );

  it('shows the not-found page for a series the API does not find, and loads neither tab', async () => {
    renderPage('/admin/series/99');

    expect(await screen.findByText('Not found')).toBeVisible();
    expect(getAdminSeries).toHaveBeenCalledTimes(1);
    expect(getAdminSeriesSubmissions).toHaveBeenCalledTimes(0);
    expect(getAdminSubseriesList).toHaveBeenCalledTimes(0);
  });

  it('shows the whole chain of a series three levels deep, each ancestor linking to its own page', async () => {
    renderPage('/admin/series/3');
    await screen.findByRole('heading', { level: 1, name: 'Calving' });

    expect(readBreadcrumbLinks()).toEqual([
      ['Administration', '/admin'],
      ['Series', '/admin/series'],
      ['Moose Monitoring', '/admin/series/1'],
      ['2025', '/admin/series/2']
    ]);
    const breadcrumbs = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(within(breadcrumbs).getByText('Calving')).toHaveAttribute('aria-current', 'page');
  });

  it('shows Administration and Series above a root series', async () => {
    renderPage('/admin/series/1');
    await screen.findByRole('heading', { level: 1, name: 'Moose Monitoring' });

    expect(readBreadcrumbLinks()).toEqual([
      ['Administration', '/admin'],
      ['Series', '/admin/series']
    ]);
    const breadcrumbs = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(within(breadcrumbs).getByText('Moose Monitoring')).toHaveAttribute('aria-current', 'page');
  });

  it.each(['/admin/series/3', '/admin/series/3?tab=unknown'])(
    'selects the Submissions tab at %s and loads it alone',
    async (location) => {
      renderPage(location);
      await screen.findByText('No submissions');

      expect(readTabs()).toEqual(submissionsSelected);
      expect(getAdminSeriesSubmissions).toHaveBeenCalledTimes(1);
      expect(getAdminSubseriesList).toHaveBeenCalledTimes(0);
    }
  );

  it('opens on the tab named in the URL and loads it alone', async () => {
    renderPage('/admin/series/1?tab=subseries');
    await screen.findByRole('gridcell', { name: '2025' });

    expect(readTabs()).toEqual(subseriesSelected);
    expect(getAdminSubseriesList).toHaveBeenCalledTimes(1);
    expect(getAdminSeriesSubmissions).toHaveBeenCalledTimes(0);
  });

  it('writes the selected tab to the URL beside the other parameters', async () => {
    renderPage('/admin/series/1?from=list');
    await screen.findByText('No submissions');

    fireEvent.click(screen.getByRole('tab', { name: 'Subseries' }));

    await waitFor(() => expect(readTabs()).toEqual(subseriesSelected));
    expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/1?from=list&tab=subseries');
  });

  it('returns to the previous tab one history step back', async () => {
    renderPage('/admin/series/1');
    await screen.findByText('No submissions');
    fireEvent.click(screen.getByRole('tab', { name: 'Subseries' }));
    await waitFor(() => expect(readTabs()).toEqual(subseriesSelected));
    expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/1?tab=subseries');

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => expect(readTabs()).toEqual(submissionsSelected));
    expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/1');
  });

  it('opens a subseries on its Submissions tab, under its own header', async () => {
    renderPage('/admin/series/1?tab=subseries');

    fireEvent.click(await screen.findByRole('gridcell', { name: '2025' }));

    expect(await screen.findByRole('heading', { level: 1, name: '2025' })).toBeVisible();
    expect(screen.getByTestId('current-location').textContent).toBe('/admin/series/2');
    expect(readTabs()).toEqual(submissionsSelected);
  });
});
