import { cleanup } from '@testing-library/react';
import { DOWNLOAD_BASE_PATH } from 'constants/download';
import { DownloadDetail, DownloadVersion } from 'interfaces/useDownloadApi.interface';
import { MemoryRouter } from 'react-router';
import { render } from 'test-helpers/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DownloadVersionPageHeader } from './DownloadVersionPageHeader';

vi.mock('hooks/useApi', () => ({
  useApi: () => ({
    downloadExport: {
      getDownloadVersionFeatureTypes: vi.fn(),
      createExport: vi.fn()
    }
  })
}));

const DOWNLOAD_ID = '11111111-2222-3333-4444-555555555555';
const VERSION_ID = '22222222-3333-4444-5555-666666666666';

const download: DownloadDetail = {
  download_id: DOWNLOAD_ID,
  download_version_id: VERSION_ID,
  status: 'ready',
  name: 'Bears in BC',
  description: 'All bear observations within BC',
  started_at: null,
  completed_at: null,
  downloaded_at: null
};

/**
 * Test factory: a built version, approved with no ticket unless overridden.
 *
 * The build status stays `ready` so that the word "pending" on screen can only be the decision.
 *
 * @param {Partial<DownloadVersion>} [overrides] - Fields that matter to the test.
 * @return {DownloadVersion} The version.
 */
const makeVersion = (overrides: Partial<DownloadVersion> = {}): DownloadVersion => ({
  download_version_id: VERSION_ID,
  download_id: DOWNLOAD_ID,
  status: 'ready',
  decision: 'approved',
  feature_count: 42,
  started_at: null,
  completed_at: null,
  materialized_at: null,
  error_message: null,
  create_date: '2026-03-01T12:00:00Z',
  ...overrides
});

/**
 * Render the header for one version on the open download route.
 *
 * @param {DownloadVersion} version - The version the header describes.
 * @return {ReturnType<typeof render>} Testing Library render utilities for the header.
 */
const renderHeader = (version: DownloadVersion): ReturnType<typeof render> =>
  render(
    <MemoryRouter>
      <DownloadVersionPageHeader
        download={download}
        version={version}
        basePath={DOWNLOAD_BASE_PATH}
        activeTab="features"
        onTabChange={vi.fn()}
      />
    </MemoryRouter>
  );

describe('DownloadVersionPageHeader', () => {
  afterEach(cleanup);

  it('AC5 — shows a Pending review chip for a version awaiting a decision', () => {
    // Verifies: a version that is not approved says so in its header, so the admin who opened it
    // from a ticket knows it has not been released.

    // Step 1: Render the header for a built version whose decision is pending
    const { getByRole, getByText } = renderHeader(makeVersion({ decision: 'pending' }));

    // Step 2: The header is shown, with the decision beside it
    expect(getByRole('heading', { name: /Bears in BC/ })).toBeVisible();
    expect(getByText(/^pending review$/i)).toBeVisible();
  });

  it('AC5 — shows a Denied chip for a denied version', () => {
    // Verifies: the other non-approved decision is shown too, and as itself rather than as pending.

    // Step 1: Render the header for a built version whose decision is denied
    const { getByText, queryByText } = renderHeader(makeVersion({ decision: 'denied' }));

    // Step 2: The header says denied, and does not say pending
    expect(getByText(/^denied$/i)).toBeVisible();
    expect(queryByText(/^pending$/i)).not.toBeInTheDocument();
  });

  it('AC5 — shows no decision chip for an approved version', () => {
    // Verifies: approved is the ordinary case (every self-serve version), so the header that users
    // see today is unchanged by the decision.

    // Step 1: Render the header for an approved version
    const { getByRole, queryByText } = renderHeader(makeVersion({ decision: 'approved' }));

    // Step 2: The header is shown with no decision named on it
    expect(getByRole('heading', { name: /Bears in BC/ })).toBeVisible();
    expect(queryByText(/^approved$/i)).not.toBeInTheDocument();
    expect(queryByText(/^pending$/i)).not.toBeInTheDocument();
    expect(queryByText(/^denied$/i)).not.toBeInTheDocument();
  });
});
