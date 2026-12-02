import { screen } from '@testing-library/react';
import { TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { render } from 'test-helpers/test-utils';
import { TicketTimelineDataReleaseItem } from './TicketTimelineDataReleaseItem';

const DOWNLOAD_ID = '11111111-1111-4111-8111-111111111111';
const DOWNLOAD_VERSION_ID = '22222222-2222-4222-8222-222222222222';

/**
 * Test factory: a built, pending release with two feature types unless overridden.
 *
 * @param {Partial<TicketDownloadVersion>} [overrides] Fields that matter to the test.
 * @returns {TicketDownloadVersion} The release.
 */
const makeDownloadVersion = (overrides: Partial<TicketDownloadVersion> = {}): TicketDownloadVersion => ({
  download_version_id: DOWNLOAD_VERSION_ID,
  download_id: DOWNLOAD_ID,
  name: 'Caribou telemetry release',
  status: 'ready',
  decision: 'pending',
  create_date: '2026-11-20T12:00:00.000Z',
  feature_type_counts: [
    { feature_type_name: 'Animal', feature_count: 12 },
    { feature_type_name: 'Observation', feature_count: 340 }
  ],
  ...overrides
});

const baseProps = {
  dateLabel: 'Today',
  canDecide: true,
  onApprove: vi.fn(),
  onDeny: vi.fn(),
  onResetDecision: vi.fn()
};

describe('TicketTimelineDataReleaseItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('links the download name to the version and shows its build status and per-type counts', () => {
    render(<TicketTimelineDataReleaseItem {...baseProps} downloadVersion={makeDownloadVersion()} />, {
      wrapper: MemoryRouter
    });

    expect(screen.getByText('Data Release')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Caribou telemetry release' })).toHaveAttribute(
      'href',
      `/download/${DOWNLOAD_ID}/version/${DOWNLOAD_VERSION_ID}`
    );
    expect(screen.getByText('Ready')).toBeVisible();
    expect(screen.getByText('Animal: 12 features')).toBeVisible();
    expect(screen.getByText('Observation: 340 features')).toBeVisible();
  });

  it('shows the build status of a version that is still building, apart from its decision', () => {
    render(
      <TicketTimelineDataReleaseItem
        {...baseProps}
        downloadVersion={makeDownloadVersion({ status: 'processing', decision: 'approved', feature_type_counts: [] })}
      />,
      { wrapper: MemoryRouter }
    );

    expect(screen.getByText('Processing')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Approved' })).toBeVisible();
  });

  it('shows no counts while the version is still building, though some files are already written', () => {
    render(
      <TicketTimelineDataReleaseItem
        {...baseProps}
        downloadVersion={makeDownloadVersion({
          status: 'processing',
          feature_type_counts: [{ feature_type_name: 'Animal', feature_count: 12 }]
        })}
      />,
      { wrapper: MemoryRouter }
    );

    expect(screen.getByRole('link', { name: 'Caribou telemetry release' })).toBeVisible();
    expect(screen.queryByText(/features/)).not.toBeInTheDocument();
  });

  it.each(['pending', 'denied'] as const)(
    'shows a viewer who cannot decide the name of a %s release without a link, and no decision button',
    (decision) => {
      render(
        <TicketTimelineDataReleaseItem
          {...baseProps}
          canDecide={false}
          downloadVersion={makeDownloadVersion({ decision })}
        />,
        { wrapper: MemoryRouter }
      );

      expect(screen.getByText('Caribou telemetry release')).toBeVisible();
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    }
  );

  it('links an approved release to its version for a viewer who cannot decide', () => {
    render(
      <TicketTimelineDataReleaseItem
        {...baseProps}
        canDecide={false}
        downloadVersion={makeDownloadVersion({ decision: 'approved' })}
      />,
      { wrapper: MemoryRouter }
    );

    expect(screen.getByRole('link', { name: 'Caribou telemetry release' })).toHaveAttribute(
      'href',
      `/download/${DOWNLOAD_ID}/version/${DOWNLOAD_VERSION_ID}`
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('writes a count of one in the singular', () => {
    render(
      <TicketTimelineDataReleaseItem
        {...baseProps}
        downloadVersion={makeDownloadVersion({
          feature_type_counts: [{ feature_type_name: 'Animal', feature_count: 1 }]
        })}
      />,
      { wrapper: MemoryRouter }
    );

    expect(screen.getByText('Animal: 1 feature')).toBeVisible();
  });
});
