import type { SearchFeatureSecurityContext } from '../models/search';
import { getNumberEnv } from '../utils/env-utils';

/**
 * Anchor rows processed per keyset page in security-scope anchor maintenance.
 */
export const SECURITY_SCOPE_ANCHOR_BATCH_SIZE = getNumberEnv('SECURITY_SCOPE_ANCHOR_BATCH_SIZE', 5000);

/** Default visibility context for searches without an authenticated caller. */
export const ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT: SearchFeatureSecurityContext = { type: 'anonymous' };

/**
 * How long a request waits for a `security_scope` row lock before it gives up.
 *
 * A bitmap build holds a scope's row for the whole build. A request that needs the same row fails
 * after this long and is answered with a retry message, instead of waiting past the gateway's
 * timeout. A PostgreSQL interval, used in `SET LOCAL lock_timeout`.
 */
export const SECURITY_SCOPE_LOCK_TIMEOUT = '5s';
