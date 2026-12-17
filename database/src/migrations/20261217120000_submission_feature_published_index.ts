import type { Knex } from 'knex';

/**
 * Index the published features of each upload.
 *
 * Recomputing the security coverage of one upload first asks whether any of its features has been published, and
 * looks nothing up when none has. Without this index, finding no published feature reads every feature of the upload,
 * on each security rule change.
 *
 * The index holds published features only, so ingesting and reconciling an upload does not maintain it. Approval adds
 * one entry per feature it publishes, and one per published feature it replaces.
 *
 * Building the index blocks writes to `submission_feature`. Pending migrations run in one transaction, so the table
 * lock `20261216120000` takes is held through the build as well: time the two together.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    CREATE INDEX submission_feature_idx11
      ON submission_feature (submission_upload_id)
      WHERE record_effective_date IS NOT NULL;

    COMMENT ON INDEX submission_feature_idx11 IS
      'Published features of an upload, for asking whether any feature of the upload has been published.';
  `);
}

/**
 * Drop the published-features index.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    DROP INDEX IF EXISTS submission_feature_idx11;
  `);
}
