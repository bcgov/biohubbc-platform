import { getOptionalEnv, getPositiveWholeNumberEnv } from './env-utils';
import { getUnique } from './unique';

/** Default longest wait for one BC Notify response, milliseconds. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/**
 * Longest allowed wait for one BC Notify response, milliseconds.
 *
 * A queued notification job expires, and is retried, after `TICKET_CREATED_NOTIFICATION_EXPIRE_SECONDS`
 * whether or not its send has finished, so one send must always end well inside that expiry.
 */
export const BC_NOTIFY_MAX_REQUEST_TIMEOUT_MS = 60000;

/** Most `to` recipients BC Notify accepts on one email. */
export const BC_NOTIFY_MAX_RECIPIENTS = 100;

/** Hosts that may be reached over plain http, for a gateway running on the developer's machine. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface BcNotifyConfig {
  /** Origin (and optional path prefix) of the BC Notify gateway, with no trailing slash. */
  apiUrl: string;
  /** API key issued by the BC Notify tenant; sent as the `X-API-KEY` header. */
  apiKey: string;
  /** Longest wait for one BC Notify response, milliseconds. */
  requestTimeoutMs: number;
}

/**
 * Parse the BC Notify base URL.
 *
 * The URL carries the API key's destination, so it must be https: a plain http URL would send the
 * key in clear text. The value is not echoed in the error, since a malformed URL can embed
 * credentials.
 *
 * @param {string} raw The configured value.
 * @throws {Error} If the value is not an absolute https URL without credentials, query or fragment.
 * @return {*}  {string} The URL with any trailing slash removed.
 */
const parseApiUrl = (raw: string): string => {
  const invalid = new Error(
    'BC_NOTIFY_API_URL must be an absolute https URL without credentials, a query or a fragment'
  );

  if (!URL.canParse(raw)) {
    throw invalid;
  }

  const url = new URL(raw);
  const isSecure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));

  if (!isSecure || url.username || url.password || url.search || url.hash) {
    throw invalid;
  }

  let pathname = url.pathname;

  while (pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }

  return `${url.origin}${pathname}`;
};

/**
 * Read the request timeout, capped at `BC_NOTIFY_MAX_REQUEST_TIMEOUT_MS`.
 *
 * @throws {Error} If the value is not a positive whole number or exceeds the cap.
 * @return {*}  {number} Milliseconds.
 */
const readRequestTimeoutMs = (): number => {
  const timeoutMs = getPositiveWholeNumberEnv('BC_NOTIFY_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS);

  if (timeoutMs > BC_NOTIFY_MAX_REQUEST_TIMEOUT_MS) {
    throw new Error(
      `BC_NOTIFY_REQUEST_TIMEOUT_MS must be at most ${BC_NOTIFY_MAX_REQUEST_TIMEOUT_MS}, received: ${timeoutMs}`
    );
  }

  return timeoutMs;
};

/**
 * Whether a value has the shape of an email address: one `@` between a non-empty local part and a
 * dotted domain, with no whitespace. BC Notify validates addresses fully; this only catches a
 * configuration typo before it reaches every send.
 *
 * @param {string} value Candidate address.
 * @return {*}  {boolean}
 */
const isEmailAddressShape = (value: string): boolean => {
  const parts = value.split('@');

  if (parts.length !== 2 || /\s/.test(value)) {
    return false;
  }

  const [localPart, domain] = parts;

  return localPart.length > 0 && domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.');
};

/**
 * Read the BC Notify connection settings.
 *
 * Email is an optional integration: the API and the queue start without it, and only a send needs
 * these values, so they are read when a send is made. `validateBcNotifyConfig` checks at startup
 * that whatever is set is usable.
 *
 * @throws {Error} If the URL or the key is not set (naming each missing variable), or a value is unusable.
 * @return {*}  {BcNotifyConfig}
 */
export const getBcNotifyConfig = (): BcNotifyConfig => {
  const rawUrl = getOptionalEnv('BC_NOTIFY_API_URL');
  const apiKey = getOptionalEnv('BC_NOTIFY_API_KEY');

  if (!rawUrl || !apiKey) {
    const missing = [
      { name: 'BC_NOTIFY_API_URL', value: rawUrl },
      { name: 'BC_NOTIFY_API_KEY', value: apiKey }
    ]
      .filter(({ value }) => !value)
      .map(({ name }) => name);

    throw new Error(`Missing BC Notify configuration: ${missing.join(', ')}`);
  }

  return {
    apiUrl: parseApiUrl(rawUrl),
    apiKey,
    requestTimeoutMs: readRequestTimeoutMs()
  };
};

/**
 * Read the administrators' email addresses from `BC_NOTIFY_ADMIN_RECIPIENTS`.
 *
 * The variable is a comma-separated list. Entries are trimmed and de-duplicated; an unset or empty
 * variable means no administrator is emailed. Errors name an entry by position, never by value, so
 * an address never reaches a log line.
 *
 * @throws {Error} If an entry is not an email address, or the list exceeds what BC Notify accepts.
 * @return {*}  {string[]} The addresses, in the order given.
 */
export const getBcNotifyAdminRecipients = (): string[] => {
  const raw = getOptionalEnv('BC_NOTIFY_ADMIN_RECIPIENTS');

  if (raw === undefined) {
    return [];
  }

  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const invalidIndex = entries.findIndex((entry) => !isEmailAddressShape(entry));

  if (invalidIndex !== -1) {
    throw new Error(`BC_NOTIFY_ADMIN_RECIPIENTS entry ${invalidIndex + 1} is not an email address`);
  }

  const recipients = getUnique(entries);

  if (recipients.length > BC_NOTIFY_MAX_RECIPIENTS) {
    throw new Error(
      `BC_NOTIFY_ADMIN_RECIPIENTS lists ${recipients.length} addresses; BC Notify accepts at most ${BC_NOTIFY_MAX_RECIPIENTS}`
    );
  }

  return recipients;
};

/**
 * Check at startup that every BC Notify value that is set is usable.
 *
 * Unset values pass, since email is optional and a missing URL or key fails only the send that
 * needs it. A value that is set but unusable (a malformed URL, timeout or address) fails the
 * rollout instead of every later send.
 *
 * @throws {Error} If a set value is unusable.
 * @return {*}  {void}
 */
export const validateBcNotifyConfig = (): void => {
  const rawUrl = getOptionalEnv('BC_NOTIFY_API_URL');

  if (rawUrl) {
    parseApiUrl(rawUrl);
  }

  readRequestTimeoutMs();
  getBcNotifyAdminRecipients();
};
