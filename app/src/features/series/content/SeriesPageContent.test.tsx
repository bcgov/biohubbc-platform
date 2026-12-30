import { DialogContextProvider } from 'contexts/dialogContext';
import { useApi } from 'hooks/useApi';
import { IPublicSeriesResponse } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createTestQueryClient } from 'test-helpers/query-client';
import { render, screen, waitFor, within } from 'test-helpers/test-utils';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { Mock } from 'vitest';
import { SeriesPageContent } from './SeriesPageContent';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('./SeriesFeaturesSection', () => ({
  /** Stands in for the features section: the series it was given. */
  SeriesFeaturesSection: ({ seriesId }: { seriesId: number }) => (
    <div data-testid="series-features">{`${typeof seriesId} ${seriesId}`}</div>
  )
}));

const publicSeries: IPublicSeriesResponse = {
  series: {
    series_id: 22,
    name: '2025',
    description: 'Flights in 2025',
    path: [
      { series_id: 1, name: 'Wildlife' },
      { series_id: 4, name: 'Moose Monitoring' },
      { series_id: 22, name: '2025' }
    ]
  },
  subseries: [{ series_id: 31, name: 'Spring', description: null }]
};

describe('SeriesPageContent', () => {
  const getPublicSeries = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getPublicSeries.mockResolvedValue(publicSeries);
    (useApi as Mock).mockReturnValue({ series: { getPublicSeries } });
  });

  /**
   * Renders the content of series 22 at its route, beside a stand-in for the not-found page.
   *
   * @param {ReturnType<typeof createTestQueryClient>} [queryClient] The client to cache the series in.
   * @returns The RTL render result.
   */
  const renderContent = (queryClient = createTestQueryClient()) =>
    render(
      <MemoryRouter initialEntries={['/series/22']}>
        <Routes>
          <Route path="/series/:seriesId" element={<SeriesPageContent seriesId={22} />} />
          <Route path="/page-not-found" element={<div>Page Not Found</div>} />
        </Routes>
      </MemoryRouter>,
      { wrapper: DialogContextProvider, queryClient }
    );

  it('requests the series once and caches it under its public key', async () => {
    const queryClient = createTestQueryClient();
    renderContent(queryClient);
    await screen.findByRole('heading', { level: 1 });

    expect(getPublicSeries.mock.calls).toEqual([[22, { signal: expect.any(AbortSignal) }]]);
    expect(queryClient.getQueryData(seriesQueryKeys.publicDetail(22))).toEqual(publicSeries);
  });

  it('shows a skeleton until the series arrives', async () => {
    let resolveSeries: (value: IPublicSeriesResponse) => void = () => {};
    getPublicSeries.mockReturnValue(
      new Promise<IPublicSeriesResponse>((resolve) => {
        resolveSeries = resolve;
      })
    );
    const { container } = renderContent();

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);

    resolveSeries(publicSeries);

    expect(await screen.findByRole('heading', { level: 1, name: '2025' })).toBeVisible();
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);
  });

  it('titles the page with the series name over its description', async () => {
    renderContent();

    const title = await screen.findByRole('heading', { level: 1, name: '2025' });
    const description = screen.getByText('Flights in 2025');

    expect(description).toBeVisible();
    expect(title.compareDocumentPosition(description)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('leads the breadcrumbs from Search through each ancestor to the series, linking all but the series', async () => {
    renderContent();
    const breadcrumbs = within(await screen.findByRole('navigation', { name: 'breadcrumb' }));

    expect(breadcrumbs.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Search',
      'Wildlife',
      'Moose Monitoring',
      '2025'
    ]);
    expect(breadcrumbs.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Search', '/search'],
      ['Wildlife', '/series/1'],
      ['Moose Monitoring', '/series/4']
    ]);
    expect(breadcrumbs.getByText('2025')).toHaveAttribute('aria-current', 'page');
  });

  it('lists the public subseries, and the features of the series', async () => {
    renderContent();

    expect(await screen.findByRole('heading', { level: 2, name: 'Subseries' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Spring' })).toHaveAttribute('href', '/series/31');
    expect(screen.getByTestId('series-features').textContent).toBe('number 22');
  });

  it('leaves the Subseries section out when the series has no public subseries', async () => {
    getPublicSeries.mockResolvedValue({ ...publicSeries, subseries: [] });
    renderContent();

    expect(await screen.findByTestId('series-features')).toBeVisible();
    expect(screen.queryAllByRole('heading').map((heading) => heading.textContent)).toEqual(['2025']);
  });

  it('shows the not-found page, without an error dialog, when the API answers 404', async () => {
    getPublicSeries.mockRejectedValue({ status: 404, message: 'Series not found' });
    renderContent();

    expect(await screen.findByText('Page Not Found')).toBeVisible();
    expect(screen.queryAllByRole('dialog')).toEqual([]);
  });

  it('leaves the page for the not-found page when the series stops being public', async () => {
    const queryClient = createTestQueryClient();
    renderContent(queryClient);
    await screen.findByRole('heading', { level: 1, name: '2025' });

    getPublicSeries.mockRejectedValue({ status: 404, message: 'Series not found' });
    void queryClient.invalidateQueries({ queryKey: seriesQueryKeys.publicDetail(22) });

    expect(await screen.findByText('Page Not Found')).toBeVisible();
  });

  it('shows a series that is public again after a cached 404', async () => {
    const queryClient = createTestQueryClient();
    const firstVisit = renderContent(queryClient);
    await screen.findByRole('heading', { level: 1, name: '2025' });
    getPublicSeries.mockRejectedValueOnce({ status: 404, message: 'Series not found' });
    void queryClient.invalidateQueries({ queryKey: seriesQueryKeys.publicDetail(22) });
    await screen.findByText('Page Not Found');
    firstVisit.unmount();

    const { container } = renderContent(queryClient);

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    expect(await screen.findByRole('heading', { level: 1, name: '2025' })).toBeVisible();
    expect(screen.queryAllByRole('dialog')).toEqual([]);
  });

  it('reports any other failure in a dialog', async () => {
    getPublicSeries.mockRejectedValue({ status: 500, message: 'Database unavailable' });
    renderContent();

    await waitFor(() => expect(screen.getByText('Failed to load series')).toBeVisible());
    expect(screen.getByText('Database unavailable')).toBeVisible();
  });
});
