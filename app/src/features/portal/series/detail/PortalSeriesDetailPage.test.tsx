import { useState } from 'react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen } from 'test-helpers/test-utils';
import { PortalSeriesDetailPage } from './PortalSeriesDetailPage';

vi.mock('./PortalSeriesDetailContent', () => ({
  /** Stands in for the series content: the series it was given, and local state that a remount resets. */
  PortalSeriesDetailContent: ({ seriesId }: { seriesId: number }) => {
    const [isOpen, setIsOpen] = useState(false);
    return (
      <>
        <div data-testid="series-content">{`${typeof seriesId} ${seriesId} ${isOpen ? 'open' : 'closed'}`}</div>
        <button onClick={() => setIsOpen(true)}>Open</button>
      </>
    );
  }
}));

/**
 * Renders the page's route at a location, beside a link to series 9 and a stand-in for the not-found page.
 *
 * @param {string} seriesId The series id in the path.
 * @returns The RTL render result.
 */
const renderPage = (seriesId: string) =>
  render(
    <MemoryRouter initialEntries={[`/portal/series/${seriesId}`]}>
      <Link to="/portal/series/9">Series 9</Link>
      <Routes>
        <Route path="/portal/series/:seriesId" element={<PortalSeriesDetailPage />} />
        <Route path="/page-not-found" element={<div>Page Not Found</div>} />
      </Routes>
    </MemoryRouter>
  );

describe('PortalSeriesDetailPage', () => {
  it('shows the series named by the route', () => {
    renderPage('7');

    expect(screen.getByTestId('series-content').textContent).toBe('number 7 closed');
  });

  it.each(['abc', '0', '-1', '1.5', '2147483648'])(
    'shows the not-found page for the id %s without loading a series',
    async (seriesId) => {
      renderPage(seriesId);

      expect(await screen.findByText('Page Not Found')).toBeVisible();
      expect(screen.queryByTestId('series-content')).toBeNull();
    }
  );

  it('starts the next series with fresh state when the route changes', () => {
    renderPage('7');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByTestId('series-content').textContent).toBe('number 7 open');

    fireEvent.click(screen.getByRole('link', { name: 'Series 9' }));

    expect(screen.getByTestId('series-content').textContent).toBe('number 9 closed');
  });
});
