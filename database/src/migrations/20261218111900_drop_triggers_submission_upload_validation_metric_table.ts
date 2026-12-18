import type { Knex } from 'knex';

/**
 * Drop triggers on submission_upload_validation_metric table
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ----------------------------------------------------------------------------------------
    -- Drop Triggers
    ----------------------------------------------------------------------------------------

    DROP TRIGGER IF EXISTS journal_submission_upload_validation_metric ON submission_upload_validation_metric;
    DROP TRIGGER IF EXISTS audit_submission_upload_validation_metric ON submission_upload_validation_metric;

  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ----------------------------------------------------------------------------------------
    -- Roll back triggers
    ----------------------------------------------------------------------------------------

    CREATE TRIGGER audit_submission_upload_validation_metric BEFORE INSERT OR UPDATE OR DELETE ON submission_upload_validation_metric FOR EACH ROW EXECUTE PROCEDURE tr_audit_trigger();
    CREATE TRIGGER journal_submission_upload_validation_metric AFTER INSERT OR UPDATE OR DELETE ON submission_upload_validation_metric FOR EACH ROW EXECUTE PROCEDURE tr_journal_trigger();

  `);
}
