import { useQueryClient } from '@tanstack/react-query';
import { useTicketContext } from 'hooks/useContext';
import { ITicketExtended } from 'interfaces/useTicketsApi.interface';
import { useEffect } from 'react';

/** How often the ticket is reloaded while a data release is still being built. */
export const TICKET_DATA_RELEASE_BUILD_REFRESH_MS = 5000;

/** How long the ticket is reloaded at the short interval before it slows to the long one. */
export const TICKET_DATA_RELEASE_BUILD_FAST_REFRESH_WINDOW_MS = 5 * 60 * 1000;

/** How often the ticket is reloaded for a build that has outlasted the short-interval window. */
export const TICKET_DATA_RELEASE_BUILD_SLOW_REFRESH_MS = 60 * 1000;

/**
 * Keeps the ticket current while any of its data releases is still being built.
 *
 * A release is built by a background job after the request that staged it returns, so nothing else tells the ticket
 * when the build finishes. While any release is `pending` or `processing`, the ticket is reloaded on an interval, so
 * the release's card shows its build status and feature counts without a page reload. A build that
 * outlasts `TICKET_DATA_RELEASE_BUILD_FAST_REFRESH_WINDOW_MS` is reloaded at the slower interval until it ends, so a
 * long build, or one that fails after its retries, still reaches the card, and a build that hangs costs one reload a
 * minute.
 *
 * @param {ITicketExtended} ticket Ticket shown on the timeline.
 * @returns {void}
 */
export const useTicketDataReleaseBuildRefresh = (ticket: ITicketExtended): void => {
  const queryClient = useQueryClient();
  const { ticketQueryKey } = useTicketContext();
  const isBuilding = ticket.download_versions.some(
    (release) => release.status === 'pending' || release.status === 'processing'
  );

  useEffect(() => {
    if (!isBuilding) {
      return;
    }

    const slowAfter = Date.now() + TICKET_DATA_RELEASE_BUILD_FAST_REFRESH_WINDOW_MS;
    let timeout: ReturnType<typeof setTimeout>;

    const scheduleRefresh = () => {
      const delay =
        Date.now() < slowAfter ? TICKET_DATA_RELEASE_BUILD_REFRESH_MS : TICKET_DATA_RELEASE_BUILD_SLOW_REFRESH_MS;

      timeout = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ticketQueryKey, exact: true });
        scheduleRefresh();
      }, delay);
    };
    scheduleRefresh();

    return () => clearTimeout(timeout);
  }, [isBuilding, queryClient, ticketQueryKey]);
};
