import type { Knex } from 'knex';

/**
 * Adds `submission_upload_security_assignment`: the features of one upload that carry one security rule from one
 * source, stored as a roaring bitmap, and backfills it from `submission_feature_security`.
 *
 * One `submission_feature_security` row per feature and rule grows with the upload: securing a million features under
 * one rule writes a million rows. The same assignments held as one bitmap row per upload, rule and source stay small
 * (a consecutive range of 100,000 ids is under 1 KB once run-optimised). `submission_feature_security` remains the
 * source of truth: its writers keep this table in step, and nothing reads this table yet.
 *
 * The source is the review or the screening event the feature's row names. A row with neither is kept under a row
 * with both source columns null, so uniqueness is one `NULLS NOT DISTINCT` constraint over the upload, the rule and
 * both source columns.
 *
 * The backfill preserves, for every existing `submission_feature_security` row, its feature under its upload, rule and
 * source. Rows that share those are merged into one bitmap row with the earliest of their effective dates, and an
 * end date only when every merged row has one (then the latest), so a bitmap row is never in effect for less time than
 * one of its rows. The backfill only adds: it can be re-run, and a re-run that finds nothing new writes nothing.
 *
 * The backfill reads `submission_feature_security` once, in the same transaction as the table's creation. Adding the
 * foreign keys locks `submission_upload`, `security_rule`, `submission_upload_review` and `submission_upload_security`
 * against writes (not reads) until that transaction commits, so uploads, reviews and screening wait for as long as the
 * backfill runs. Time this migration on a production-sized copy before release.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ----------------------------------------------------------------------------------------
    -- 1. Create the security assignment bitmap table.
    ----------------------------------------------------------------------------------------
    CREATE TABLE submission_upload_security_assignment (
      submission_upload_security_assignment_id   integer           GENERATED ALWAYS AS IDENTITY (START WITH 1 INCREMENT BY 1),
      submission_upload_id                       uuid              NOT NULL,
      security_rule_id                           integer           NOT NULL,
      submission_upload_review_id                uuid,
      submission_upload_security_id              integer,
      assigned_feature_ids                       roaringbitmap     NOT NULL,
      record_effective_date                      date              DEFAULT now() NOT NULL,
      record_end_date                            date,
      create_date                                timestamptz(6)    DEFAULT now() NOT NULL,
      create_user                                integer           NOT NULL,
      update_date                                timestamptz(6),
      update_user                                integer,
      revision_count                             integer           DEFAULT 0 NOT NULL,
      CONSTRAINT submission_upload_security_assignment_pk PRIMARY KEY (submission_upload_security_assignment_id)
    );

    COMMENT ON TABLE submission_upload_security_assignment IS 'The features of one submission upload that are directly assigned one security rule by one source (a review, a screening event, or neither), as a roaring bitmap. Kept in step with submission_feature_security, which remains the source of truth.';
    COMMENT ON COLUMN submission_upload_security_assignment.submission_upload_security_assignment_id IS 'System generated surrogate primary key identifier.';
    COMMENT ON COLUMN submission_upload_security_assignment.submission_upload_id IS 'Foreign key to the submission_upload table: the upload the assigned features belong to.';
    COMMENT ON COLUMN submission_upload_security_assignment.security_rule_id IS 'Foreign key to the security_rule table: the rule assigned to the features.';
    COMMENT ON COLUMN submission_upload_security_assignment.submission_upload_review_id IS 'Foreign key to the submission_upload_review table: the human review that assigned the features. Provenance only, not visibility or effectiveness. NULL when the assignments did not come from a review.';
    COMMENT ON COLUMN submission_upload_security_assignment.submission_upload_security_id IS 'Foreign key to the submission_upload_security table: the screening event that assigned the features. Provenance only, not visibility or effectiveness. NULL when the assignments did not come from screening.';
    COMMENT ON COLUMN submission_upload_security_assignment.assigned_feature_ids IS 'Run-optimised roaring bitmap of the submission_feature_id values of this upload that are directly assigned this rule by this source. A feature is in the bitmap of exactly one source per rule: the source its submission_feature_security row names.';
    COMMENT ON COLUMN submission_upload_security_assignment.record_effective_date IS 'The date the assignments take effect: the earliest effective date of any assignment the row has held. An outer bound: it is not moved later when assignments leave the row.';
    COMMENT ON COLUMN submission_upload_security_assignment.record_end_date IS 'The date the assignments stop being in effect; null once any assignment the row has held has no end date, otherwise the latest of their end dates. An outer bound: it is not moved earlier when assignments leave the row.';
    COMMENT ON COLUMN submission_upload_security_assignment.create_date IS 'The datetime the record was created.';
    COMMENT ON COLUMN submission_upload_security_assignment.create_user IS 'The id of the user who created the record as identified in the system user table.';
    COMMENT ON COLUMN submission_upload_security_assignment.update_date IS 'The datetime the record was updated.';
    COMMENT ON COLUMN submission_upload_security_assignment.update_user IS 'The id of the user who updated the record as identified in the system user table.';
    COMMENT ON COLUMN submission_upload_security_assignment.revision_count IS 'Revision count used for concurrency control.';

    ----------------------------------------------------------------------------------------
    -- 2. Add the foreign keys and the one-row-per-upload-rule-and-source constraint.
    ----------------------------------------------------------------------------------------
    ALTER TABLE submission_upload_security_assignment ADD CONSTRAINT submission_upload_security_assignment_fk1
      FOREIGN KEY (submission_upload_id)
      REFERENCES submission_upload(submission_upload_id);

    ALTER TABLE submission_upload_security_assignment ADD CONSTRAINT submission_upload_security_assignment_fk2
      FOREIGN KEY (security_rule_id)
      REFERENCES security_rule(security_rule_id);

    ALTER TABLE submission_upload_security_assignment ADD CONSTRAINT submission_upload_security_assignment_fk3
      FOREIGN KEY (submission_upload_review_id)
      REFERENCES submission_upload_review(submission_upload_review_id);

    ALTER TABLE submission_upload_security_assignment ADD CONSTRAINT submission_upload_security_assignment_fk4
      FOREIGN KEY (submission_upload_security_id)
      REFERENCES submission_upload_security(submission_upload_security_id);

    -- NULLS NOT DISTINCT: a null source is a value of the key, so an upload and rule have at most one row for each
    -- review, one for each screening event, and one for assignments with neither source. It is also the one
    -- conflict target of every upsert into this table.
    ALTER TABLE submission_upload_security_assignment ADD CONSTRAINT submission_upload_security_assignment_uk1
      UNIQUE NULLS NOT DISTINCT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id);

    -- The upload leads the unique constraint; index the other foreign keys.
    CREATE INDEX submission_upload_security_assignment_idx1 ON submission_upload_security_assignment(security_rule_id);
    CREATE INDEX submission_upload_security_assignment_idx2 ON submission_upload_security_assignment(submission_upload_review_id);
    CREATE INDEX submission_upload_security_assignment_idx3 ON submission_upload_security_assignment(submission_upload_security_id);

    ----------------------------------------------------------------------------------------
    -- 3. Add the audit trigger.
    ----------------------------------------------------------------------------------------

    -- No journal trigger: it would copy the whole bitmap, before and after, into audit_log on every write.
    CREATE TRIGGER audit_submission_upload_security_assignment
      BEFORE INSERT OR UPDATE OR DELETE ON submission_upload_security_assignment
      FOR EACH ROW EXECUTE PROCEDURE biohub.tr_audit_trigger();

    ----------------------------------------------------------------------------------------
    -- 4. Backfill one row per upload, rule and source from submission_feature_security.
    --
    -- Every row counts, whatever its dates. Merged rows take the earliest effective date, and
    -- an end date only when every merged row has one (then the latest). On a re-run the
    -- statement ORs into the existing rows and skips a row it would leave unchanged.
    --
    -- Keep it one statement, with nothing else between the markers: the markers let the
    -- statement be lifted out and run by itself when it is checked or timed.
    ----------------------------------------------------------------------------------------

    -- BACKFILL:BEGIN
    INSERT INTO submission_upload_security_assignment AS t (
      submission_upload_id,
      security_rule_id,
      submission_upload_review_id,
      submission_upload_security_id,
      assigned_feature_ids,
      record_effective_date,
      record_end_date
    )
    SELECT
      sf.submission_upload_id,
      sfs.security_rule_id,
      sfs.submission_upload_review_id,
      sfs.submission_upload_security_id,
      rb_runoptimize(rb_build_agg(sfs.submission_feature_id)),
      min(sfs.record_effective_date),
      CASE WHEN bool_or(sfs.record_end_date IS NULL) THEN NULL ELSE max(sfs.record_end_date) END
    FROM submission_feature_security sfs
    JOIN submission_feature sf ON sf.submission_feature_id = sfs.submission_feature_id
    GROUP BY 1, 2, 3, 4
    ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)
    DO UPDATE SET
      assigned_feature_ids = rb_runoptimize(rb_or(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)),
      record_effective_date = LEAST(t.record_effective_date, EXCLUDED.record_effective_date),
      record_end_date = CASE
        WHEN t.record_end_date IS NULL OR EXCLUDED.record_end_date IS NULL THEN NULL
        ELSE GREATEST(t.record_end_date, EXCLUDED.record_end_date)
      END
    WHERE NOT rb_contains(t.assigned_feature_ids, EXCLUDED.assigned_feature_ids)
      OR t.record_effective_date IS DISTINCT FROM LEAST(t.record_effective_date, EXCLUDED.record_effective_date)
      OR t.record_end_date IS DISTINCT FROM CASE
        WHEN t.record_end_date IS NULL OR EXCLUDED.record_end_date IS NULL THEN NULL
        ELSE GREATEST(t.record_end_date, EXCLUDED.record_end_date)
      END;
    -- BACKFILL:END
  `);
}

/**
 * Reverses {@link up}: drops the table and its audit trigger. The bitmaps are derived from
 * `submission_feature_security`, which this migration does not change, so nothing is lost.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    DROP TRIGGER IF EXISTS audit_submission_upload_security_assignment ON submission_upload_security_assignment;
    DROP TABLE IF EXISTS submission_upload_security_assignment;
  `);
}
