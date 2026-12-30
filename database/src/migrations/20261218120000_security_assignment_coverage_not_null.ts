import type { Knex } from 'knex';

/**
 * Make `submission_upload_security_assignment.coverage_feature_ids` NOT NULL, and say so in its comment.
 *
 * The api decides whether a feature is secured from the union of this column over the active assignment rows. The
 * union skips a NULL, so a row with NULL coverage would secure nothing and its features would be shown. With the
 * constraint, a writer that leaves coverage out fails instead.
 *
 * `20261216120000_security_assignment_coverage` filled the column for every row, so this passes on a database no
 * older release is writing to. If a row still holds NULL the migration fails, and every pending migration is rolled
 * back with it.
 *
 * Assumption the readers of this release depend on, true only if the deployer makes it so: no api or queue pod older
 * than this release is running once it is deployed. Such a pod changes assigned features without changing coverage,
 * and the feature would be shown. Nothing here checks it. Deploy in a maintenance window, with the api and queue
 * scaled to zero first, then run `database/scripts/SIMSBIOHUB-1223-postdeploy.sql`.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TABLE submission_upload_security_assignment ALTER COLUMN coverage_feature_ids SET NOT NULL;

    COMMENT ON COLUMN submission_upload_security_assignment.coverage_feature_ids IS 'Run-optimised roaring bitmap of the submission_feature_id values this row secures: the assigned features plus their current descendants of any feature type, in any upload of the submission. Derived from assigned_feature_ids and submission_feature_closure. Never NULL: a row that secures nothing holds an empty bitmap. The record dates are not applied. A feature missing from it is not proven unsecured while the closure of the submission is missing.';
  `);
}

/**
 * Let `coverage_feature_ids` hold NULL again, and put its comment back.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TABLE submission_upload_security_assignment ALTER COLUMN coverage_feature_ids DROP NOT NULL;

    COMMENT ON COLUMN submission_upload_security_assignment.coverage_feature_ids IS 'Run-optimised roaring bitmap of the submission_feature_id values this row secures: the assigned features plus their current descendants of any feature type, in any upload of the submission. Derived from assigned_feature_ids and submission_feature_closure. NULL means not computed. The record dates are not applied. A feature missing from it is not proven unsecured while the closure of the submission is missing.';
  `);
}
