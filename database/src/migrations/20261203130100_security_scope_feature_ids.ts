import { Knex } from 'knex';
import { buildScopeFeatureBitmapUpdateSql } from '../utils/scope-feature-bitmap';

/**
 * Adds `security_scope.feature_ids`: the set of `submission_feature_id` values a scope grants, stored as a roaring
 * bitmap, and backfills it for existing scopes.
 *
 * A later change can then check access by set membership instead of walking closure ancestry to an anchor. Scopes
 * referenced by an active allow statement of an active approved policy are backfilled; a scope that covers no
 * feature gets an empty bitmap, and every other scope is left null.
 *
 * The backfill runs in the same transaction as the column add, so `security_scope` is locked against reads until
 * it finishes. Time this migration on a production-sized copy before release.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ----------------------------------------------------------------------------------------
    -- 1. Install the roaring bitmap type and functions.
    ----------------------------------------------------------------------------------------
    CREATE EXTENSION IF NOT EXISTS roaringbitmap WITH SCHEMA public;

    ----------------------------------------------------------------------------------------
    -- 2. Add the nullable bitmap column.
    ----------------------------------------------------------------------------------------
    ALTER TABLE security_scope ADD COLUMN feature_ids roaringbitmap;

    COMMENT ON COLUMN security_scope.feature_ids IS 'Run-optimised roaring bitmap of the submission_feature_id values this scope grants: its anchors and their available (current, closure-built) descendants. Derived from policy, security and closure data. NULL when it has never been built.';

    ----------------------------------------------------------------------------------------
    -- 3. Backfill existing scopes (steps 4 and 5).
    --
    -- A scope's bitmap holds its anchors and their available descendants of any feature type.
    -- The anchor rules are built by buildScopeFeatureBitmapUpdateSql (database/src/utils), which
    -- mirrors SecurityScopeRepository.buildScopeFeatureIdsQuery in the api.
    --
    -- The backfill is two statements so that a scope naming a submission reads only that
    -- submission's features, through the (submission_id, submission_feature_id) index. They
    -- differ only in that predicate and in which scopes they update.
    --
    -- Only scopes with an active allow statement of an active approved policy are written.
    -- Updating feature_ids alone fires no trigger.
    ----------------------------------------------------------------------------------------

    ----------------------------------------------------------------------------------------
    -- 4. Backfill the scopes that name a submission.
    ----------------------------------------------------------------------------------------
    ${buildScopeFeatureBitmapUpdateSql('scopes-naming-a-submission')};

    ----------------------------------------------------------------------------------------
    -- 5. Backfill the scopes that cover every submission.
    ----------------------------------------------------------------------------------------
    ${buildScopeFeatureBitmapUpdateSql('scopes-covering-every-submission')};
  `);
}

/**
 * Reverses {@link up}: drops the column. The roaringbitmap extension stays installed, as other objects may come to
 * use it.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TABLE security_scope DROP COLUMN IF EXISTS feature_ids;
  `);
}
