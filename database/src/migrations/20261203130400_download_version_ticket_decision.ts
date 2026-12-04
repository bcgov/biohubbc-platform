import type { Knex } from 'knex';

/**
 * Lets a download version belong to a ticket and carry a review decision, and stores a feature
 * count on each of a version's per-feature-type files.
 *
 * A data release is a `download_version` with a `ticket_id` and a `decision`; there is no new
 * table. `decision` is added `NOT NULL DEFAULT 'approved'` so every existing version reads
 * `approved` without rewriting a row, and the default is then dropped so no later insert can omit
 * the decision. `ticket_id` is nullable: self-serve versions have no ticket.
 *
 * `download_version_artifact.feature_count` is written by the build when it writes that feature
 * type's file. Nullable with no default: links written before the column existed stay NULL.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    CREATE TYPE download_version_decision AS ENUM ('pending', 'approved', 'denied');

    COMMENT ON TYPE download_version_decision IS
      'Review decision on a download version: pending=awaiting review; approved=may be downloaded; denied=held back by a system administrator.';

    ALTER TABLE download_version ADD COLUMN ticket_id uuid;

    ALTER TABLE download_version ADD CONSTRAINT download_version_ticket_fk
      FOREIGN KEY (ticket_id) REFERENCES ticket(ticket_id);

    CREATE INDEX download_version_ticket_idx ON download_version(ticket_id);

    -- A constant default fills existing rows without a table rewrite. It is dropped straight
    -- after, so every insert states its decision.
    ALTER TABLE download_version
      ADD COLUMN decision download_version_decision NOT NULL DEFAULT 'approved';

    ALTER TABLE download_version ALTER COLUMN decision DROP DEFAULT;

    ALTER TABLE download_version_artifact ADD COLUMN feature_count integer;

    COMMENT ON COLUMN download_version.ticket_id IS 'Foreign key to the ticket this version is reviewed on. NULL for a self-serve version, which has no ticket.';
    COMMENT ON COLUMN download_version.decision IS 'Review decision on the version. Independent of the build status: a pending or denied version still builds, and only an approved version is returned to users who are not system administrators.';
    COMMENT ON COLUMN download_version_artifact.feature_count IS 'Number of features of this feature type in the version, written by the build with the file. NULL for links written before the column existed and for artifacts not scoped to a feature type.';
  `);
}

/**
 * Reverses {@link up}: drops the three columns (with the index and foreign key) and the enum.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TABLE download_version_artifact DROP COLUMN IF EXISTS feature_count;

    ALTER TABLE download_version DROP COLUMN IF EXISTS decision;

    DROP INDEX IF EXISTS download_version_ticket_idx;

    ALTER TABLE download_version DROP CONSTRAINT IF EXISTS download_version_ticket_fk;

    ALTER TABLE download_version DROP COLUMN IF EXISTS ticket_id;

    DROP TYPE IF EXISTS download_version_decision;
  `);
}
