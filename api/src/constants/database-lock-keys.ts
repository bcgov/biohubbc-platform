/**
 * Shared advisory-lock key definitions.
 *
 * Postgres advisory locks are keyed on bigints; the conventions here hash a prefixed
 * string with `hashtextextended(text, seed)`. Existing seeds in use: 1 (per-upload
 * closure recompute, legacy), 2 (per-upload security screening). Seed 3 is the
 * per-submission active-state lock. Seed 4 is the per-upload ingestion lock. Seed 5 is the
 * per-submission security coverage lock. Seed 6 is the per-upload security assignment lock.
 */

/**
 * Prefix for the per-submission active-state advisory lock.
 *
 * Serializes every writer of a submission's published feature state and its derived
 * closure: upload activation and closure recompute jobs both take the blocking form so
 * a recompute queued behind an activation always runs, and rebuilds from the activated state.
 *
 * Use with {@link SUBMISSION_ACTIVE_STATE_LOCK_SEED} as
 * `hashtextextended('<prefix>:' || submission_id, seed)`.
 */
export const SUBMISSION_ACTIVE_STATE_LOCK_PREFIX = 'submission-feature-active-state';

/**
 * Hash seed for the per-submission active-state advisory lock.
 */
export const SUBMISSION_ACTIVE_STATE_LOCK_SEED = 3;

/**
 * Prefix for the per-upload ingestion advisory lock.
 *
 * Held for the full process stage so an expired-and-retried ingestion job cannot delete or
 * insert rows for an upload while an earlier attempt is still streaming its archive.
 *
 * Use with {@link SUBMISSION_UPLOAD_INGESTION_LOCK_SEED} as
 * `hashtextextended('<prefix>:' || submission_upload_id, seed)`.
 */
export const SUBMISSION_UPLOAD_INGESTION_LOCK_PREFIX = 'submission-upload-ingestion';

/**
 * Hash seed for the per-upload ingestion advisory lock.
 */
export const SUBMISSION_UPLOAD_INGESTION_LOCK_SEED = 4;

/**
 * Prefix for the per-submission security coverage advisory lock.
 *
 * Guards the coverage stored on `submission_upload_security_assignment`, which is computed from a submission's
 * security assignments and its closure. Assignment writers take it shared, so they do not wait for each other
 * on it. The closure job takes it exclusive to recompute the whole submission, which keeps every assignment
 * writer out until the job commits.
 *
 * Use with {@link SECURITY_COVERAGE_LOCK_SEED} as
 * `hashtextextended('<prefix>:' || submission_id, seed)`.
 */
export const SECURITY_COVERAGE_LOCK_PREFIX = 'submission-security-coverage';

/**
 * Hash seed for the per-submission security coverage advisory lock.
 */
export const SECURITY_COVERAGE_LOCK_SEED = 5;

/**
 * Prefix for the per-upload security assignment advisory lock.
 *
 * Serialises every writer of an upload's assignment bitmaps (`submission_upload_security_assignment`): review add,
 * remove and reset, automatic screening and the successor copy. Each of them reads the upload's bitmaps and writes
 * them back, and nothing in the table keeps a feature in one source's bitmap per rule, so two that ran together
 * could both add the same feature, or one could write back a feature the other had just removed. Ingestion takes it
 * too, before it deletes an upload's never-published features, so no rule is added to a feature being deleted.
 * Always taken exclusive. A writer takes it after the coverage lock ({@link SECURITY_COVERAGE_LOCK_PREFIX}); the
 * ingestion delete does not take the coverage lock.
 *
 * Use with {@link SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED} as
 * `hashtextextended('<prefix>:' || submission_upload_id, seed)`.
 */
export const SECURITY_ASSIGNMENT_UPLOAD_LOCK_PREFIX = 'submission-upload-security-assignment';

/**
 * Hash seed for the per-upload security assignment advisory lock.
 */
export const SECURITY_ASSIGNMENT_UPLOAD_LOCK_SEED = 6;
