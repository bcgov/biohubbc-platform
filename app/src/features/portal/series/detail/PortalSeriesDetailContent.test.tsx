import { QueryClient } from '@tanstack/react-query';
import { useApi } from 'hooks/useApi';
import { useDialogContext } from 'hooks/useContext';
import { IPortalSeriesResponse, ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { createTestQueryClient } from 'test-helpers/query-client';
import { fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { PortalSeriesDetailPage } from './PortalSeriesDetailPage';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));
vi.mock('hooks/useContext', () => ({ useDialogContext: vi.fn() }));

const signal = { signal: expect.any(AbortSignal) };

/** A series three levels deep, under a root series the user is not on the team of. */
const deepSeries: IPortalSeriesResponse = {
  series: {
    series_id: 7,
    contributor_id: 3,
    contributor_name: 'SIMS',
    name: '2025',
    description: 'Annual aerial survey',
    depth: 3,
    can_have_subseries: false,
    path: [
      { series_id: 1, name: 'Wildlife', is_accessible: false },
      { series_id: 3, name: 'Moose Monitoring', is_accessible: true },
      { series_id: 7, name: '2025', is_accessible: true }
    ]
  },
  subseries: [],
  submissions: []
};

/** A series that can have subseries, with two of them and a submission. */
const openSeries: IPortalSeriesResponse = {
  series: {
    series_id: 3,
    contributor_id: 3,
    contributor_name: 'SIMS',
    name: 'Moose Monitoring',
    description: null,
    depth: 2,
    can_have_subseries: true,
    path: [
      { series_id: 1, name: 'Wildlife', is_accessible: false },
      { series_id: 3, name: 'Moose Monitoring', is_accessible: true }
    ]
  },
  subseries: [
    { series_id: 7, name: '2025', description: 'Annual aerial survey' },
    { series_id: 10, name: 'South', description: null }
  ],
  submissions: [
    {
      submission_id: 41,
      name: 'Moose 2025 flight 1',
      submitted_timestamp: '2026-10-05T15:30:00',
      upload_count: 2
    }
  ]
};

const createdSeries: ISeriesDetailResponse = {
  series: {
    series_id: 31,
    parent_series_id: 3,
    contributor_id: 3,
    contributor_name: 'SIMS',
    name: 'North',
    description: null,
    depth: 3,
    can_have_subseries: false,
    path: [
      { series_id: 1, name: 'Wildlife' },
      { series_id: 3, name: 'Moose Monitoring' },
      { series_id: 31, name: 'North' }
    ]
  }
};

/** The Portal page of the series the create returns. */
const createdSeriesPage: IPortalSeriesResponse = {
  series: { ...deepSeries.series, series_id: 31, name: 'North' },
  subseries: [],
  submissions: []
};

/**
 * Stands in for the submission page a submission row opens.
 *
 * @returns {JSX.Element} The current path.
 */
const SubmissionRoute = () => <div data-testid="submission-page">{useLocation().pathname}</div>;

/**
 * Reads a grid's column headers and the text of each of its rows.
 *
 * @param {number} index The grid's position on the page: 0 for the subseries, 1 for the submissions.
 * @returns The header texts and the cell texts of each row.
 */
const readGrid = (index: number) => {
  const grid = within(screen.getAllByRole('grid')[index]);
  return {
    headers: grid.getAllByRole('columnheader').map((header) => header.textContent),
    rows: grid
      .getAllByRole('row')
      .slice(1)
      .map((row) =>
        within(row)
          .getAllByRole('gridcell')
          .map((cell) => cell.textContent)
      )
  };
};

describe('PortalSeriesDetailContent', () => {
  const getSeries = vi.fn();
  const createSeries = vi.fn();
  const listContributorSubmitters = vi.fn();
  const listMyContributors = vi.fn();
  const setOkDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getSeries.mockImplementation(async (seriesId: number) => {
      const pages = [openSeries, deepSeries, createdSeriesPage];
      const page = pages.find(({ series }) => series.series_id === seriesId);
      if (!page) {
        throw Object.assign(new Error('Series not found'), { status: 404 });
      }
      return page;
    });
    listContributorSubmitters.mockResolvedValue({ submitters: [] });
    listMyContributors.mockResolvedValue({ contributors: [{ contributor_id: 3, client_id: 'SIMS' }] });
    (useApi as Mock).mockReturnValue({
      series: { getSeries, createSeries },
      contributors: { listContributorSubmitters, listMyContributors }
    });
    (useDialogContext as Mock).mockReturnValue({ setOkDialog });
  });

  /**
   * Renders the page of a series at its route, beside stand-ins for the pages it leads to.
   *
   * @param {number} seriesId The series to open.
   * @param {QueryClient} [queryClient] The client to cache the series in.
   * @returns The RTL render result.
   */
  const renderSeries = (seriesId: number, queryClient?: QueryClient) =>
    render(
      <MemoryRouter initialEntries={[`/portal/series/${seriesId}`]}>
        <Routes>
          <Route path="/portal/series/:seriesId" element={<PortalSeriesDetailPage />} />
          <Route path="/portal/submission/:submissionId" element={<SubmissionRoute />} />
          <Route path="/forbidden" element={<div>Forbidden</div>} />
          <Route path="/page-not-found" element={<div>Page Not Found</div>} />
        </Routes>
      </MemoryRouter>,
      { queryClient }
    );

  it('shows a skeleton until the series arrives', async () => {
    let resolveSeries: (value: IPortalSeriesResponse) => void = () => {};
    getSeries.mockReturnValue(
      new Promise<IPortalSeriesResponse>((resolve) => {
        resolveSeries = resolve;
      })
    );
    const { container } = renderSeries(7);

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    expect(getSeries.mock.calls).toEqual([[7, signal]]);

    resolveSeries(deepSeries);

    expect(await screen.findByRole('heading', { level: 1, name: '2025' })).toBeVisible();
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);
  });

  it('shows the chain in the breadcrumbs, with links only to what the user can open', async () => {
    renderSeries(7);
    const breadcrumbs = within(await screen.findByRole('navigation', { name: 'breadcrumb' }));

    expect(breadcrumbs.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Portal',
      'Series',
      'Wildlife',
      'Moose Monitoring',
      '2025'
    ]);
    expect(breadcrumbs.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Portal', '/portal'],
      ['Series', '/portal/series'],
      ['Moose Monitoring', '/portal/series/3']
    ]);
    expect(breadcrumbs.getByText('2025')).toHaveAttribute('aria-current', 'page');
  });

  it('shows the description', async () => {
    renderSeries(7);

    expect(await screen.findByText('Annual aerial survey')).toBeVisible();
  });

  it('lists the subseries by name and description, and opens the one that is clicked', async () => {
    renderSeries(3);
    await screen.findByRole('heading', { level: 1, name: 'Moose Monitoring' });

    expect(readGrid(0)).toEqual({
      headers: ['Name', 'Description'],
      rows: [
        ['2025', 'Annual aerial survey'],
        ['South', '']
      ]
    });

    fireEvent.click(screen.getByRole('gridcell', { name: '2025' }));

    expect(await screen.findByRole('heading', { level: 1, name: '2025' })).toBeVisible();
    expect(getSeries).toHaveBeenLastCalledWith(7, signal);
  });

  it('lists the submissions with id, name, submitted date and upload count, and opens the one that is clicked', async () => {
    renderSeries(3);
    await screen.findByRole('heading', { level: 1, name: 'Moose Monitoring' });

    expect(readGrid(1)).toEqual({
      headers: ['ID', 'Name', 'Submitted', 'Uploads'],
      rows: [['41', 'Moose 2025 flight 1', 'Oct 5, 2026, 3:30 pm', '2']]
    });

    fireEvent.click(screen.getByRole('gridcell', { name: 'Moose 2025 flight 1' }));

    expect((await screen.findByTestId('submission-page')).textContent).toBe('/portal/submission/41');
  });

  it('says so when the user can open no subseries and no submissions', async () => {
    renderSeries(7);

    expect(await screen.findByText('No subseries found.')).toBeVisible();
    expect(screen.getByText('No submissions found.')).toBeVisible();
  });

  it.each([
    [403, 'Access Denied', 'Forbidden'],
    [404, 'Series not found', 'Page Not Found']
  ])('leads a %i to the matching page without an error dialog', async (status, message, destination) => {
    getSeries.mockRejectedValue(Object.assign(new Error(message), { status }));
    renderSeries(7);

    expect(await screen.findByText(destination)).toBeVisible();
    expect(setOkDialog).toHaveBeenCalledTimes(0);
  });

  it.each([
    [403, 'Access Denied', 'Forbidden'],
    [404, 'Series not found', 'Page Not Found']
  ])('shows a series the user can open again after a cached %i', async (status, message, destination) => {
    const queryClient = createTestQueryClient();
    const firstVisit = renderSeries(7, queryClient);
    await screen.findByRole('heading', { level: 1, name: '2025' });
    getSeries.mockRejectedValueOnce(Object.assign(new Error(message), { status }));
    void queryClient.invalidateQueries();
    await screen.findByText(destination);
    firstVisit.unmount();

    const { container } = renderSeries(7, queryClient);

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    expect(await screen.findByRole('heading', { level: 1, name: '2025' })).toBeVisible();
    expect(setOkDialog).toHaveBeenCalledTimes(0);
  });

  it('reports any other failure in the shared dialog', async () => {
    getSeries.mockRejectedValue(Object.assign(new Error('Request failed'), { status: 500 }));
    renderSeries(7);

    await waitFor(() =>
      expect(setOkDialog.mock.calls.map(([dialog]) => [dialog.dialogTitle, dialog.dialogText])).toEqual([
        ['Failed to load series', 'Request failed']
      ])
    );
  });

  it('shows the subseries section without a Create action on a series three levels deep', async () => {
    renderSeries(7);

    expect(await screen.findByRole('heading', { level: 2, name: 'Subseries' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  });

  it("offers no Create action to someone who is not a member of the series' contributor", async () => {
    listMyContributors.mockResolvedValue({ contributors: [{ contributor_id: 9, client_id: 'OTHER' }] });
    renderSeries(3);

    expect(await screen.findByRole('heading', { level: 2, name: 'Subseries' })).toBeVisible();
    await waitFor(() => expect(listMyContributors.mock.calls).toEqual([[signal]]));
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  });

  it("creates a subseries under the series with the series' contributor, and opens it", async () => {
    createSeries.mockResolvedValue(createdSeries);
    renderSeries(3);

    fireEvent.click(await screen.findByTestId('portal-series-subseries-add-button'));
    expect(await screen.findByRole('dialog', { name: 'Create Subseries' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: /Contributor/ })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: /Contributor/ })).toHaveValue('SIMS');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'North' } });
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    expect(await screen.findByRole('heading', { level: 1, name: 'North' })).toBeVisible();
    expect(createSeries.mock.calls).toEqual([
      [{ clientId: 'SIMS', name: 'North', description: null, parentSeriesId: 3, submitters: [] }]
    ]);
    expect(getSeries).toHaveBeenLastCalledWith(31, signal);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
