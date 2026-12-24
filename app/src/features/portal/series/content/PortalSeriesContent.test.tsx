import { IPortalSeriesListItem } from 'interfaces/useSeriesApi.interface';
import { ComponentProps } from 'react';
import { fireEvent, render, screen, within } from 'test-helpers/test-utils';
import { PortalSeriesContent } from './PortalSeriesContent';

const rows: IPortalSeriesListItem[] = [
  {
    series_id: 7,
    name: '2025',
    contributor_name: 'SIMS',
    create_date: '2026-10-05',
    path: [
      { series_id: 1, name: 'Moose' },
      { series_id: 7, name: '2025' }
    ]
  },
  {
    series_id: 8,
    name: 'Wolf',
    contributor_name: 'WILD',
    create_date: '2026-11-12',
    path: [{ series_id: 8, name: 'Wolf' }]
  }
];

describe('PortalSeriesContent', () => {
  const onRowClick = vi.fn();
  const onSearch = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Renders the section with two loaded series, sorted by path.
   *
   * @param {Partial<ComponentProps<typeof PortalSeriesContent>>} [overrides] Props to replace.
   * @returns The RTL render result.
   */
  const renderContent = (overrides: Partial<ComponentProps<typeof PortalSeriesContent>> = {}) =>
    render(
      <PortalSeriesContent
        rows={rows}
        rowCount={2}
        isLoading={false}
        paginationModel={{ page: 0, pageSize: 10 }}
        setPaginationModel={vi.fn()}
        sortModel={[{ field: 'path', sort: 'asc' }]}
        setSortModel={vi.fn()}
        onRowClick={onRowClick}
        searchTerm=""
        onSearch={onSearch}
        {...overrides}
      />
    );

  it('shows each series with its path, contributor and created date, under a heading with the total', () => {
    renderContent();

    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Series (2)');
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Series',
      'Contributor',
      'Created'
    ]);
    expect(
      screen
        .getAllByRole('row')
        .slice(1)
        .map((row) =>
          within(row)
            .getAllByRole('gridcell')
            .map((cell) => cell.textContent)
        )
    ).toEqual([
      ['Moose / 2025', 'SIMS', 'Oct 5, 2026'],
      ['Wolf', 'WILD', 'Nov 12, 2026']
    ]);
  });

  it('reports the series of the row that is clicked', () => {
    renderContent();

    fireEvent.click(screen.getByText('Wolf'));

    expect(onRowClick.mock.calls).toEqual([[8]]);
  });

  it('reports the search text as it changes, up to the longest the API accepts', () => {
    renderContent();
    const searchField = screen.getByRole('textbox', { name: 'Search series' });

    fireEvent.change(searchField, { target: { value: 'moose' } });

    expect(onSearch.mock.calls).toEqual([['moose']]);
    expect(searchField).toHaveAttribute('maxlength', '200');
  });

  it('offers Create when it is given a create handler', () => {
    const onCreate = vi.fn();
    renderContent({ onCreate });

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('shows the search field alone in the section header when it is given no create handler', () => {
    renderContent();

    expect(screen.getByRole('textbox', { name: 'Search series' })).toBeVisible();
    expect(screen.queryByTestId('portal-series-add-button')).toBeNull();
  });

  it('says there are no series when none match', () => {
    renderContent({ rows: [], rowCount: 0 });

    expect(screen.getByText('No series found.')).toBeVisible();
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Series (0)');
  });

  it('shows skeleton rows, and the heading without a total, until the first page arrives', () => {
    const { container } = renderContent({ rows: [], rowCount: 0, isLoading: true });

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Series');
    expect(screen.queryByText('No series found.')).toBeNull();
  });
});
