import { ApiError, ApiErrorType } from './api-error';

/**
 * BC Notify did not accept an email.
 *
 * The message is built only from fixed text, the HTTP status and BC Notify's own `message` field
 * after sanitizing, and the `errors` list is always empty. The error is returned to API clients,
 * written to logs and stored in `pgboss.job.output`, so it must never carry the API key, a
 * recipient address or the request that failed.
 *
 * @export
 * @class BcNotifyError
 * @extends {ApiError}
 */
export class BcNotifyError extends ApiError {
  static readonly brand: symbol = Symbol.for('@biohub/error/BcNotifyError');

  /** HTTP status BC Notify responded with, or null when no response was received. */
  readonly upstreamStatus: number | null;

  /**
   * @param {string} message Sanitized description of the failure.
   * @param {(number | null)} upstreamStatus HTTP status BC Notify responded with, or null when no response arrived.
   */
  constructor(message: string, upstreamStatus: number | null) {
    super(ApiErrorType.GENERAL, message);

    this.upstreamStatus = upstreamStatus;
  }
}
