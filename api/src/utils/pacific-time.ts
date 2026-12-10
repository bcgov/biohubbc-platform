/**
 * Formats instants in British Columbia's time zone.
 *
 * Built from `formatToParts` rather than a locale string, so the output does not change with the
 * ICU version (which varies its punctuation and spacing) or with the process's `TZ`.
 */
const PACIFIC_TIME_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Vancouver',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

/**
 * Format an instant as `YYYY-MM-DD HH:mm Pacific Time`, in British Columbia's time zone.
 *
 * "Pacific Time" covers both standard and daylight time, so the label does not depend on which
 * offset applies on the date.
 *
 * @param {Date} date The instant to format.
 * @throws {TypeError} If the date is invalid.
 * @return {*}  {string}
 */
export const formatPacificTime = (date: Date): string => {
  if (Number.isNaN(date.getTime())) {
    throw new TypeError('Cannot format an invalid date');
  }

  const parts = Object.fromEntries(PACIFIC_TIME_FORMAT.formatToParts(date).map(({ type, value }) => [type, value]));

  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} Pacific Time`;
};
