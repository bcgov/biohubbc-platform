import { useTicketContext } from 'hooks/useContext';
import { ITicketExtended, TicketDownloadVersion } from 'interfaces/useTicketsApi.interface';
import { createTestQueryClient } from 'test-helpers/query-client';
import { act, renderHook } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import {
  TICKET_DATA_RELEASE_BUILD_REFRESH_MS,
  TICKET_DATA_RELEASE_BUILD_FAST_REFRESH_WINDOW_MS,
  TICKET_DATA_RELEASE_BUILD_SLOW_REFRESH_MS,
  useTicketDataReleaseBuildRefresh
} from './useTicketDataReleaseBuildRefresh';

vi.mock('hooks/useContext', () => ({
  useTicketContext: vi.fn()
}));

const ticketQueryKey = ['ticket', 'admin', 'detail', 'ticket-id'];

const release: TicketDownloadVersion = {
  download_version_id: '22222222-2222-4222-8222-222222222222',
  download_id: '44444444-4444-4444-8444-444444444444',
  name: 'Data request policy',
  status: 'pending',
  decision: 'pending',
  create_date: '2026-12-07T12:00:00.000Z',
  feature_type_counts: []
};

/**
 * Build a ticket whose releases have the given build statuses.
 *
 * @param {TicketDownloadVersion['status'][]} statuses Build status of each release on the ticket.
 * @returns {ITicketExtended} Ticket carrying the fields the hook reads.
 */
const ticketWithReleases = (...statuses: TicketDownloadVersion['status'][]): ITicketExtended =>
  ({ download_versions: statuses.map((status) => ({ ...release, status })) }) as unknown as ITicketExtended;

describe('useTicketDataReleaseBuildRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    (useTicketContext as Mock).mockReturnValue({ ticketId: 'ticket-id', ticketQueryKey });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['pending', 'processing'] as const)('reloads the ticket on an interval while a release is %s', (status) => {
    const queryClient = createTestQueryClient();
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');

    renderHook(() => useTicketDataReleaseBuildRefresh(ticketWithReleases('ready', status)), { queryClient });
    act(() => {
      vi.advanceTimersByTime(TICKET_DATA_RELEASE_BUILD_REFRESH_MS * 2);
    });

    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ticketQueryKey, exact: true });
  });

  it('slows to the long interval for a build that outlasts the short-interval window, and keeps reloading', () => {
    const queryClient = createTestQueryClient();
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');

    renderHook(() => useTicketDataReleaseBuildRefresh(ticketWithReleases('processing')), { queryClient });
    act(() => {
      vi.advanceTimersByTime(TICKET_DATA_RELEASE_BUILD_FAST_REFRESH_WINDOW_MS);
    });
    const fastReloads = invalidateQueries.mock.calls.length;
    expect(fastReloads).toBe(TICKET_DATA_RELEASE_BUILD_FAST_REFRESH_WINDOW_MS / TICKET_DATA_RELEASE_BUILD_REFRESH_MS);

    // Past the window a short interval brings no reload; each long interval brings one.
    act(() => {
      vi.advanceTimersByTime(TICKET_DATA_RELEASE_BUILD_REFRESH_MS * 2);
    });
    expect(invalidateQueries).toHaveBeenCalledTimes(fastReloads);

    act(() => {
      vi.advanceTimersByTime(TICKET_DATA_RELEASE_BUILD_SLOW_REFRESH_MS * 3);
    });
    expect(invalidateQueries).toHaveBeenCalledTimes(fastReloads + 3);
  });

  it('does not reload a ticket whose releases are all built or failed, or that has none', () => {
    const queryClient = createTestQueryClient();
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');

    renderHook(() => useTicketDataReleaseBuildRefresh(ticketWithReleases('ready', 'failed')), { queryClient });
    renderHook(() => useTicketDataReleaseBuildRefresh(ticketWithReleases()), { queryClient });
    act(() => {
      vi.advanceTimersByTime(TICKET_DATA_RELEASE_BUILD_REFRESH_MS * 3);
    });

    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('stops reloading once the build finishes', () => {
    const queryClient = createTestQueryClient();
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
    const { rerender } = renderHook((ticket: ITicketExtended) => useTicketDataReleaseBuildRefresh(ticket), {
      queryClient,
      initialProps: ticketWithReleases('processing')
    });

    rerender(ticketWithReleases('ready'));
    act(() => {
      vi.advanceTimersByTime(TICKET_DATA_RELEASE_BUILD_REFRESH_MS * 2);
    });

    expect(invalidateQueries).not.toHaveBeenCalled();
  });
});
