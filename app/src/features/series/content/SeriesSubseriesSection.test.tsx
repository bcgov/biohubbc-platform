import { MemoryRouter } from 'react-router-dom';
import { render, screen } from 'test-helpers/test-utils';
import { SeriesSubseriesSection } from './SeriesSubseriesSection';

describe('SeriesSubseriesSection', () => {
  it('lists each subseries as a link to its public page over its description, in the order given', () => {
    render(
      <MemoryRouter>
        <SeriesSubseriesSection
          subseries={[
            { series_id: 22, name: '2024', description: 'Flights in 2024' },
            { series_id: 21, name: '2025', description: null }
          ]}
        />
      </MemoryRouter>
    );

    expect(screen.getByRole('heading', { level: 2, name: 'Subseries' })).toBeVisible();
    expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['2024', '/series/22'],
      ['2025', '/series/21']
    ]);
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['2024Flights in 2024', '2025']);
  });

  it('renders nothing for a series with no public subseries', () => {
    const { container } = render(
      <MemoryRouter>
        <SeriesSubseriesSection subseries={[]} />
      </MemoryRouter>
    );

    expect(container).toBeEmptyDOMElement();
  });
});
