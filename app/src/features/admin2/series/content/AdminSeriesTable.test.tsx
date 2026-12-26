import { IServerPaginatedGridState } from 'hooks/useServerPaginatedGridState';
import { ISeriesListItem } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen, within } from 'test-helpers/test-utils';
import { AdminSeriesTable } from './AdminSeriesTable';

const moose: ISeriesListItem = {
  series_id: 7,
  name: 'Moose',
  description: 'Moose surveys',
  contributor_id: 3,
  contributor_name: 'SIMS',
  subseries_count: 2,
  submission_count: 5
};
const elk: ISeriesListItem = {
  series_id: 8,
  name: 'Elk',
  description: null,
  contributor_id: 4,
  contributor_name: 'MOE',
  subseries_count: 0,
  submission_count: 12
};

/**
 * Shows the current path, so a test can read where a row click led.
 *
 * @returns {JSX.Element} The current path.
 */
const CurrentPath = () => <div data-testid="current-path">{useLocation().pathname}</div>;

describe('AdminSeriesTable', () => {
  const handlePaginationChange = vi.fn();
  const handleSortChange = vi.fn();
  const grid: IServerPaginatedGridState = {
    paginationModel: { page: 0, pageSize: 10 },
    handlePaginationChange,
    sortModel: [{ field: 'name', sort: 'asc' }],
    handleSortChange,
    searchTerm: '',
    debouncedSearchTerm: '',
    handleSearch: vi.fn(),
    apiPagination: { page: 1, limit: 10, sort: 'name', order: 'asc' }
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Renders the table at the administrative series page's path.
   *
   * @param {ISeriesListItem[]} rows The page of series.
   * @param {boolean} [loading] Whether the first page is still loading.
   * @returns The RTL render result.
   */
  const renderTable = (rows: ISeriesListItem[], loading = false) =>
    render(
      <MemoryRouter initialEntries={['/admin/series']}>
        <AdminSeriesTable dataTestId="series-table" rows={rows} rowCount={rows.length} loading={loading} grid={grid} />
        <Routes>
          <Route path="*" element={<CurrentPath />} />
        </Routes>
      </MemoryRouter>
    );

  it("shows each series' name, contributor, and counts of subseries and submissions under their column headers", async () => {
    renderTable([moose, elk]);

    await screen.findByText('Moose');
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Name',
      'Contributor',
      'Subseries',
      'Submissions'
    ]);
    const rows = screen.getAllByRole('row').slice(1);
    expect(
      rows.map((row) =>
        within(row)
          .getAllByRole('gridcell')
          .map((cell) => cell.textContent)
      )
    ).toEqual([
      ['Moose', 'SIMS', '2', '5'],
      ['Elk', 'MOE', '0', '12']
    ]);
  });

  it.each([
    ['Name', [{ field: 'name', sort: 'desc' }]],
    ['Contributor', [{ field: 'contributor_name', sort: 'asc' }]],
    ['Subseries', [{ field: 'subseries_count', sort: 'asc' }]],
    ['Submissions', [{ field: 'submission_count', sort: 'asc' }]]
  ])('asks for a sort by the %s column when its header is clicked', async (headerName, sortModel) => {
    renderTable([moose, elk]);
    await screen.findByText('Moose');

    fireEvent.click(screen.getByRole('columnheader', { name: headerName }));

    expect(handleSortChange.mock.calls.map(([model]) => model)).toEqual([sortModel]);
  });

  it("opens a series' page from its row", async () => {
    renderTable([moose, elk]);

    fireEvent.click(await screen.findByText('Elk'));

    expect(screen.getByTestId('current-path').textContent).toBe('/admin/series/8');
  });

  it('shows skeleton rows while the first page loads, and says there are no series once an empty page has loaded', () => {
    const { container, rerender } = renderTable([], true);

    // Three skeleton rows of eight cells each, in place of the no-rows message.
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(24);
    expect(screen.queryAllByText('No series')).toHaveLength(0);

    rerender(
      <MemoryRouter initialEntries={['/admin/series']}>
        <AdminSeriesTable dataTestId="series-table" rows={[]} rowCount={0} loading={false} grid={grid} />
      </MemoryRouter>
    );

    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);
    expect(screen.getByText('No series')).toBeVisible();
  });
});
