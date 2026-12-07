import { useQueryClient } from '@tanstack/react-query';
import { useTicketContext } from 'hooks/useContext';
import { ITicketExtended } from 'interfaces/useTicketsApi.interface';
import { useEffect } from 'react';

/** How often the ticket is reloaded while a data release is still being built. */
export const TICKET_DATA_RELEASE_BUILD_REFRESH_MS = 5000;

/**
 * Keeps the ticket current while any of its data releases is still being built.
 *
 * A release is built by a background job after the request that staged it returns, so nothing else tells the ticket
 * when the build finishes. While any release is `pending` or `processing`, the ticket is reloaded on an interval, so
 * the release's card shows its build status and feature counts without a page reload.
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

    const interval = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: ticketQueryKey, exact: true });
    }, TICKET_DATA_RELEASE_BUILD_REFRESH_MS);

    return () => clearInterval(interval);
  }, [isBuilding, queryClient, ticketQueryKey]);
};
