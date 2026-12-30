import { DialogContextProvider } from 'contexts/dialogContext';
import { useApi } from 'hooks/useApi';
import { IPublicSeriesResponse } from 'interfaces/useSeriesApi.interface';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { SeriesPage } from './SeriesPage';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('./content/SeriesFeaturesSection', () => ({
  /** Stands in for the features section: the series it was given, and local state that a remount resets. */
  SeriesFeaturesSection: ({ seriesId }: { seriesId: number }) => {
    const [isOpen, setIsOpen] = useState(false);
    return (
      <>
        <div data-testid="series-features">{`${seriesId} ${isOpen ? 'open' : 'closed'}`}</div>
        <button onClick={() => setIsOpen(true)}>Open</button>
      </>
    );
  }
}));

const yearSeries: IPublicSeriesResponse = {
  series: {
    series_id: 22,
    name: '2025',
    description: null,
    path: [
      { series_id: 4, name: 'Moose Monitoring' },
      { series_id: 22, name: '2025' }
    ]
  },
  subseries: [{ series_id: 31, name: 'Spring', description: null }]
};

const springSeries: IPublicSeriesResponse = {
  series: {
    series_id: 31,
    name: 'Spring',
    description: null,
    path: [...yearSeries.series.path, { series_id: 31, name: 'Spring' }]
  },
  subseries: []
};

/**
 * Renders the page's route for a series id, beside a stand-in for the not-found page.
 *
 * @param {string} seriesId The series id in the path.
 * @returns The RTL render result.
 */
const renderPage = (seriesId: string) =>
  render(
    <MemoryRouter initialEntries={[`/series/${seriesId}`]}>
      <Routes>
        <Route path="/series/:seriesId" element={<SeriesPage />} />
        <Route path="/page-not-found" element={<div>Page Not Found</div>} />
      </Routes>
    </MemoryRouter>,
    { wrapper: DialogContextProvider }
  );

/**
 * Reads the text of each breadcrumb.
 *
 * @returns {(string | null)[]} The breadcrumbs, outermost first.
 */
const readBreadcrumbs = () =>
  within(screen.getByRole('navigation', { name: 'breadcrumb' }))
    .getAllByRole('listitem')
    .map((item) => item.textContent);

describe('SeriesPage', () => {
  const getPublicSeries = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getPublicSeries.mockImplementation((seriesId: number) => {
      const found = [yearSeries, springSeries].find(({ series }) => series.series_id === seriesId);
      return found ? Promise.resolve(found) : Promise.reject({ status: 404, message: 'Series not found' });
    });
    (useApi as Mock).mockReturnValue({ series: { getPublicSeries } });
  });

  it('shows the series named by the route', async () => {
    renderPage('22');

    expect(await screen.findByRole('heading', { level: 1, name: '2025' })).toBeVisible();
    expect(getPublicSeries.mock.calls).toEqual([[22, { signal: expect.any(AbortSignal) }]]);
    expect(readBreadcrumbs()).toEqual(['Search', 'Moose Monitoring', '2025']);
  });

  it.each(['abc', '0', '-1', '1.5', '2147483648'])(
    'shows the not-found page for the id %s without asking the API',
    async (seriesId) => {
      renderPage(seriesId);

      expect(await screen.findByText('Page Not Found')).toBeVisible();
      expect(getPublicSeries).toHaveBeenCalledTimes(0);
    }
  );

  it('shows the not-found page for a series the API does not find', async () => {
    renderPage('999');

    expect(await screen.findByText('Page Not Found')).toBeVisible();
    expect(getPublicSeries).toHaveBeenCalledTimes(1);
  });

  it("opens a subseries' own page, with fresh state, when its link is followed", async () => {
    renderPage('22');
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(screen.getByTestId('series-features').textContent).toBe('22 open');

    fireEvent.click(screen.getByRole('link', { name: 'Spring' }));

    expect(await screen.findByRole('heading', { level: 1, name: 'Spring' })).toBeVisible();
    expect(screen.getByTestId('series-features').textContent).toBe('31 closed');
    expect(readBreadcrumbs()).toEqual(['Search', 'Moose Monitoring', '2025', 'Spring']);
    expect(screen.queryAllByRole('heading', { name: 'Subseries' })).toEqual([]);
    expect(getPublicSeries.mock.calls.map(([seriesId]) => seriesId)).toEqual([22, 31]);
  });
});
