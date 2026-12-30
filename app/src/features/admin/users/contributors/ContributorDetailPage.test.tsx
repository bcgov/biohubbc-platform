import { useApi } from 'hooks/useApi';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { createTestQueryClient, spyOnInvalidatedQueryKeys } from 'test-helpers/query-client';
import { fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { ContributorDetailPage } from './ContributorDetailPage';

vi.mock('hooks/useApi');
const get = vi.fn();
const list = vi.fn();
const listCodesets = vi.fn();
const update = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  list.mockResolvedValue({ contributor_users: [], pagination: { total: 0, last_page: 1 } });
  listCodesets.mockResolvedValue({ codesets: [], pagination: { total: 0, last_page: 1 } });
  vi.mocked(useApi).mockReturnValue({
    contributors: {
      getContributor: get,
      listContributorUsers: list,
      listContributorCodesets: listCodesets,
      updateContributor: update
    }
  } as unknown as ReturnType<typeof useApi>);
});

it('loads contributor details and scopes relationship management to the route identifier', async () => {
  get.mockResolvedValue({
    contributor_id: 7,
    client_id: 'SIMS',
    description: 'Test client',
    record_end_date: null
  });
  render(
    <MemoryRouter initialEntries={['/admin/users/contributor/7']}>
      <Routes>
        <Route path="/admin/users/contributor/:contributorId" element={<ContributorDetailPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByRole('heading', { name: 'SIMS' })).toBeVisible();
  expect(get).toHaveBeenCalledWith(7);
  await waitFor(() =>
    expect(list).toHaveBeenCalledWith({ keyword: '', contributor_id: 7 }, expect.objectContaining({ page: 1 }))
  );
  expect(screen.getByRole('link', { name: 'Contributors' })).toHaveAttribute('href', '/admin/users?tab=contributors');
  expect(screen.getByRole('tab', { name: 'Users' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.queryByText('Contributor ID: 7')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'About' }));
  const metadata = within(screen.getByRole('tabpanel', { name: 'About' }));
  expect(metadata.getByRole('heading', { name: 'About' })).toBeVisible();
  expect(metadata.getByRole('row', { name: 'contributor_id 7' })).toBeVisible();
  expect(metadata.getByRole('row', { name: 'client_id SIMS' })).toBeVisible();
  expect(metadata.getByRole('row', { name: 'description Test client' })).toBeVisible();
  expect(metadata.getByRole('row', { name: 'record_end_date' })).toBeVisible();
  expect(metadata.queryByText('Status')).not.toBeInTheDocument();
  expect(metadata.queryByText(/^(create|update)_/)).not.toBeInTheDocument();
  expect(screen.queryByRole('tabpanel', { name: 'Users' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Codesets' }));
  const codesets = within(screen.getByRole('tabpanel', { name: 'Codesets' }));
  expect(await codesets.findByRole('heading', { name: /Codesets/ })).toBeVisible();
  fireEvent.click(screen.getByRole('tab', { name: 'Users' }));
  expect(screen.getByRole('tabpanel', { name: 'Users' })).toBeVisible();
  expect(list).toHaveBeenCalledTimes(1);
});

it('opens the tab named in the URL so other pages can link back to it', async () => {
  get.mockResolvedValue({ contributor_id: 7, client_id: 'SIMS', description: null, record_end_date: null });
  render(
    <MemoryRouter initialEntries={['/admin/users/contributor/7?tab=codesets']}>
      <Routes>
        <Route path="/admin/users/contributor/:contributorId" element={<ContributorDetailPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByRole('tab', { name: 'Codesets' })).toHaveAttribute('aria-selected', 'true');
  await waitFor(() => expect(listCodesets).toHaveBeenCalledWith(7, expect.objectContaining({ page: 1 })));
});

it('shows a recoverable error for a missing contributor', async () => {
  get.mockRejectedValue(new Error('Contributor not found'));
  render(
    <MemoryRouter initialEntries={['/admin/users/contributor/9']}>
      <Routes>
        <Route path="/admin/users/contributor/:contributorId" element={<ContributorDetailPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load contributor');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
  expect(list).not.toHaveBeenCalled();
});

it("refreshes the contributor pages, the Portal's contributor reads, series and submissions when the client id is edited", async () => {
  const contributor = { contributor_id: 7, client_id: 'SIMS', description: null, record_end_date: null };
  get.mockResolvedValueOnce(contributor).mockResolvedValue({ ...contributor, client_id: 'SIMS2' });
  update.mockResolvedValue({});
  const queryClient = createTestQueryClient();
  const invalidatedQueryKeys = spyOnInvalidatedQueryKeys(queryClient);
  render(
    <MemoryRouter initialEntries={['/admin/users/contributor/7']}>
      <Routes>
        <Route path="/admin/users/contributor/:contributorId" element={<ContributorDetailPage />} />
      </Routes>
    </MemoryRouter>,
    { queryClient }
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  fireEvent.change(await screen.findByLabelText(/Client ID/), { target: { value: 'SIMS2' } });
  fireEvent.click(screen.getByTestId('edit-dialog-save-button'));

  expect(await screen.findByRole('heading', { name: 'SIMS2' })).toBeVisible();
  expect(update.mock.calls).toEqual([[7, { clientId: 'SIMS2', description: null }]]);
  expect(invalidatedQueryKeys()).toEqual([
    ['administration', 'contributors'],
    ['contributor'],
    ['series'],
    ['submission']
  ]);
});
