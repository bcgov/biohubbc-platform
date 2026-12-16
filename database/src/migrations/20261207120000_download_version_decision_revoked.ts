import type { Knex } from 'knex';

/**
 * Adds the `revoked` review decision to download versions.
 *
 * A revoked version was approved earlier and then withdrawn: by its data request being denied or
 * deleted, or by a system administrator. It is kept apart from `denied` so a release the requesting team once had can be told
 * from one that was never approved. No existing row is changed.
 *
 * `ALTER TYPE ... ADD VALUE` may run inside the migration transaction because the new value is not used
 * until after it commits.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ALTER TYPE download_version_decision ADD VALUE IF NOT EXISTS 'revoked';

    COMMENT ON TYPE download_version_decision IS
      'Review decision on a download version: pending=awaiting review; approved=may be downloaded; denied=held back by a system administrator; revoked=approved earlier, then withdrawn, by its data request being denied or deleted or by a system administrator.';

    COMMENT ON COLUMN download_version.decision IS 'Review decision on the version. Independent of the build status: a pending, denied or revoked version still builds, and only an approved version is returned to users who are not system administrators.';
  `);
}

/**
 * Remove the `revoked` decision.
 *
 * Versions still `revoked` become `denied`: neither is returned to users who are not system
 * administrators. The column has no default, so none is dropped or restored.
 *
 * @param {Knex} knex
 * @return {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    CREATE TYPE download_version_decision_v1 AS ENUM ('pending', 'approved', 'denied');

    ALTER TABLE download_version
      ALTER COLUMN decision TYPE download_version_decision_v1
      USING (
        CASE decision::text
          WHEN 'revoked' THEN 'denied'
          ELSE decision::text
        END
      )::download_version_decision_v1;

    DROP TYPE download_version_decision;

    ALTER TYPE download_version_decision_v1 RENAME TO download_version_decision;

    COMMENT ON TYPE download_version_decision IS
      'Review decision on a download version: pending=awaiting review; approved=may be downloaded; denied=held back by a system administrator.';

    COMMENT ON COLUMN download_version.decision IS 'Review decision on the version. Independent of the build status: a pending or denied version still builds, and only an approved version is returned to users who are not system administrators.';
  `);
}
