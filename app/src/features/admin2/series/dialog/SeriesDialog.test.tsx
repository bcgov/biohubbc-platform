import { useApi } from 'hooks/useApi';
import { IContributor, IContributorFilters } from 'interfaces/useContributorsApi.interface';
import { ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { createTestQueryClient, spyOnInvalidatedQueryKeys } from 'test-helpers/query-client';
import { fireEvent, render, screen, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { ISeriesParent } from '../form/SeriesForm';
import { SeriesDialog } from './SeriesDialog';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const contributors: IContributor[] = [
  { contributor_id: 3, client_id: 'SIMS', description: null, record_end_date: null },
  { contributor_id: 4, client_id: 'MOE', description: null, record_end_date: null }
];

const createdSeries: ISeriesDetailResponse = {
  series: {
    series_id: 42,
    parent_series_id: null,
    contributor_id: 4,
    contributor_name: 'MOE',
    name: 'Caribou',
    description: null,
    depth: 1,
    can_have_subseries: true,
    path: [{ series_id: 42, name: 'Caribou' }]
  }
};

/**
 * Shows the current path, so a test can read where the dialog navigated.
 *
 * @returns {JSX.Element} The current path.
 */
const CurrentPath = () => <div data-testid="current-path">{useLocation().pathname}</div>;

/**
 * Reads the contributors the open contributor field lists, in order.
 *
 * @returns {(string | null)[]} The text of each listed option.
 */
const readListedContributors = (): (string | null)[] =>
  screen.queryAllByRole('option').map((option) => option.textContent);

describe('SeriesDialog', () => {
  const listContributors = vi.fn();
  const createAdminSeries = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    listContributors.mockImplementation(async ({ keyword = '' }: IContributorFilters) => {
      const matches = contributors.filter(({ client_id }) => client_id.toLowerCase().includes(keyword.toLowerCase()));
      return {
        contributors: matches,
        pagination: { total: matches.length, current_page: 1, last_page: 1, per_page: 10 }
      };
    });
    (useApi as Mock).mockReturnValue({ contributors: { listContributors }, series: { createAdminSeries } });
  });

  /**
   * Renders the dialog at the administrative series page's path.
   *
   * @param {boolean} open Whether the dialog is open.
   * @param {ReturnType<typeof createTestQueryClient>} [queryClient] The client to render against.
   * @param {ISeriesParent} [parent] The series to create a subseries under.
   * @returns The RTL render result.
   */
  const renderDialog = (open: boolean, queryClient = createTestQueryClient(), parent?: ISeriesParent) =>
    render(
      <MemoryRouter initialEntries={['/admin/series']}>
        <SeriesDialog open={open} onClose={onClose} parent={parent} />
        <Routes>
          <Route path="*" element={<CurrentPath />} />
        </Routes>
      </MemoryRouter>,
      { queryClient }
    );

  /**
   * Selects a contributor in the open dialog by its client id.
   *
   * @param {string} clientId The contributor's client id.
   * @returns {Promise<void>} Resolves once the contributor is selected.
   */
  const selectContributor = async (clientId: string) => {
    fireEvent.mouseDown(screen.getByLabelText(/Contributor/));
    fireEvent.click(await screen.findByRole('option', { name: clientId }));
  };

  /**
   * Reads the keyword of each contributor search sent, in order.
   *
   * @returns {string[]} The searched keywords.
   */
  const readSearchedKeywords = (): string[] => listContributors.mock.calls.map(([filters]) => filters.keyword);

  it('renders nothing and requests no contributors while closed', () => {
    renderDialog(false);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(listContributors.mock.calls).toEqual([]);
  });

  it('creates a root series from the trimmed values, refreshes every series query and the teams lists, closes, and opens the new series', async () => {
    createAdminSeries.mockResolvedValue(createdSeries);
    const queryClient = createTestQueryClient();
    const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
    renderDialog(true, queryClient);
    expect(screen.getByRole('dialog', { name: 'Create Series' })).toBeVisible();

    await selectContributor('MOE');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: '  Caribou  ' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: '  Northern herds  ' } });
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    await waitFor(() => expect(screen.getByTestId('current-path').textContent).toBe('/admin/series/42'));
    expect(createAdminSeries.mock.calls).toEqual([
      [{ contributorId: 4, name: 'Caribou', description: 'Northern herds', parentSeriesId: null }]
    ]);
    expect(invalidatedQueryKeys()).toEqual([['series'], ['team', 'list']]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sends a description left blank as null', async () => {
    createAdminSeries.mockResolvedValue(createdSeries);
    renderDialog(true);

    await selectContributor('SIMS');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Caribou' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    await waitFor(() =>
      expect(createAdminSeries.mock.calls).toEqual([
        [{ contributorId: 3, name: 'Caribou', description: null, parentSeriesId: null }]
      ])
    );
  });

  it('keeps the text typed over a selected contributor while the search for it loads and settles', async () => {
    renderDialog(true);
    await selectContributor('SIMS');
    const contributorField = screen.getByLabelText(/Contributor/);

    fireEvent.focus(contributorField);
    fireEvent.change(contributorField, { target: { value: 'mo' } });

    await waitFor(() => expect(readSearchedKeywords()).toEqual(['', 'mo']));
    expect(await screen.findByRole('option', { name: 'MOE' })).toBeVisible();
    expect(readListedContributors()).toEqual(['MOE']);
    expect(contributorField).toHaveValue('mo');
  });

  it('lists the unfiltered contributors when the field is left without a selection and reopened', async () => {
    renderDialog(true);
    const contributorField = screen.getByLabelText(/Contributor/);
    fireEvent.focus(contributorField);
    fireEvent.change(contributorField, { target: { value: 'zz' } });
    expect(await screen.findByText('No contributors found')).toBeVisible();

    fireEvent.blur(contributorField);
    expect(contributorField).toHaveValue('');
    fireEvent.mouseDown(contributorField);

    await waitFor(() => expect(readListedContributors()).toEqual(['SIMS', 'MOE']));
  });

  it('lists the unfiltered contributors when the field is reopened after selecting a searched contributor', async () => {
    renderDialog(true);
    const contributorField = screen.getByLabelText(/Contributor/);
    fireEvent.focus(contributorField);
    fireEvent.change(contributorField, { target: { value: 'MOE' } });
    await waitFor(() => expect(readListedContributors()).toEqual(['MOE']));

    fireEvent.click(screen.getByRole('option', { name: 'MOE' }));
    fireEvent.mouseDown(contributorField);

    await waitFor(() => expect(readListedContributors()).toEqual(['SIMS', 'MOE']));
    expect(contributorField).toHaveValue('MOE');
  });

  it('asks for a contributor and a name before sending anything', async () => {
    renderDialog(true);

    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    expect(await screen.findByText('Contributor is required')).toBeVisible();
    expect(screen.getByText('Name is required')).toBeVisible();
    expect(createAdminSeries.mock.calls).toEqual([]);
    expect(onClose.mock.calls).toEqual([]);
  });

  it('shows a duplicate name error in the dialog, which stays open with its values and does not navigate', async () => {
    createAdminSeries.mockRejectedValue(
      Object.assign(new Error('A series with this name already exists'), { status: 409 })
    );
    renderDialog(true);

    await selectContributor('MOE');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Caribou' } });
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    expect(await screen.findByText('A series with this name already exists')).toBeVisible();
    expect(screen.getByLabelText(/Name/)).toHaveValue('Caribou');
    expect(screen.getByLabelText(/Contributor/)).toHaveValue('MOE');
    expect(screen.getByTestId('current-path').textContent).toBe('/admin/series');
    expect(onClose.mock.calls).toEqual([]);
  });

  it('sends nothing on cancel, and clears the error of the last save', async () => {
    createAdminSeries.mockRejectedValue(
      Object.assign(new Error('A series with this name already exists'), { status: 409 })
    );
    renderDialog(true);
    await selectContributor('MOE');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Caribou' } });
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));
    await screen.findByText('A series with this name already exists');

    fireEvent.click(screen.getByTestId('edit-dialog-cancel-button'));

    await waitFor(() => expect(screen.queryByText('A series with this name already exists')).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(createAdminSeries).toHaveBeenCalledTimes(1);
  });

  it('creates one series when Create is clicked twice in the same tick', async () => {
    let resolveCreate: (value: ISeriesDetailResponse) => void = () => {};
    createAdminSeries.mockReturnValue(
      new Promise<ISeriesDetailResponse>((resolve) => {
        resolveCreate = resolve;
      })
    );
    renderDialog(true);
    await selectContributor('MOE');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Caribou' } });

    const saveButton = screen.getByTestId('edit-dialog-save-button');
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => expect(createAdminSeries).toHaveBeenCalledTimes(1));
    resolveCreate(createdSeries);
    await waitFor(() => expect(screen.getByTestId('current-path').textContent).toBe('/admin/series/42'));
    expect(createAdminSeries).toHaveBeenCalledTimes(1);
  });

  it("creates a subseries of the parent's contributor from a name and description, and requests no contributors", async () => {
    createAdminSeries.mockResolvedValue(createdSeries);
    renderDialog(true, createTestQueryClient(), { series_id: 7, contributor_id: 4 });
    expect(screen.getByRole('dialog', { name: 'Create Subseries' })).toBeVisible();
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: ' Caribou ' } });
    fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

    await waitFor(() => expect(screen.getByTestId('current-path').textContent).toBe('/admin/series/42'));
    expect(createAdminSeries.mock.calls).toEqual([
      [{ contributorId: 4, name: 'Caribou', description: null, parentSeriesId: 7 }]
    ]);
    expect(listContributors.mock.calls).toEqual([]);
  });
});
