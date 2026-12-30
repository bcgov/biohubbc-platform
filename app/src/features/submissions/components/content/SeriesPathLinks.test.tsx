import { ISeriesPathItem } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from 'test-helpers/test-utils';
import { buildAdminSeriesPath } from 'utils/routes';
import { formatSeriesPath } from 'utils/series';
import { SeriesPathLinks } from './SeriesPathLinks';

const path: ISeriesPathItem[] = [
  { series_id: 1, name: 'Moose Monitoring' },
  { series_id: 2, name: '2025' }
];

/**
 * Renders a series path linked to the administrative series pages.
 *
 * @param {ISeriesPathItem[]} items The path.
 * @returns The RTL render result.
 */
const renderPath = (items: ISeriesPathItem[]) =>
  render(
    <MemoryRouter>
      <SeriesPathLinks path={items} buildPath={buildAdminSeriesPath} />
    </MemoryRouter>
  );

describe('SeriesPathLinks', () => {
  it('links each series of the path to its page, in path order', () => {
    renderPath(path);

    expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Moose Monitoring', '/admin/series/1'],
      ['2025', '/admin/series/2']
    ]);
  });

  it('reads as the path text', () => {
    const { container } = renderPath(path);

    expect(container.textContent).toBe('Moose Monitoring / 2025');
    expect(container.textContent).toBe(formatSeriesPath(path));
  });

  it('shows a root series as one link', () => {
    const { container } = renderPath(path.slice(0, 1));

    expect(container.textContent).toBe('Moose Monitoring');
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });
});
