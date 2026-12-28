import type { Knex } from 'knex';

/**
 * Index the replaced features of each upload.
 *
 * Adding a security rule to an upload's features first asks whether a newer upload has replaced any of them, and is
 * refused when one has: the add would skip the replaced feature and its replacement would not get the rule. For an
 * add that names no feature, the question is asked of the whole upload. Without this index, finding no replaced
 * feature reads every feature of the upload, on each such add.
 *
 * The index holds replaced features only, so ingesting and reconciling an upload does not maintain it. Approval adds
 * one entry per published feature it replaces.
 *
 * Building the index blocks writes to `submission_feature`. Pending migrations run in one transaction, so the lock
 * `20261218120000` takes on `submission_upload_security_assignment` is held through the build as well.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    CREATE INDEX submission_feature_idx12
      ON submission_feature (submission_upload_id)
      WHERE successor_submission_feature_id IS NOT NULL;

    COMMENT ON INDEX submission_feature_idx12 IS
      'Replaced features of an upload, for asking whether a newer upload has replaced any feature of the upload.';
  `);
}

/**
 * Drop the replaced-features index.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    DROP INDEX IF EXISTS submission_feature_idx12;
  `);
}
