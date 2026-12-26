/** The longest name a series can have, as the API and the database accept it. */
export const SERIES_NAME_MAX_LENGTH = 200;

/** The longest description a series can have, as the API and the database accept it. */
export const SERIES_DESCRIPTION_MAX_LENGTH = 3000;

/**
 * The text between the names of a series path, as in `Moose Monitoring / 2025`. It must equal `SERIES_PATH_SEPARATOR`
 * in `api/src/constants/series.ts`: the API matches a search keyword against names joined by that value, and users type
 * what the app shows.
 */
export const SERIES_PATH_SEPARATOR = ' / ';

/** The longest keyword the API accepts when searching for submissions to file in a series. */
export const ASSIGNABLE_SUBMISSION_KEYWORD_MAX_LENGTH = 200;

/** The longest keyword the API accepts when searching series by their path. */
export const SERIES_SEARCH_KEYWORD_MAX_LENGTH = 200;

/** The most submitters the API accepts for a new series. */
export const SERIES_SUBMITTERS_MAX_COUNT = 100;
