import axios, { AxiosResponse } from 'axios';
import { ApiGeneralError } from '../errors/api-error';
import { BcNotifyError } from '../errors/bc-notify-error';
import { getBcNotifyConfig } from '../utils/bc-notify-config';
import { getLogger } from '../utils/logger';

const defaultLog = getLogger('services/bc-notify-service');

/** BC Notify's endpoint for sending a notification with inline content. */
const NOTIFY_SIMPLE_PATH = '/api/v1/notifysimple';

/** The only status BC Notify answers an accepted send with. */
const ACCEPTED_STATUS = 202;

/** Longest upstream message carried into an error. */
const MAX_UPSTREAM_MESSAGE_LENGTH = 200;

/** Replaces anything in an upstream message that could be an address or the key. */
const REDACTED = '[redacted]';

/** Axios error codes that mean the request timed out. */
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT']);

/** Shape of an error code (`ECONNREFUSED`, `ERR_BAD_RESPONSE`); anything else is not repeated. */
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * Mutable dependency bag used by tests to avoid stubbing module namespace exports under ESM.
 */
export const bcNotifyServiceDependencies = {
  post: axios.post
};

/**
 * A plain-text email for BC Notify to deliver.
 */
export interface BcNotifyEmail {
  /** Addresses the email is sent to. */
  recipients: string[];
  /** Subject line. */
  subject: string;
  /** Plain-text body, sent as written. */
  body: string;
}

/**
 * Read a string-valued field from a response body of unknown shape.
 *
 * @param {unknown} data Response body.
 * @param {string} field Field name.
 * @return {*}  {(string | null)} The value, or null when the body is not an object or the field is not a string.
 */
const findStringField = (data: unknown, field: string): string | null => {
  if (typeof data !== 'object' || data === null) {
    return null;
  }

  const value = (data as Record<string, unknown>)[field];

  return typeof value === 'string' ? value : null;
};

/**
 * Make an upstream message safe to repeat in an error.
 *
 * BC Notify's messages can echo the request (a safelist rejection names the blocked recipients),
 * so the key and every whitespace-delimited token containing `@` are replaced before the message
 * is shortened.
 *
 * @param {string} message The upstream `message` field.
 * @param {string} apiKey The configured API key.
 * @return {*}  {string} The sanitized message, possibly empty.
 */
const sanitizeUpstreamMessage = (message: string, apiKey: string): string => {
  const sanitized = message
    .replaceAll(apiKey, REDACTED)
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => (word.includes('@') ? REDACTED : word))
    .join(' ');

  return sanitized.length > MAX_UPSTREAM_MESSAGE_LENGTH
    ? `${sanitized.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH)}...`
    : sanitized;
};

/**
 * Describe a request that received no response.
 *
 * Only the error's code is read. Its message, config and request are left alone because an axios
 * error carries the request headers (the key) and body (the recipients).
 *
 * @param {unknown} error What the HTTP call rejected with.
 * @param {number} timeoutMs The timeout the request was made with.
 * @return {*}  {string}
 */
const describeTransportFailure = (error: unknown, timeoutMs: number): string => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : null;

  if (code && TIMEOUT_CODES.has(code)) {
    return `BC Notify request timed out after ${timeoutMs} ms`;
  }

  if (code && ERROR_CODE_PATTERN.test(code)) {
    return `BC Notify request failed: ${code}`;
  }

  return 'BC Notify request failed';
};

/**
 * Sends email through BC Notify.
 *
 * @export
 * @class BcNotifyService
 */
export class BcNotifyService {
  /**
   * Send a plain-text email and return the id BC Notify assigned to it.
   *
   * BC Notify accepts the email for asynchronous delivery: a returned id means accepted, not
   * delivered. An identical email sent again within BC Notify's deduplication window is answered
   * with the original id and is not delivered twice. Each call makes one attempt.
   *
   * @param {BcNotifyEmail} email The recipients, subject and body.
   * @throws {ApiGeneralError} If there are no recipients, or the subject or body is blank.
   * @throws {Error} If BC Notify is not configured (naming the missing variable).
   * @throws {BcNotifyError} If the request fails, times out, or BC Notify does not accept the email.
   * @return {*}  {Promise<string>} The `notifyId` of the accepted email.
   * @memberof BcNotifyService
   */
  async sendEmail(email: BcNotifyEmail): Promise<string> {
    if (email.recipients.length === 0) {
      throw new ApiGeneralError('An email needs at least one recipient');
    }

    if (!email.subject.trim() || !email.body.trim()) {
      throw new ApiGeneralError('An email needs a subject and a body');
    }

    const { apiUrl, apiKey, requestTimeoutMs } = getBcNotifyConfig();

    let response: AxiosResponse<unknown>;

    try {
      response = await bcNotifyServiceDependencies.post<unknown>(
        `${apiUrl}${NOTIFY_SIMPLE_PATH}`,
        {
          email: {
            recipients: { to: email.recipients },
            content: { subject: email.subject, body: email.body, bodyType: 'text' }
          }
        },
        {
          headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
          timeout: requestTimeoutMs,
          // Every response is inspected below, so a rejection here only ever means no response arrived.
          validateStatus: () => true,
          // A redirect would carry the key to wherever it points.
          maxRedirects: 0
        }
      );
    } catch (error) {
      throw new BcNotifyError(describeTransportFailure(error, requestTimeoutMs), null);
    }

    if (response.status !== ACCEPTED_STATUS) {
      const upstreamMessage = findStringField(response.data, 'message');
      const detail = upstreamMessage ? sanitizeUpstreamMessage(upstreamMessage, apiKey) : '';

      throw new BcNotifyError(
        `BC Notify responded with status ${response.status}: ${detail || 'no message returned'}`,
        response.status
      );
    }

    const notifyId = findStringField(response.data, 'notifyId');

    if (!notifyId) {
      throw new BcNotifyError('BC Notify accepted the email without returning a notifyId', response.status);
    }

    defaultLog.debug({
      label: 'sendEmail',
      message: 'BC Notify accepted the email',
      notifyId,
      duplicate: (response.data as Record<string, unknown>).duplicate === true,
      addressCount: email.recipients.length
    });

    return notifyId;
  }
}
