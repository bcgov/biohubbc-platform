import { QueryClient } from '@tanstack/react-query';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { ISeriesDetail, ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { createTestQueryClient } from 'test-helpers/query-client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { AdminSeriesPageContent } from './AdminSeriesPageContent';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));
vi.mock('./AdminSeriesSubmissionsContent', () => ({
  AdminSeriesSubmissionsContent: ({ seriesId }: { seriesId: number }) => (
    <div data-testid="submissions-content">{seriesId}</div>
  )
}));
vi.mock('./AdminSeriesSubseriesContent', () => ({
  AdminSeriesSubseriesContent: ({ series }: { series: ISeriesDetail }) => (
    <div data-testid="subseries-content">{series.name}</div>
  )
}));

const response: ISeriesDetailResponse = {
  series: {
    series_id: 3,
    parent_series_id: 2,
    contributor_id: 4,
    contributor_name: 'SIMS',
    name: 'Calving',
    description: 'Calving surveys',
    depth: 3,
    can_have_subseries: false,
    path: [
      { series_id: 1, name: 'Moose Monitoring' },
      { series_id: 2, name: '2025' },
      { series_id: 3, name: 'Calving' }
    ]
  }
};

describe('AdminSeriesPageContent', () => {
  const getAdminSeries = vi.fn();
  const setOkDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getAdminSeries.mockResolvedValue(response);
    (useApi as Mock).mockReturnValue({ series: { getAdminSeries } });
    (useDialogContext as Mock).mockReturnValue({ setOkDialog });
  });

  /**
   * Renders the content of series 3 at its page's path, beside stand-ins for the pages it redirects to.
   *
   * @param {string} [search] The query string of the page.
   * @param {QueryClient} [queryClient] The client to cache the series in.
   * @returns The RTL render result.
   */
  const renderContent = (search = '', queryClient?: QueryClient) =>
    render(
      <MemoryRouter initialEntries={[`/admin/series/3${search}`]}>
        <Routes>
          <Route path="/admin/series/:seriesId" element={<AdminSeriesPageContent seriesId={3} />} />
          <Route path="/forbidden" element={<div>Forbidden</div>} />
          <Route path="/page-not-found" element={<div>Not found</div>} />
        </Routes>
      </MemoryRouter>,
      { queryClient }
    );

  /**
   * Reads which tab contents are mounted, and what each was given.
   *
   * @returns The text of each mounted tab content.
   */
  const readTabContents = () => ({
    submissions: screen.queryAllByTestId('submissions-content').map((content) => content.textContent),
    subseries: screen.queryAllByTestId('subseries-content').map((content) => content.textContent)
  });

  it('shows header and table skeletons in place of the series and its tabs until the series loads', async () => {
    let resolveSeries: (value: ISeriesDetailResponse) => void = () => {};
    getAdminSeries.mockReturnValue(
      new Promise<ISeriesDetailResponse>((resolve) => {
        resolveSeries = resolve;
      })
    );
    renderContent();

    expect(screen.getByTestId('series-title-skeleton')).toBeVisible();
    expect(screen.getByTestId('series-content-skeleton')).toBeVisible();
    expect(readTabContents()).toEqual({ submissions: [], subseries: [] });
    expect(getAdminSeries.mock.calls).toEqual([[3, { signal: expect.any(AbortSignal) }]]);

    resolveSeries(response);

    expect(await screen.findByRole('heading', { level: 1, name: 'Calving' })).toBeVisible();
    expect(screen.queryAllByTestId('series-title-skeleton')).toHaveLength(0);
    expect(screen.queryAllByTestId('series-content-skeleton')).toHaveLength(0);
    expect(readTabContents()).toEqual({ submissions: ['3'], subseries: [] });
  });

  it('shows the series name as the heading, with its contributor and description underneath', async () => {
    renderContent();

    expect(await screen.findByRole('heading', { level: 1, name: 'Calving' })).toBeVisible();
    expect(screen.getByText('SIMS')).toBeVisible();
    expect(screen.getByText('Calving surveys')).toBeVisible();
  });

  it('marks the series as the current page in its breadcrumbs', async () => {
    renderContent();
    await screen.findByRole('heading', { level: 1, name: 'Calving' });

    const breadcrumbs = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(within(breadcrumbs).getByText('Calving')).toHaveAttribute('aria-current', 'page');
    expect(within(breadcrumbs).getByText('2025')).not.toHaveAttribute('aria-current');
  });

  it('mounts the content of the selected tab alone, and hands the series to the Subseries tab', async () => {
    renderContent('?tab=subseries');

    expect(await screen.findByTestId('subseries-content')).toBeVisible();
    expect(readTabContents()).toEqual({ submissions: [], subseries: ['Calving'] });
  });

  it.each([
    [404, 'Series not found', 'Not found'],
    [403, 'Access denied', 'Forbidden']
  ])('leads a %s to the matching page without an error dialog', async (status, message, destination) => {
    getAdminSeries.mockRejectedValue(Object.assign(new Error(message), { status }));
    renderContent();

    expect(await screen.findByText(destination)).toBeVisible();
    expect(setOkDialog).toHaveBeenCalledTimes(0);
  });

  it.each([
    [404, 'Series not found', 'Not found'],
    [403, 'Access denied', 'Forbidden']
  ])('shows a series that is readable again after a cached %s', async (status, message, destination) => {
    const queryClient = createTestQueryClient();
    const firstVisit = renderContent('', queryClient);
    await screen.findByRole('heading', { level: 1, name: 'Calving' });
    getAdminSeries.mockRejectedValueOnce(Object.assign(new Error(message), { status }));
    void queryClient.invalidateQueries();
    await screen.findByText(destination);
    firstVisit.unmount();

    renderContent('', queryClient);

    expect(screen.getByTestId('series-title-skeleton')).toBeVisible();
    expect(await screen.findByRole('heading', { level: 1, name: 'Calving' })).toBeVisible();
    expect(setOkDialog).toHaveBeenCalledTimes(0);
  });

  it('reports any other failure in the shared dialog, under a general title', async () => {
    getAdminSeries.mockRejectedValue(Object.assign(new Error('Request failed'), { status: 500 }));
    renderContent();

    await waitFor(() =>
      expect(setOkDialog.mock.calls.map(([dialog]) => [dialog.dialogTitle, dialog.dialogText])).toEqual([
        ['Failed to load series', 'Request failed']
      ])
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Series' })).toBeVisible();
  });
});
