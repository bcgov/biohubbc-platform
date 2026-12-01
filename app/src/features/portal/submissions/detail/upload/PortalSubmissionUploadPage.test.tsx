import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useApi } from 'hooks/useApi';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { render } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { PortalSubmissionUploadPage } from './PortalSubmissionUploadPage';

vi.mock('hooks/useApi');

const mockUseApi = useApi as Mock;
const mockGetSubmissionRecordWithSecurity = vi.fn();
const mockGetSubmissionUploadFeatures = vi.fn();
const mockGetSubmissionUploadFeatureTypes = vi.fn();
const mockGetSubmissionUpload = vi.fn();

const submissionUploadId = '11111111-1111-4111-8111-111111111111';
const uploadPath = `/portal/submission/1/upload/${submissionUploadId}`;
const feature = { submission_id: 1, submission_feature_id: 20, feature_type_id: 3, feature_type_name: 'Observation' };
const signal = { signal: expect.any(AbortSignal) };

/**
 * Shows where the upload page navigated to.
 *
 * @returns {JSX.Element} The current location's path and query string.
 */
const LocationDisplay = () => {
  const { pathname, search } = useLocation();

  return <div>{`${pathname}${search}`}</div>;
};

const renderPage = (initialPath = uploadPath) =>
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route
          path="/portal/submission/:submissionId/upload/:submissionUploadId"
          element={<PortalSubmissionUploadPage />}
        />
        <Route path="/portal/submission/:submissionId/feature/:submissionFeatureId" element={<LocationDisplay />} />
        <Route path="/page-not-found" element={<div>Page Not Found</div>} />
        <Route path="/forbidden" element={<div>Forbidden</div>} />
      </Routes>
    </MemoryRouter>
  );

describe('PortalSubmissionUploadPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockUseApi.mockReturnValue({
      submissions: {
        getSubmissionRecordWithSecurity: mockGetSubmissionRecordWithSecurity,
        getSubmissionUploadFeatures: mockGetSubmissionUploadFeatures,
        getSubmissionUploadFeatureTypes: mockGetSubmissionUploadFeatureTypes,
        getSubmissionUpload: mockGetSubmissionUpload
      }
    });

    mockGetSubmissionRecordWithSecurity.mockResolvedValue({
      submission_id: 1,
      uuid: 'uuid-1',
      name: 'Test Submission'
    });
    mockGetSubmissionUpload.mockResolvedValue({
      submission_upload_id: submissionUploadId,
      status: 'indexed',
      decision: 'pending',
      create_date: '2026-11-27T12:00:00.000Z'
    });
    mockGetSubmissionUploadFeatures.mockResolvedValue({
      features: [feature],
      pagination: { total: 1, current_page: 1, last_page: 1, per_page: 10 }
    });
    mockGetSubmissionUploadFeatureTypes.mockResolvedValue({
      feature_types: [{ feature_type_name: 'survey' }, { feature_type_name: 'animal' }]
    });
  });

  it("lists the upload's features of the first feature type through the submission's upload endpoint", async () => {
    const { findByText } = renderPage();

    expect(await findByText('Observation')).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Survey' })).toHaveAttribute('aria-selected', 'true');
    expect(mockGetSubmissionUploadFeatureTypes).toHaveBeenCalledWith(1, submissionUploadId, signal);
    expect(mockGetSubmissionUploadFeatures).toHaveBeenCalledTimes(1);
    expect(mockGetSubmissionUploadFeatures).toHaveBeenCalledWith(
      1,
      submissionUploadId,
      { feature_type: 'survey' },
      expect.objectContaining({ page: 1 }),
      signal
    );
  });

  it('restores the feature type from the URL', async () => {
    renderPage(`${uploadPath}?feature_type=animal`);

    expect(await screen.findByRole('tab', { name: 'Animal' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Observation')).toBeVisible();
    expect(mockGetSubmissionUploadFeatures).toHaveBeenCalledTimes(1);
    expect(mockGetSubmissionUploadFeatures).toHaveBeenCalledWith(
      1,
      submissionUploadId,
      { feature_type: 'animal' },
      expect.anything(),
      signal
    );
  });

  it('falls back to the first feature type when the URL names an unknown one', async () => {
    renderPage(`${uploadPath}?feature_type=unknown`);

    expect(await screen.findByRole('tab', { name: 'Survey' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Observation')).toBeVisible();
    expect(mockGetSubmissionUploadFeatures).toHaveBeenCalledTimes(1);
    expect(mockGetSubmissionUploadFeatures).toHaveBeenCalledWith(
      1,
      submissionUploadId,
      { feature_type: 'survey' },
      expect.anything(),
      signal
    );
  });

  it('returns to the first page and drops the previous rows when another feature type is selected', async () => {
    let finishAnimals!: (value: unknown) => void;
    mockGetSubmissionUploadFeatures.mockImplementation(async (_submissionId, _uploadId, filters, pagination) => {
      if (filters.feature_type === 'animal') {
        return new Promise((resolve) => (finishAnimals = resolve));
      }

      const submissionFeatureId = pagination.page === 2 ? 21 : 20;

      return {
        features: [{ ...feature, submission_feature_id: submissionFeatureId }],
        pagination: { total: 12, current_page: pagination.page, last_page: 2, per_page: 10 }
      };
    });
    renderPage();
    expect(await screen.findByRole('gridcell', { name: '20' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));
    expect(await screen.findByRole('gridcell', { name: '21' })).toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: 'Animal' }));

    await waitFor(() =>
      expect(mockGetSubmissionUploadFeatures).toHaveBeenLastCalledWith(
        1,
        submissionUploadId,
        { feature_type: 'animal' },
        expect.objectContaining({ page: 1 }),
        signal
      )
    );
    expect(screen.getByRole('tab', { name: 'Animal' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('gridcell', { name: '20' })).not.toBeInTheDocument();
    expect(screen.queryByRole('gridcell', { name: '21' })).not.toBeInTheDocument();
    expect(mockGetSubmissionUploadFeatures).not.toHaveBeenCalledWith(
      1,
      submissionUploadId,
      { feature_type: 'animal' },
      expect.objectContaining({ page: 2 }),
      signal
    );

    await act(async () => {
      finishAnimals({
        features: [{ ...feature, submission_feature_id: 30 }],
        pagination: { total: 1, current_page: 1, last_page: 1, per_page: 10 }
      });
    });
    expect(await screen.findByRole('gridcell', { name: '30' })).toBeVisible();
  });

  it('shows the empty table, without tabs or a features request, when the upload has no features', async () => {
    mockGetSubmissionUploadFeatureTypes.mockResolvedValue({ feature_types: [] });

    renderPage();

    expect(await screen.findByText('No features found for this submission.')).toBeVisible();
    expect(screen.queryByRole('tablist', { name: 'Feature types' })).not.toBeInTheDocument();
    expect(mockGetSubmissionUploadFeatures).not.toHaveBeenCalled();
  });

  it('sends a caller who may not list the feature types to the forbidden page', async () => {
    mockGetSubmissionUploadFeatureTypes.mockRejectedValue({ status: 403, message: 'Access Denied' });

    renderPage();

    expect(await screen.findByText('Forbidden')).toBeVisible();
    expect(mockGetSubmissionUploadFeatures).not.toHaveBeenCalled();
  });

  it('shows not found when the feature types report the upload is not in the submission', async () => {
    mockGetSubmissionUploadFeatureTypes.mockRejectedValue({ status: 404, message: 'Submission upload not found' });

    renderPage();

    expect(await screen.findByText('Page Not Found')).toBeVisible();
    expect(mockGetSubmissionUploadFeatures).not.toHaveBeenCalled();
  });

  it("links back to the submission's Uploads tab", async () => {
    const { findByRole } = renderPage();

    expect(await findByRole('link', { name: 'Test Submission' })).toHaveAttribute(
      'href',
      '/portal/submission/1?tab=uploads'
    );
  });

  it("opens a feature's Portal page, carrying the upload, when its row is selected", async () => {
    const { findByText } = renderPage();

    const row = await findByText('Observation');
    fireEvent.click(row.closest('.MuiDataGrid-row')!);

    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        new RegExp(`/portal/submission/1/feature/\\d+\\?upload=${submissionUploadId}`)
      )
    );
  });

  it("sends a caller outside the submission's team to the forbidden page", async () => {
    mockGetSubmissionUploadFeatures.mockRejectedValue({ status: 403, message: 'Access Denied' });

    const { findByText } = renderPage();

    expect(await findByText('Forbidden')).toBeVisible();
  });

  it('shows not found when the upload is not in the submission', async () => {
    mockGetSubmissionUploadFeatures.mockRejectedValue({ status: 404, message: 'Submission upload not found' });

    const { findByText } = renderPage();

    expect(await findByText('Page Not Found')).toBeVisible();
  });

  it('shows the Features tab by default', async () => {
    const { findByText, getByRole } = renderPage();

    expect(await findByText('Observation')).toBeVisible();
    expect(getByRole('tab', { name: 'Features' })).toHaveAttribute('aria-selected', 'true');
  });

  it("lists the upload's metadata on the About tab, read by the submission's UUID", async () => {
    const { findByText, getByRole, queryByText } = renderPage(`${uploadPath}?tab=about`);

    expect(await findByText('Uploaded')).toBeVisible();
    expect(getByRole('tab', { name: 'About' })).toHaveAttribute('aria-selected', 'true');
    expect(await findByText('Decision')).toBeVisible();
    expect(queryByText('Observation')).not.toBeInTheDocument();
    expect(mockGetSubmissionUpload).toHaveBeenCalledWith('uuid-1', submissionUploadId, signal);
  });
});
