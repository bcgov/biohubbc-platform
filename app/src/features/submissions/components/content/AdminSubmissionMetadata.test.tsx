import { QueryClient } from '@tanstack/react-query';
import { SECURITY_APPLIED_STATUS } from 'interfaces/useArtifactApi.interface';
import { SubmissionRecordWithSecurity } from 'interfaces/useSubmissionsApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { createTestQueryClient } from 'test-helpers/query-client';
import { render, screen, waitFor, within } from 'test-helpers/test-utils';
import { seriesQueryKeys } from 'utils/query-keys/series-query-keys';
import { AdminSubmissionMetadata } from './AdminSubmissionMetadata';

const mocks = vi.hoisted(() => ({ getDefaultBlueprint: vi.fn(), getSubmissionSeries: vi.fn() }));
vi.mock('hooks/useApi', () => ({
  useApi: () => ({
    admin: { getSubmissionDefaultBlueprint: mocks.getDefaultBlueprint, updateSubmissionDefaultBlueprint: vi.fn() },
    series: { getAdminSubmissionSeries: mocks.getSubmissionSeries }
  })
}));
vi.mock('hooks/useContext', () => ({ useDialogContext: () => ({ setSnackbar: vi.fn() }) }));
vi.mock('hooks/useAuthStateContext', () => ({
  useAuthStateContext: () => ({ biohubUserWrapper: { roleNames: ['Data Administrator'] } })
}));

const submission: SubmissionRecordWithSecurity = {
  submission_id: 7,
  name: 'Submission seven',
  description: 'A submission description',
  uuid: '11111111-1111-4111-8111-111111111111',
  contributor_id: 5,
  contributor_name: 'SIMS',
  create_date: '2026-09-01T12:00:00Z',
  create_user: 42,
  update_date: null,
  update_user: null,
  revision_count: 0,
  submitted_timestamp: '2026-09-01T12:00:00Z',
  security_review_timestamp: null,
  publish_timestamp: null,
  last_approved_upload_date: null,
  feature_types: [],
  security: SECURITY_APPLIED_STATUS.UNSECURED
};

const filedSeries = {
  submission_id: 7,
  name: 'Submission seven',
  series_id: 2,
  series_path: [
    { series_id: 1, name: 'Moose Monitoring' },
    { series_id: 2, name: '2025' }
  ]
};

/**
 * Renders the metadata of submission 7.
 *
 * @param {QueryClient} [queryClient] The query client, for a test that inspects the cache.
 * @returns The RTL render result.
 */
const renderMetadata = (queryClient?: QueryClient) =>
  render(
    <MemoryRouter>
      <AdminSubmissionMetadata submission={submission} />
    </MemoryRouter>,
    { queryClient }
  );

describe('AdminSubmissionMetadata', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getDefaultBlueprint.mockResolvedValue({
      blueprint_id: 1,
      name: 'Wildlife',
      version_number: 1,
      description: null,
      is_default: true,
      parent_blueprint_id: null,
      record_effective_date: '2026-01-01',
      record_end_date: null
    });
    mocks.getSubmissionSeries.mockResolvedValue(filedSeries);
  });

  it('requests the series of the submission shown', async () => {
    renderMetadata();

    await waitFor(() =>
      expect(mocks.getSubmissionSeries).toHaveBeenCalledExactlyOnceWith(7, { signal: expect.any(AbortSignal) })
    );
  });

  it("shows the series path with a link to each series' admin page, and the path text as the tooltip", async () => {
    renderMetadata();

    const row = within(await screen.findByRole('row', { name: 'series Moose Monitoring / 2025' }));
    expect(row.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Moose Monitoring', '/admin/series/1'],
      ['2025', '/admin/series/2']
    ]);
    expect(row.getByTitle('Moose Monitoring / 2025').textContent).toBe('Moose Monitoring / 2025');
  });

  it('wraps a series path over as many lines as its links need, and keeps the other values to one line', async () => {
    renderMetadata();

    const seriesRow = await screen.findByRole('row', { name: 'series Moose Monitoring / 2025' });
    expect(within(seriesRow).getByTitle('Moose Monitoring / 2025')).toHaveStyle({
      overflow: 'visible',
      whiteSpace: 'normal'
    });
    for (const link of within(seriesRow).getAllByRole('link')) {
      expect(link).toHaveStyle({ overflow: 'visible', whiteSpace: 'normal' });
    }
    expect(seriesRow).toHaveClass('MuiDataGrid-row--dynamicHeight');

    const contributorRow = screen.getByRole('row', { name: 'contributor_name SIMS' });
    expect(within(contributorRow).getByTitle('SIMS')).toHaveStyle({ overflow: 'hidden', whiteSpace: 'nowrap' });
    expect(contributorRow).not.toHaveClass('MuiDataGrid-row--dynamicHeight');
  });

  it('shows None for a submission in no series', async () => {
    mocks.getSubmissionSeries.mockResolvedValue({ ...filedSeries, series_id: null, series_path: null });
    renderMetadata();

    const row = await screen.findByRole('row', { name: 'series None' });

    expect(row).toBeVisible();
    expect(within(row).queryAllByRole('link')).toHaveLength(0);
  });

  it('leaves the series value empty while it is loading', () => {
    mocks.getSubmissionSeries.mockReturnValue(new Promise(() => undefined));
    renderMetadata();

    expect(screen.getByRole('row', { name: 'series' })).toBeVisible();
    expect(screen.getAllByRole('row')).toHaveLength(8);
  });

  it('leaves the series value empty when it could not be loaded', async () => {
    mocks.getSubmissionSeries.mockRejectedValue(new Error('Unavailable'));
    const queryClient = createTestQueryClient();
    renderMetadata(queryClient);

    await waitFor(() => expect(queryClient.getQueryState(seriesQueryKeys.submissionSeries(7))?.status).toBe('error'));
    expect(screen.getByRole('row', { name: 'series' })).toBeVisible();
  });

  it('lists the series directly after the contributor', async () => {
    renderMetadata();
    await screen.findByRole('row', { name: 'series Moose Monitoring / 2025' });

    const properties = screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.querySelector('[data-field="property"]')?.textContent);

    expect(properties).toEqual([
      'submission_id',
      'uuid',
      'contributor_name',
      'series',
      'default_blueprint',
      'create_date',
      'create_user'
    ]);
  });
});
