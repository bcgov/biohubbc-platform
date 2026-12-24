import { GridColDef } from '@mui/x-data-grid';
import { render, screen } from 'test-helpers/test-utils';
import { ServerPaginatedDataGrid } from './ServerPaginatedDataGrid';

interface ITestRow {
  id: number;
  name: string;
}

const columns: GridColDef<ITestRow>[] = [{ field: 'name', headerName: 'Name', flex: 1 }];

/**
 * Renders the grid over the given rows.
 *
 * @param {ITestRow[]} rows The rows of the current page.
 * @param {boolean} [loading] Whether the first page is still loading.
 * @returns The RTL render result.
 */
const renderGrid = (rows: ITestRow[], loading?: boolean) =>
  render(
    <ServerPaginatedDataGrid<ITestRow>
      dataTestId="test-table"
      rows={rows}
      columns={columns}
      getRowId={(row) => row.id}
      noRowsMessage="No rows"
      rowCount={rows.length}
      loading={loading}
      paginationModel={{ page: 0, pageSize: 10 }}
      setPaginationModel={vi.fn()}
      sortModel={[{ field: 'name', sort: 'asc' }]}
      setSortModel={vi.fn()}
    />
  );

/**
 * Reads the texts of the grid's overlay: the skeleton rows' cells while loading, or the no-rows message.
 *
 * @param {HTMLElement} container The rendered container.
 * @returns {{ skeletonCount: number; message: string | null }} What the overlay shows.
 */
const readOverlay = (container: HTMLElement) => ({
  skeletonCount: container.querySelectorAll('.MuiSkeleton-root').length,
  message: screen.queryByText('No rows')?.textContent ?? null
});

describe('ServerPaginatedDataGrid', () => {
  it('shows skeleton rows in place of the no-rows message while the first page loads', () => {
    const { container } = renderGrid([], true);

    // Three skeleton rows of eight cells each.
    expect(readOverlay(container)).toEqual({ skeletonCount: 24, message: null });
  });

  it('shows the no-rows message once an empty page has loaded', () => {
    const { container } = renderGrid([], false);

    expect(readOverlay(container)).toEqual({ skeletonCount: 0, message: 'No rows' });
  });

  it('shows the rows of a loaded page', async () => {
    const { container } = renderGrid([{ id: 1, name: 'Moose' }]);

    expect(await screen.findByText('Moose')).toBeVisible();
    expect(readOverlay(container)).toEqual({ skeletonCount: 0, message: null });
  });
});
