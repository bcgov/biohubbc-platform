/**
 * The deepest a series can be nested: a root series is level 1.
 */
export const MAX_SERIES_DEPTH = 3;

/**
 * The most submissions a search for submissions to add to a series returns.
 */
export const MAX_ASSIGNABLE_SUBMISSION_RESULTS = 50;

/**
 * The most series a contributor's series search returns.
 */
export const MAX_SERIES_SEARCH_RESULTS = 50;

/**
 * The text between the names of a series path when the path is matched as text.
 *
 * `SERIES_PATH_SEPARATOR` in `app/src/constants/series.ts` must hold the same value: a user searches for what the app
 * displays. The value is written into raw SQL that knex callers also use, so it must contain no single quote and no
 * question mark.
 */
export const SERIES_PATH_SEPARATOR = ' / ';
