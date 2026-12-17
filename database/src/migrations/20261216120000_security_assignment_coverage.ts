import type { Knex } from 'knex';

/**
 * Adds `submission_upload_security_assignment.coverage_feature_ids`: the row's assigned features plus all their current
 * descendants, stored as a roaring bitmap, and backfills it for every existing row.
 *
 * A feature is secured when it or an ancestor carries an assignment, and every reader works that out by walking the
 * closure for each feature it considers. Storing the descendants with the assignment lets a later change answer the
 * same question by set membership. Nothing reads the column yet.
 *
 * Coverage is read from `submission_feature_closure`, which holds current features only, across all of a submission's
 * uploads. An assigned feature that is not current is therefore left out, and so is every feature of a submission whose
 * closure is missing: its rows get an empty bitmap, and the closure rebuild has to recompute them. The row's dates are
 * not applied, so a reader must apply them.
 *
 * The backfill goes through the submissions one at a time, but in the same transaction as the column add, so
 * `submission_upload_security_assignment` is locked against reads and writes until every submission is done. Pending
 * migrations run in one transaction, so locks taken by an earlier one in the same release are held through this
 * backfill too. Time them together on a production-sized copy before release.
 *
 * The backfill has to be checked, and re-run where rows differ, once the last API and queue pod of the previous release
 * has stopped: until then an old pod can change an assigned set or rebuild a closure without recomputing coverage, and
 * nothing marks the row. Do it before any reader uses the column, because a secured feature missing from coverage would
 * read as unsecured. A re-run writes only the rows whose coverage differs.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ----------------------------------------------------------------------------------------
    -- 1. Add the nullable coverage column.
    --
    -- Nullable with no default, so that a row nobody has computed reads as not computed, and
    -- not as covering nothing.
    ----------------------------------------------------------------------------------------
    ALTER TABLE submission_upload_security_assignment ADD COLUMN coverage_feature_ids roaringbitmap;

    COMMENT ON COLUMN submission_upload_security_assignment.coverage_feature_ids IS 'Run-optimised roaring bitmap of the submission_feature_id values this row secures: the assigned features plus their current descendants of any feature type, in any upload of the submission. Derived from assigned_feature_ids and submission_feature_closure. NULL means not computed. The record dates are not applied. A feature missing from it is not proven unsecured while the closure of the submission is missing.';

    ----------------------------------------------------------------------------------------
    -- 2. Backfill the coverage of every row, one submission at a time.
    --
    -- Every row counts, whatever its dates. The audit trigger stamps each row that is
    -- written, so a row that already holds its coverage is skipped.
    --
    -- Keep it one statement, with nothing else between the markers: the markers let the
    -- statement be lifted out and run by itself when it is checked, timed or used as a repair.
    --
    -- A repair must first run LOCK TABLE submission_upload_security_assignment IN EXCLUSIVE MODE
    -- in the same transaction, with the search path set as above. Here the ALTER TABLE holds the
    -- table. Without a table lock, a closure rebuild running beside the repair skips the rows the
    -- repair is writing, and they keep coverage computed from the old closure.
    ----------------------------------------------------------------------------------------

    -- BACKFILL:BEGIN
    DO $$
    DECLARE
      v_submission_id integer;
    BEGIN
      FOR v_submission_id IN
        SELECT DISTINCT su.submission_id
        FROM submission_upload_security_assignment r
        JOIN submission_upload su ON su.submission_upload_id = r.submission_upload_id
        ORDER BY su.submission_id
      LOOP
        -- MATERIALIZED: otherwise the bitmap is computed twice, once to compare and once to store.
        WITH fresh AS MATERIALIZED (
          SELECT
            r.submission_upload_security_assignment_id,
            r.assigned_feature_ids,
            -- The closure's self-loops bring in the assigned features themselves.
            rb_runoptimize(COALESCE((
              SELECT rb_build_agg(c.source_submission_feature_id)
              FROM rb_iterate(r.assigned_feature_ids) AS assigned(submission_feature_id)
              JOIN submission_feature_closure c
                ON c.target_submission_feature_id = assigned.submission_feature_id
               AND c.is_ancestor = true
            ), rb_build('{}'::integer[]))) AS coverage_feature_ids
          FROM submission_upload_security_assignment r
          JOIN submission_upload su ON su.submission_upload_id = r.submission_upload_id
          WHERE su.submission_id = v_submission_id
        )
        UPDATE submission_upload_security_assignment t
        SET coverage_feature_ids = fresh.coverage_feature_ids
        FROM fresh
        WHERE t.submission_upload_security_assignment_id = fresh.submission_upload_security_assignment_id
          AND t.coverage_feature_ids IS DISTINCT FROM fresh.coverage_feature_ids
          -- Never store coverage computed from an assigned set that has changed since it was read.
          AND t.assigned_feature_ids = fresh.assigned_feature_ids;
      END LOOP;
    END $$;
    -- BACKFILL:END
  `);
}

/**
 * Reverses {@link up}: drops the column. Coverage is derived from `assigned_feature_ids` and
 * `submission_feature_closure`, which this migration does not change, so nothing is lost.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TABLE submission_upload_security_assignment DROP COLUMN IF EXISTS coverage_feature_ids;
  `);
}
