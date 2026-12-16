import { Knex } from 'knex';

/**
 * The sentence in the `submission_feature_closure` table comment that compares it with its sibling derived tables,
 * as written by 20260529120000_submission_feature_closure.ts and as it reads once `security_scope_anchor` is gone.
 */
const CLOSURE_SIBLING_SENTENCE_WITH_ANCHOR =
  'The sibling derived tables (security_scope_anchor, team_security_scope) likewise omit audit columns, but they keep a surrogate primary key';
const CLOSURE_SIBLING_SENTENCE_WITHOUT_ANCHOR =
  'The sibling derived table team_security_scope likewise omits audit columns, but it keeps a surrogate primary key';

/**
 * Drops `security_scope_anchor`.
 *
 * Every access check now reads the feature-id bitmap on `security_scope` (`feature_ids`), unioned over the scopes the
 * caller's active teams hold: the API through `buildCallerGrantsQuery` and the map tiles through
 * `biohub.martin_caller_feature_ids` (procedure 03_martin_search). The bitmap build derives a scope's anchors itself
 * from the scope URN and the closure, so nothing reads or writes the anchor table.
 *
 * No function, view, trigger or foreign key depends on the table, so it is dropped without CASCADE. The
 * `submission_feature_closure` table comment names it among its sibling derived tables; that sentence is rewritten.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    DROP TABLE IF EXISTS security_scope_anchor;

    DO $comment$
    BEGIN
      EXECUTE format(
        'COMMENT ON TABLE biohub.submission_feature_closure IS %L',
        replace(
          obj_description('biohub.submission_feature_closure'::regclass, 'pg_class'),
          '${CLOSURE_SIBLING_SENTENCE_WITH_ANCHOR}',
          '${CLOSURE_SIBLING_SENTENCE_WITHOUT_ANCHOR}'
        )
      );
    END
    $comment$;
  `);
}

/**
 * Recreates `security_scope_anchor` empty, with the definition from 20260320231914_security_scopes.ts, and restores
 * the `submission_feature_closure` table comment.
 *
 * The table stays empty: rows were written by the scope anchor job and read by the map tile access check, so the API
 * and the tile procedures must also be reverted before it is filled or read again.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    CREATE TABLE security_scope_anchor (
      security_scope_anchor_id UUID DEFAULT gen_random_uuid(),
      security_scope_id UUID NOT NULL,
      anchor_submission_feature_id INTEGER NOT NULL,
      CONSTRAINT security_scope_anchor_pk PRIMARY KEY (security_scope_anchor_id),
      CONSTRAINT security_scope_anchor_fk1 FOREIGN KEY (security_scope_id) REFERENCES security_scope(security_scope_id),
      CONSTRAINT security_scope_anchor_fk2 FOREIGN KEY (anchor_submission_feature_id) REFERENCES submission_feature(submission_feature_id)
    );

    CREATE UNIQUE INDEX security_scope_anchor_uk1 ON security_scope_anchor(security_scope_id, anchor_submission_feature_id);
    CREATE INDEX security_scope_anchor_idx1 ON security_scope_anchor(anchor_submission_feature_id);

    COMMENT ON TABLE security_scope_anchor IS 'Binds a security scope to its anchor features — the top-level nodes of secured subtrees that match the scope URN. Anchors are security roots, not expanded descendants. A wildcard scope anchors at the roots; the walk-up search strategy checks from candidates up to anchors, never expanding down.';
    COMMENT ON COLUMN security_scope_anchor.security_scope_anchor_id IS 'System generated surrogate primary key identifier.';
    COMMENT ON COLUMN security_scope_anchor.security_scope_id IS 'Foreign key to the security_scope table.';
    COMMENT ON COLUMN security_scope_anchor.anchor_submission_feature_id IS 'Foreign key to the submission_feature table. The root of a secured subtree covered by this scope.';

    DO $comment$
    BEGIN
      EXECUTE format(
        'COMMENT ON TABLE biohub.submission_feature_closure IS %L',
        replace(
          obj_description('biohub.submission_feature_closure'::regclass, 'pg_class'),
          '${CLOSURE_SIBLING_SENTENCE_WITHOUT_ANCHOR}',
          '${CLOSURE_SIBLING_SENTENCE_WITH_ANCHOR}'
        )
      );
    END
    $comment$;
  `);
}
