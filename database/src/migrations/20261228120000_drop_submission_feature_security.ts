import type { Knex } from 'knex';

/**
 * Drops `submission_feature_security`.
 *
 * Security assignments are stored in the bitmaps of `submission_upload_security_assignment`. Nothing reads or writes
 * the per-feature rows any more.
 *
 * SIMSBIOHUB-1223 must be in production first. In one release with it, the bitmaps are filled from this table and the
 * table is dropped in the same run, before anything has checked them.
 *
 * Stops, and changes nothing, if a row's feature is missing from the bitmaps of its upload and rule: that row can be the
 * only record that the feature is secured. The API of this release removes a rule from the bitmaps only, so a rule removed
 * before the drop stops it too. Statement 6 of the preflight lists these rows. Delete one only when its rule was removed
 * on purpose. Sources and dates are not compared here: statements 4 and 5 do that.
 *
 * The drop has no CASCADE, so it fails, and changes nothing, if anything, such as a view or foreign key, still depends
 * on the table. Run database/scripts/SIMSBIOHUB-1269-preflight.sql and back up the table first: the bitmaps keep each
 * feature, rule and source, but not a row's own dates, or who created it and when.
 *
 * Two comments on `submission_upload_security_assignment` name the old table. Both are rewritten.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    -- No row can be added between the check and the drop.
    LOCK TABLE submission_feature_security IN ACCESS EXCLUSIVE MODE;

    DO $$
    DECLARE
      _missing bigint;
    BEGIN
      WITH assigned AS (
        SELECT submission_upload_id, security_rule_id, rb_or_agg(assigned_feature_ids) AS feature_ids
        FROM submission_upload_security_assignment
        GROUP BY submission_upload_id, security_rule_id
      ), feature_rows AS (
        SELECT sf.submission_upload_id, sfs.security_rule_id, rb_build_agg(sfs.submission_feature_id) AS feature_ids
        FROM submission_feature_security sfs
        JOIN submission_feature sf ON sf.submission_feature_id = sfs.submission_feature_id
        GROUP BY sf.submission_upload_id, sfs.security_rule_id
      )
      SELECT COALESCE(sum(rb_andnot_cardinality(r.feature_ids, COALESCE(a.feature_ids, rb_build('{}'::integer[])))), 0)
      INTO _missing
      FROM feature_rows r
      LEFT JOIN assigned a
        ON a.submission_upload_id = r.submission_upload_id
        AND a.security_rule_id = r.security_rule_id;

      IF _missing > 0 THEN
        RAISE EXCEPTION 'submission_feature_security was not dropped: % of its rows are missing from the bitmaps of submission_upload_security_assignment. Statement 6 of SIMSBIOHUB-1269-preflight.sql lists them.', _missing;
      END IF;
    END
    $$;

    DROP TABLE submission_feature_security;

    COMMENT ON TABLE submission_upload_security_assignment IS 'The features of one submission upload that are directly assigned one security rule by one source (a review, a screening event, or neither), as a roaring bitmap. This table is the source of truth for security assignments.';
    COMMENT ON COLUMN submission_upload_security_assignment.assigned_feature_ids IS 'Run-optimised roaring bitmap of the submission_feature_id values of this upload that are directly assigned this rule by this source. A feature is in the bitmap of exactly one source per rule.';
  `);
}

/**
 * Recreates `submission_feature_security`, fills it from the bitmaps, and restores both comments.
 *
 * An API older than SIMSBIOHUB-1223 decides access from these rows, so an empty table would show every secured feature.
 * The rows get the feature, rule and source of their bitmap entry, with the rule changes made since the drop. Their dates
 * are those of the whole entry, which can be wider than the row's own were. Row ids, and who created a row and when, are
 * in the backup only.
 *
 * Scale the api and queue to zero first. This release writes rules to the bitmaps only, so a rule added after the refill
 * gets no row, and an API older than SIMSBIOHUB-1223 would show its feature.
 *
 * A feature in two entries for one rule breaks the unique key, and the rollback fails without changing anything.
 *
 * Writes one row per feature and rule in one transaction: 900,000 rows took about 12 s on a laptop.
 *
 * The privileges of `biohub_api` come from the default privileges of the schema.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    CREATE TABLE submission_feature_security (
      submission_feature_security_id   integer           GENERATED ALWAYS AS IDENTITY (START WITH 1 INCREMENT BY 1),
      submission_feature_id            integer           NOT NULL,
      security_rule_id                 integer           NOT NULL,
      record_effective_date            date              DEFAULT now() NOT NULL,
      record_end_date                  date,
      create_date                      timestamptz(6)    DEFAULT now() NOT NULL,
      create_user                      integer           NOT NULL,
      update_date                      timestamptz(6),
      update_user                      integer,
      revision_count                   integer           DEFAULT 0 NOT NULL,
      submission_upload_security_id    integer,
      submission_upload_review_id      uuid,
      CONSTRAINT submission_feature_security_pk PRIMARY KEY (submission_feature_security_id),
      CONSTRAINT submission_feature_security_uk1 UNIQUE (submission_feature_id, security_rule_id),
      CONSTRAINT submission_feature_security_fk1 FOREIGN KEY (submission_feature_id) REFERENCES submission_feature(submission_feature_id),
      CONSTRAINT submission_feature_security_fk2 FOREIGN KEY (security_rule_id) REFERENCES security_rule(security_rule_id),
      CONSTRAINT submission_feature_security_fk3 FOREIGN KEY (submission_upload_security_id) REFERENCES submission_upload_security(submission_upload_security_id),
      CONSTRAINT submission_feature_security_submission_upload_review_id_fkey FOREIGN KEY (submission_upload_review_id) REFERENCES submission_upload_review(submission_upload_review_id)
    );

    CREATE TRIGGER audit_submission_feature_security BEFORE INSERT OR UPDATE OR DELETE ON submission_feature_security FOR EACH ROW EXECUTE PROCEDURE biohub.tr_audit_trigger();

    -- The join leaves out an id whose feature no longer exists: no row can be made for it.
    INSERT INTO submission_feature_security (
      submission_feature_id,
      security_rule_id,
      submission_upload_review_id,
      submission_upload_security_id,
      record_effective_date,
      record_end_date
    )
    SELECT
      sf.submission_feature_id,
      a.security_rule_id,
      a.submission_upload_review_id,
      a.submission_upload_security_id,
      a.record_effective_date,
      a.record_end_date
    FROM submission_upload_security_assignment a
    CROSS JOIN LATERAL rb_iterate(a.assigned_feature_ids) AS assigned(submission_feature_id)
    JOIN submission_feature sf ON sf.submission_feature_id = assigned.submission_feature_id;

    CREATE UNIQUE INDEX submission_feature_security_nuk1 ON submission_feature_security(submission_feature_id, security_rule_id, (record_end_date IS NULL)) WHERE record_end_date IS NULL;
    CREATE INDEX submission_feature_security_idx1 ON submission_feature_security(submission_feature_id);
    CREATE INDEX submission_feature_security_idx2 ON submission_feature_security(security_rule_id);
    CREATE INDEX submission_feature_security_idx3 ON submission_feature_security(submission_upload_security_id);
    CREATE INDEX submission_feature_security_idx4 ON submission_feature_security(submission_upload_review_id);

    COMMENT ON TABLE submission_feature_security IS 'A join table between submission_feature and security_rule. Defines which security rules are applied to the a feature submission.';
    COMMENT ON COLUMN submission_feature_security.submission_feature_security_id IS 'System generated surrogate primary key identifier.';
    COMMENT ON COLUMN submission_feature_security.submission_feature_id IS 'Foreign key to the submission_feature table.';
    COMMENT ON COLUMN submission_feature_security.security_rule_id IS 'Foreign key to the security_rule table.';
    COMMENT ON COLUMN submission_feature_security.record_effective_date IS 'Record level effective date.';
    COMMENT ON COLUMN submission_feature_security.record_end_date IS 'Record level end date.';
    COMMENT ON COLUMN submission_feature_security.create_date IS 'The datetime the record was created.';
    COMMENT ON COLUMN submission_feature_security.create_user IS 'The id of the user who created the record as identified in the system user table.';
    COMMENT ON COLUMN submission_feature_security.update_date IS 'The datetime the record was updated.';
    COMMENT ON COLUMN submission_feature_security.update_user IS 'The id of the user who updated the record as identified in the system user table.';
    COMMENT ON COLUMN submission_feature_security.revision_count IS 'Revision count used for concurrency control.';
    COMMENT ON COLUMN submission_feature_security.submission_upload_security_id IS 'Foreign key to the submission_upload_security (screening event) that produced this row. NULL = manual or legacy security; non-null = produced by a specific scan event.';
    COMMENT ON COLUMN submission_feature_security.submission_upload_review_id IS 'Human review that created or materially changed this assignment; provenance only, not visibility or effectiveness.';
    COMMENT ON INDEX submission_feature_security_idx4 IS 'Security assignment provenance by submission upload review.';

    COMMENT ON TABLE submission_upload_security_assignment IS 'The features of one submission upload that are directly assigned one security rule by one source (a review, a screening event, or neither), as a roaring bitmap. Kept in step with submission_feature_security, which remains the source of truth.';
    COMMENT ON COLUMN submission_upload_security_assignment.assigned_feature_ids IS 'Run-optimised roaring bitmap of the submission_feature_id values of this upload that are directly assigned this rule by this source. A feature is in the bitmap of exactly one source per rule: the source its submission_feature_security row names.';
  `);
}
