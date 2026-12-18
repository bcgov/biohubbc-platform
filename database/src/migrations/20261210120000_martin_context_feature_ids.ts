import type { Knex } from 'knex';

/**
 * Adds `martin_context.feature_ids` and `martin_context.feature_ids_built_at`: the set of features a tile context may
 * show, as a roaring bitmap of `submission_feature_id` values, and when that set was built.
 *
 * The mint builds the set in the database, in its own transaction, with the evaluator the search list uses, so the
 * map and the list agree by construction. `biohub.martin_search` then tests geometry rows against the set and
 * refuses to build a tile when the set is missing or older than Martin's tile cache expiry. A re-mint rebuilds a set
 * past that age on the same row, so a context id lives for the context's whole lifetime.
 *
 * Contexts that exist when this runs keep NULL sets. Their next tile is refused and the client re-mints, which builds
 * one; nothing is backfilled.
 *
 * `martin_context` has no journal trigger, so a rebuild does not copy the bitmap into `audit_log`.
 *
 * The `roaringbitmap` extension is installed by `20261203130000_roaringbitmap_extension.ts`.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TABLE martin_context
      ADD COLUMN feature_ids          roaringbitmap,
      ADD COLUMN feature_ids_built_at timestamptz(6),
      ADD CONSTRAINT martin_context_ck1 CHECK ((feature_ids IS NULL) = (feature_ids_built_at IS NULL));

    COMMENT ON TABLE  martin_context                      IS 'Server-side authorization state for a map Martin session. Referenced by opaque id from a tile token. Holds the search and caller identity it was minted for, and the feature set the mint built from them, which biohub.martin_search tests geometry rows against. Short-lived; only the feature set is rewritten in place.';
    COMMENT ON COLUMN martin_context.expression_id        IS 'Persisted normalized search expression, or NULL for an unfiltered browse-all session. Evaluated by the mint when it builds feature_ids.';
    COMMENT ON COLUMN martin_context.system_user_id       IS 'Caller whose authorization applies, or NULL for anonymous. Resolved by the mint when it builds feature_ids, so a revoked membership takes effect when the set is next rebuilt.';
    COMMENT ON COLUMN martin_context.record_end_date      IS 'Context expiry. Enforced at serve time: an expired context generates no tiles, whatever the token says.';
    COMMENT ON COLUMN martin_context.feature_ids          IS 'Run-optimised roaring bitmap of the submission_feature_id values this context may show: the features the search list returns for the same feature type, expression, submissions and caller. Built by the mint; NULL until built.';
    COMMENT ON COLUMN martin_context.feature_ids_built_at IS 'When feature_ids was built. biohub.martin_search refuses to build a tile once this is older than biohub.martin_feature_ids_max_age(), and a mint rebuilds the set on this row. NULL exactly when feature_ids is NULL.';
  `);
}

/**
 * Reverses {@link up}: drops the columns and restores the comments that described serve-time evaluation.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TABLE martin_context
      DROP CONSTRAINT IF EXISTS martin_context_ck1,
      DROP COLUMN IF EXISTS feature_ids_built_at,
      DROP COLUMN IF EXISTS feature_ids;

    COMMENT ON TABLE  martin_context                 IS 'Server-side authorization state for a map Martin session. Referenced by opaque id from a tile token; the persisted expression and the caller''s live authorization are evaluated by biohub.martin_search at serve time. Short-lived; rows are never updated in place.';
    COMMENT ON COLUMN martin_context.expression_id   IS 'Persisted normalized search expression, or NULL for an unfiltered browse-all session. Evaluated per candidate at serve time.';
    COMMENT ON COLUMN martin_context.system_user_id  IS 'Caller whose live authorization applies, or NULL for anonymous. The tile function re-resolves team membership on every tile, so revoking access takes effect immediately.';
    COMMENT ON COLUMN martin_context.record_end_date IS 'Context expiry. Enforced at serve time: an expired context generates no tiles, whatever the token says.';
  `);
}
