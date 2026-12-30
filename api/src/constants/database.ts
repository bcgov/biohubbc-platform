/**
 * The largest id an `integer` primary key can hold. The database raises an error, rather than finding no row, for a
 * larger one, so a request field that takes an id is bounded by it.
 */
export const MAX_INTEGER_ID = 2147483647;

/**
 * The identity source of the authenticated user.
 *
 * @export
 * @enum {number}
 */
export enum SYSTEM_IDENTITY_SOURCE {
  /**
   * Human users authenticating via IDIR.
   */
  IDIR = 'IDIR',
  /**
   * Human users authenticating via BCeID Basic.
   */
  BCEID_BASIC = 'BCEIDBASIC',
  /**
   * Human users authenticating via BCeID Business.
   */
  BCEID_BUSINESS = 'BCEIDBUSINESS',
  /**
   * External machine users (ie: keycloak service client users for external platform applications).
   */
  SYSTEM = 'SYSTEM',
  /**
   * Internal machine users (ie: postgres, biohub_api).
   */
  DATABASE = 'DATABASE'
}
