import { SERIES_PATH_SEPARATOR } from 'constants/series';
import { ISeriesPathItem } from 'interfaces/useSeriesApi.interface';

/**
 * Formats a series path as text: the names from the root series down, joined by the series path separator.
 *
 * @param {ISeriesPathItem[]} path The path, root series first.
 * @returns {string} The path text, such as `Moose Monitoring / 2025`; an empty string for an empty path.
 */
export const formatSeriesPath = (path: ISeriesPathItem[]): string =>
  path.map((item) => item.name).join(SERIES_PATH_SEPARATOR);
