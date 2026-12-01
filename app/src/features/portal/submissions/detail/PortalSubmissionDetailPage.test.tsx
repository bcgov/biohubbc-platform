import { QueryClient } from '@tanstack/react-query';
import { createTestQueryClient } from 'test-helpers/query-client';
import { submissionQueryKeys } from 'utils/query-keys/submission-query-keys';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useApi } from 'hooks/useApi';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { PortalSubmissionDetailPage } from './PortalSubmissionDetailPage';

vi.mock('hooks/useApi');
vi.mock('hooks/useAuthStateContext', () => ({
  useAuthStateContext: () => ({ auth: { isAuthenticated: true } })
}));

const mockUseApi = useApi as Mock;
const mockNavigate = vi.fn();

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router');
  return {
    ...actual,
    useNavigate: () => mockNavigate
  };
});

const mockGetSubmissionRecordWithSecurity = vi.fn();
const mockGetSubmissionFeatures = vi.fn();
const mockGetSubmissionFeatureTypes = vi.fn();
const mockListSubmissionUploads = vi.fn();

const mockSubmission = {
  submission_id: 1,
  uuid: 'uuid-1',
  security_review_timestamp: null,
  publish_timestamp: null,
  submitted_timestamp: '2026-01-01T00:00:00.000Z',
  contributor_id: 2,
  name: 'Test Submission',
  description: 'A test submission',
  comment: '',
  create_date: '2026-01-01T00:00:00.000Z',
  create_user: 1,
  update_date: null,
  update_user: null,
  revision_count: 0,
  security: 'UNSECURED' as const
};

const CURSOR = { limit: 10, sort: 'submission_feature_id', order: 'asc', next_cursor: null, previous_cursor: null };
const properties = [
  {
    feature_property_id: 1,
    name: 'site',
    display_name: 'Site',
    description: null,
    type_name: 'string',
    calculated_value: false,
    allow_multiple: false
  }
];
const buildFeature = (id: number) => ({
  submission_feature_id: id,
  submission_id: 1,
  uuid: `feature-${id}`,
  feature_type_id: 3,
  feature_type_name: 'survey',
  properties: { site: `Site ${id}` },
  is_secured: false,
  create_date: '2026-01-01T00:00:00.000Z'
});

const mockFeaturesResponse = { features: [buildFeature(10)], properties, pagination: CURSOR };

const renderPage = (queryClient?: QueryClient, initialPath = '/portal/submission/1') =>
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/portal/submission/:submissionId" element={<PortalSubmissionDetailPage />} />
        <Route path="/forbidden" element={<div>Forbidden</div>} />
      </Routes>
    </MemoryRouter>,
    { queryClient }
  );

describe('PortalSubmissionDetailPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseApi.mockReturnValue({
      submissions: {
        getSubmissionRecordWithSecurity: mockGetSubmissionRecordWithSecurity,
        getSubmissionFeatures: mockGetSubmissionFeatures,
        getSubmissionFeatureTypes: mockGetSubmissionFeatureTypes,
        listSubmissionUploads: mockListSubmissionUploads
      }
    });

    mockGetSubmissionRecordWithSecurity.mockResolvedValue(mockSubmission);
    mockGetSubmissionFeatures.mockResolvedValue(mockFeaturesResponse);
    mockGetSubmissionFeatureTypes.mockResolvedValue({
      feature_types: [
        { feature_type_name: 'survey', count: 12 },
        { feature_type_name: 'animal', count: 12 }
      ]
    });
  });

  describe('feature type tabs', () => {
    const signal = { signal: expect.any(AbortSignal) };

    it('lists the first feature type by default', async () => {
      renderPage();

      expect(await screen.findByRole('tab', { name: 'Survey' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('tab', { name: 'Animal' })).toHaveAttribute('aria-selected', 'false');
      expect(await screen.findByText('Site 10')).toBeVisible();
      expect(mockGetSubmissionFeatures).toHaveBeenCalledTimes(1);
      expect(mockGetSubmissionFeatures).toHaveBeenCalledWith(
        1,
        { feature_type: 'survey' },
        expect.objectContaining({ cursor: undefined }),
        signal
      );
    });

    it('restores the feature type from the URL', async () => {
      renderPage(undefined, '/portal/submission/1?feature_type=animal');

      expect(await screen.findByRole('tab', { name: 'Animal' })).toHaveAttribute('aria-selected', 'true');
      expect(await screen.findByText('Site 10')).toBeVisible();
      expect(mockGetSubmissionFeatures).toHaveBeenCalledTimes(1);
      expect(mockGetSubmissionFeatures).toHaveBeenCalledWith(1, { feature_type: 'animal' }, expect.anything(), signal);
    });

    it('falls back to the first feature type when the URL names an unknown one', async () => {
      renderPage(undefined, '/portal/submission/1?feature_type=unknown');

      expect(await screen.findByRole('tab', { name: 'Survey' })).toHaveAttribute('aria-selected', 'true');
      expect(await screen.findByText('Site 10')).toBeVisible();
      expect(mockGetSubmissionFeatures).toHaveBeenCalledTimes(1);
      expect(mockGetSubmissionFeatures).toHaveBeenCalledWith(1, { feature_type: 'survey' }, expect.anything(), signal);
    });

    it('returns to the first page and drops the previous rows when another feature type is selected', async () => {
      let finishAnimals!: (value: typeof mockFeaturesResponse) => void;
      mockGetSubmissionFeatures.mockImplementation(async (_submissionId, filters, pagination) => {
        if (filters.feature_type === 'animal') {
          return new Promise((resolve) => (finishAnimals = resolve));
        }

        const submissionFeatureId = pagination.cursor === 'second-page' ? 11 : 10;

        return {
          features: [buildFeature(submissionFeatureId)],
          properties,
          pagination: { ...CURSOR, next_cursor: pagination.cursor ? null : 'second-page' }
        };
      });
      renderPage();
      expect(await screen.findByRole('gridcell', { name: 'Site 10' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));
      expect(await screen.findByRole('gridcell', { name: 'Site 11' })).toBeVisible();

      fireEvent.click(screen.getByRole('tab', { name: 'Animal' }));

      await waitFor(() =>
        expect(mockGetSubmissionFeatures).toHaveBeenLastCalledWith(
          1,
          { feature_type: 'animal' },
          expect.objectContaining({ cursor: undefined }),
          signal
        )
      );
      expect(screen.getByRole('tab', { name: 'Animal' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByRole('gridcell', { name: 'Site 10' })).not.toBeInTheDocument();
      expect(screen.queryByRole('gridcell', { name: 'Site 11' })).not.toBeInTheDocument();
      expect(mockGetSubmissionFeatures).not.toHaveBeenCalledWith(
        1,
        { feature_type: 'animal' },
        expect.objectContaining({ cursor: 'second-page' }),
        signal
      );

      await act(async () => {
        finishAnimals({
          features: [buildFeature(30)],
          properties,
          pagination: CURSOR
        });
      });
      expect(await screen.findByRole('gridcell', { name: 'Site 30' })).toBeVisible();
    });

    it('shows the empty table, without tabs or a features request, when the submission has no features', async () => {
      mockGetSubmissionFeatureTypes.mockResolvedValue({ feature_types: [] });

      renderPage();

      expect(await screen.findByText('No features found for this submission.')).toBeVisible();
      expect(screen.queryByRole('tablist', { name: 'Feature types' })).not.toBeInTheDocument();
      expect(mockGetSubmissionFeatures).not.toHaveBeenCalled();
    });

    it('sends a caller who may not list the feature types to the forbidden page', async () => {
      mockGetSubmissionFeatureTypes.mockRejectedValue({ status: 403, message: 'Access Denied' });

      renderPage();

      expect(await screen.findByText('Forbidden')).toBeVisible();
      expect(mockGetSubmissionFeatures).not.toHaveBeenCalled();
    });
  });

  it('keeps the existing submission and feature table mounted during background refresh', async () => {
    const queryClient = createTestQueryClient();
    const { findByText, getByRole } = renderPage(queryClient);
    const originalRow = await findByText('Site 10');
    const originalTable = getByRole('grid');
    let finishRefresh!: (value: typeof mockSubmission) => void;
    mockGetSubmissionRecordWithSecurity.mockReturnValueOnce(
      new Promise<typeof mockSubmission>((resolve) => (finishRefresh = resolve))
    );
    let refresh!: Promise<void>;
    act(() => {
      refresh = queryClient.invalidateQueries({ queryKey: submissionQueryKeys.record(1) });
    });
    await waitFor(() => expect(mockGetSubmissionRecordWithSecurity).toHaveBeenCalledTimes(2));
    expect(originalRow).toBeVisible();
    expect(getByRole('grid')).toBe(originalTable);
    await act(async () => {
      finishRefresh({ ...mockSubmission, name: 'Updated Submission' });
      await refresh;
    });
    expect(await findByText('Updated Submission', { selector: 'h1' })).toBeVisible();
    expect(getByRole('grid')).toBe(originalTable);
  });

  it("renders a column for each of the feature type's properties, as search does, and the type's total", async () => {
    const { findByText } = renderPage();

    expect(await findByText('Site 10')).toBeVisible();
    expect(screen.getByRole('columnheader', { name: 'Site' })).toBeVisible();
    expect(screen.queryByRole('columnheader', { name: 'ID' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Feature Type' })).not.toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 12 row')).toBeVisible();
  });

  it('renders portal breadcrumbs with submission name', async () => {
    const { findByRole } = renderPage();
    const breadcrumbNav = await findByRole('navigation', { name: 'breadcrumb' });

    expect(await findByRole('link', { name: 'Submissions' })).toHaveAttribute('href', '/portal/submission');
    expect(await findByRole('link', { name: 'Portal' })).toHaveAttribute('href', '/portal');
    expect(within(breadcrumbNav).getByText('Test Submission')).toBeVisible();
  });

  it('offers a download of the submission beside the Features heading', async () => {
    const { findByTestId } = renderPage();

    const button = await findByTestId('submission-download-button');

    expect(button).toHaveTextContent('Download');
    expect(button.closest('.MuiToolbar-root')).toHaveTextContent('Features');
  });

  it('navigates to portal feature page when row is clicked', async () => {
    const { findByText } = renderPage();

    const row = await findByText('Site 10');
    fireEvent.click(row.closest('.MuiDataGrid-row')!);

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/portal/submission/1/feature/10');
    });
  });

  it("sends a caller outside the submission's team to the forbidden page", async () => {
    mockGetSubmissionRecordWithSecurity.mockRejectedValue({ status: 403, message: 'Access Denied' });
    mockGetSubmissionFeatures.mockRejectedValue({ status: 403, message: 'Access Denied' });

    const { findByText, queryByText } = renderPage();

    expect(await findByText('Forbidden')).toBeVisible();
    expect(queryByText('Test Submission')).not.toBeInTheDocument();
  });

  it('shows the Features tab by default, without loading uploads', async () => {
    const { findByText, getByRole } = renderPage();

    expect(await findByText('Site 10')).toBeVisible();
    expect(getByRole('tab', { name: 'Features' })).toHaveAttribute('aria-selected', 'true');
    expect(mockListSubmissionUploads).not.toHaveBeenCalled();
  });

  it("lists the submission's uploads on the Uploads tab, addressed by the submission's UUID", async () => {
    mockListSubmissionUploads.mockResolvedValue({
      uploads: [],
      pagination: { total: 0, current_page: 1, last_page: 1, per_page: 10 }
    });

    const { findByText, getByRole } = renderPage(undefined, '/portal/submission/1?tab=uploads');

    expect(await findByText('No uploads found.')).toBeVisible();
    expect(getByRole('tab', { name: 'Uploads' })).toHaveAttribute('aria-selected', 'true');
    expect(mockListSubmissionUploads).toHaveBeenCalledWith('uuid-1', expect.any(Object), {
      signal: expect.any(AbortSignal)
    });
  });

  it('shows no chips in the header, only the description', async () => {
    const { findByText, queryByText } = renderPage();

    expect(await findByText('A test submission')).toBeVisible();
    expect(queryByText(/^Submitted/)).not.toBeInTheDocument();
    expect(queryByText('Unsecured')).not.toBeInTheDocument();
  });

  it('shows the secured banner without an access request when some features are secured', async () => {
    mockGetSubmissionRecordWithSecurity.mockResolvedValue({ ...mockSubmission, security: 'PARTIALLY SECURED' });

    const { findByText, queryByRole } = renderPage();

    expect(await findByText('Some features are secured')).toBeVisible();
    expect(queryByRole('button', { name: 'Request Access' })).not.toBeInTheDocument();
  });

  it('shows no secured banner when no features are secured', async () => {
    const { findByText, queryByText } = renderPage();

    await findByText('Site 10');

    expect(queryByText('Some features are secured')).not.toBeInTheDocument();
  });

  it("lists the submission's metadata on the About tab", async () => {
    mockGetSubmissionRecordWithSecurity.mockResolvedValue({
      ...mockSubmission,
      contributor_name: 'SIMS',
      last_approved_upload_date: null
    });

    const { findByText, getByRole } = renderPage(undefined, '/portal/submission/1?tab=about');

    expect(await findByText('Submitted')).toBeVisible();
    expect(getByRole('tab', { name: 'About' })).toHaveAttribute('aria-selected', 'true');
    expect(await findByText('SIMS')).toBeVisible();
    expect(await findByText('uuid-1')).toBeVisible();
  });
});
