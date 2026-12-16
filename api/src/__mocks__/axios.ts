import { AxiosHeaders, AxiosResponse } from 'axios';

/**
 * Builds an axios response carrying `data`, for stubbing HTTP calls that resolve an
 * `AxiosResponse`.
 *
 * @template T The response body type.
 * @param {T} data The response body.
 * @param {number} [status=200] The response status.
 * @return {*}  {AxiosResponse<T>} A response with empty headers.
 */
export const mockAxiosResponse = <T>(data: T, status = 200): AxiosResponse<T> => ({
  data,
  status,
  statusText: 'OK',
  headers: {},
  config: { headers: new AxiosHeaders() }
});
