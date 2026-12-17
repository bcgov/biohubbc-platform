import type { SearchFeatureSecurityContext } from '../models/search';
import { getNumberEnv } from '../utils/env-utils';

/**
 * Anchor rows processed per keyset page in security-scope anchor maintenance.
 */
export const SECURITY_SCOPE_ANCHOR_BATCH_SIZE = getNumberEnv('SECURITY_SCOPE_ANCHOR_BATCH_SIZE', 5000);

/**
 * Submissions per transaction in a full build of a security scope's feature bitmap. The scope's row is
 * locked for one batch at a time, so this bounds how long a request can wait behind a build; each batch
 * that changes the bitmap rewrites it once.
 */
export const SECURITY_SCOPE_BITMAP_BATCH_SIZE = getNumberEnv('SECURITY_SCOPE_BITMAP_BATCH_SIZE', 100);

/** Default visibility context for searches without an authenticated caller. */
export const ANONYMOUS_SEARCH_FEATURE_SECURITY_CONTEXT: SearchFeatureSecurityContext = { type: 'anonymous' };

/**
 * How long a request waits for a `security_scope` row lock before it gives up.
 *
 * Bitmap writers hold a scope's row for one batch of submissions, and requests for their own
 * transaction. A request that needs the same row fails after this long and is answered with a retry
 * message, instead of waiting past the gateway's timeout. A PostgreSQL interval, used in `SET LOCAL lock_timeout`.
 */
export const SECURITY_SCOPE_LOCK_TIMEOUT = '5s';

/**
 * How long a request that changes security assignments waits for a lock before it gives up.
 *
 * The wait is for the submission's coverage lock, when the closure job holds it or is queued for it, or for an
 * assignment row another writer is changing. The request fails after this long and is answered with a retry
 * message, instead of waiting past the gateway's timeout. A PostgreSQL interval, used in `SET LOCAL lock_timeout`.
 */
export const SECURITY_COVERAGE_LOCK_TIMEOUT = '5s';
