import { SERIES_PATH_SEPARATOR } from 'constants/series';
import { IBreadcrumbItem } from 'interfaces/breadcrumb.interface';
import { IContributorSubmitter } from 'interfaces/useContributorsApi.interface';
import { ISeriesPathItem, ISeriesSubmitter } from 'interfaces/useSeriesApi.interface';

/**
 * Formats a series path as text: the names from the root series down, joined by the series path separator.
 *
 * @param {ISeriesPathItem[]} path The path, root series first.
 * @returns {string} The path text, such as `Moose Monitoring / 2025`; an empty string for an empty path.
 */
export const formatSeriesPath = (path: ISeriesPathItem[]): string =>
  path.map((item) => item.name).join(SERIES_PATH_SEPARATOR);

/**
 * Builds the breadcrumbs of a series path, one per entry, root series first.
 *
 * @template T
 * @param {T[]} path The path entries to show.
 * @param {(seriesId: number) => string} buildPath Builds the page path of a series.
 * @param {(item: T) => boolean} [isLinked] Whether an entry links to its page; an entry that does not is plain text, for
 * a series the user cannot open. Every entry links when omitted.
 * @returns {IBreadcrumbItem[]} The breadcrumbs, keyed by series.
 */
export const buildSeriesBreadcrumbItems = <T extends ISeriesPathItem>(
  path: T[],
  buildPath: (seriesId: number) => string,
  isLinked: (item: T) => boolean = () => true
): IBreadcrumbItem[] =>
  path.map((item) => ({
    key: `series-${item.series_id}`,
    label: item.name,
    to: isLinked(item) ? buildPath(item.series_id) : undefined
  }));

/**
 * Builds the submitters of a new series from the members picked for its team.
 *
 * @param {string[]} guids The guids of the picked members, in the order picked.
 * @param {IContributorSubmitter[]} members The members that were offered.
 * @returns {ISeriesSubmitter[]} One submitter per picked member that is among those offered, in the order picked.
 */
export const buildSeriesSubmitters = (guids: string[], members: IContributorSubmitter[]): ISeriesSubmitter[] =>
  guids.flatMap((guid) => {
    const member = members.find((candidate) => candidate.user_guid === guid);

    return member
      ? [{ guid: member.user_guid, identifier: member.user_identifier, identitySource: member.identity_source }]
      : [];
  });
