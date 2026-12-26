import type { Knex } from 'knex';

/**
 * Adds series: named groups of submissions that nest up to three levels deep.
 *
 * - `series`: one row per series. A root series has no parent; a subseries names its parent in
 *   `parent_series_id`. Each series has a contributor and a team whose members can see it in the Portal.
 * - `submission.series_id`: the series a submission is filed in. Null for every existing submission.
 *
 * Names are unique, ignoring case, among the active series of one level: the root series of a contributor
 * (`series_nuk1`) or the subseries of a parent (`series_nuk2`).
 *
 * A subseries, and a submission filed in a series, always has the contributor of that series. The composite
 * foreign keys `series_fk1` and `submission_fk3` reference `series_uk1 (contributor_id, series_id)`, so the
 * database refuses a parent or a series of another contributor, and refuses a change of contributor on a series
 * that has subseries or on a submission that is filed.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    --------------------------------------------------------------------------------
    -- SERIES
    --------------------------------------------------------------------------------

    CREATE TABLE series (
      series_id         integer         GENERATED ALWAYS AS IDENTITY (START WITH 1 INCREMENT BY 1),
      parent_series_id  integer,
      contributor_id    integer         NOT NULL,
      team_id           uuid            NOT NULL,
      name              varchar(200)    NOT NULL,
      description       varchar(3000),
      record_end_date   timestamptz(6),
      create_date       timestamptz(6)  DEFAULT now() NOT NULL,
      create_user       integer         NOT NULL,
      update_date       timestamptz(6),
      update_user       integer,
      revision_count    integer         DEFAULT 0 NOT NULL,
      CONSTRAINT series_pk PRIMARY KEY (series_id),
      -- Target of the composite foreign keys that keep a subseries, and a filed submission, in one contributor.
      CONSTRAINT series_uk1 UNIQUE (contributor_id, series_id),
      CONSTRAINT series_fk1 FOREIGN KEY (contributor_id, parent_series_id) REFERENCES series(contributor_id, series_id),
      CONSTRAINT series_fk2 FOREIGN KEY (contributor_id) REFERENCES contributor(contributor_id),
      CONSTRAINT series_fk3 FOREIGN KEY (team_id) REFERENCES team(team_id),
      CONSTRAINT series_ck1 CHECK (parent_series_id <> series_id)
    );

    CREATE INDEX series_idx1 ON series(parent_series_id);
    CREATE INDEX series_idx2 ON series(team_id);

    -- Names are unique among the active series of one level, ignoring case: the root series of a contributor,
    -- or the subseries of a parent. A null parent would make every root distinct in a single index.
    CREATE UNIQUE INDEX series_nuk1
      ON series(contributor_id, lower(name))
      WHERE parent_series_id IS NULL AND record_end_date IS NULL;
    CREATE UNIQUE INDEX series_nuk2
      ON series(parent_series_id, lower(name))
      WHERE parent_series_id IS NOT NULL AND record_end_date IS NULL;

    COMMENT ON TABLE series IS 'A named group of submissions owned by one contributor. Series nest up to three levels deep through parent_series_id.';
    COMMENT ON COLUMN series.series_id IS 'System generated surrogate primary key identifier.';
    COMMENT ON COLUMN series.parent_series_id IS 'The series this series is nested under. Null for a root series.';
    COMMENT ON COLUMN series.contributor_id IS 'The contributor that owns the series. A subseries has the same contributor as its parent.';
    COMMENT ON COLUMN series.team_id IS 'The team whose members can see the series in the Portal.';
    COMMENT ON COLUMN series.name IS 'The name of the series. Unique, ignoring case, among the active series at the same level: the root series of a contributor, or the subseries of a parent.';
    COMMENT ON COLUMN series.description IS 'The description of the series.';
    COMMENT ON COLUMN series.record_end_date IS 'Record level end date. A series with an end date is no longer active.';
    COMMENT ON COLUMN series.create_date IS 'The datetime the record was created.';
    COMMENT ON COLUMN series.create_user IS 'The id of the user who created the record.';
    COMMENT ON COLUMN series.update_date IS 'The datetime the record was last updated.';
    COMMENT ON COLUMN series.update_user IS 'The id of the user who last updated the record.';
    COMMENT ON COLUMN series.revision_count IS 'Revision count used for concurrency control.';

    CREATE TRIGGER audit_series
      BEFORE INSERT OR UPDATE OR DELETE ON series
      FOR EACH ROW EXECUTE PROCEDURE biohub.tr_audit_trigger();

    CREATE TRIGGER journal_series
      AFTER INSERT OR UPDATE OR DELETE ON series
      FOR EACH ROW EXECUTE PROCEDURE biohub.tr_journal_trigger();

    --------------------------------------------------------------------------------
    -- SUBMISSION: the series a submission is filed in
    --------------------------------------------------------------------------------

    ALTER TABLE submission
      ADD COLUMN series_id integer,
      ADD CONSTRAINT submission_fk3 FOREIGN KEY (contributor_id, series_id) REFERENCES series(contributor_id, series_id);

    CREATE INDEX submission_idx3 ON submission(series_id);

    COMMENT ON COLUMN submission.series_id IS 'The series the submission is filed in. Null when the submission is in no series. The series belongs to the same contributor as the submission.';
  `);
}

/**
 * Reverses {@link up}: drops `submission.series_id` with its index and foreign key, then the `series` table.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    DROP INDEX IF EXISTS submission_idx3;
    ALTER TABLE submission DROP CONSTRAINT IF EXISTS submission_fk3;
    ALTER TABLE submission DROP COLUMN IF EXISTS series_id;

    DROP TABLE IF EXISTS series;
  `);
}
