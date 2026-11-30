import type { Knex } from 'knex';

/**
 * Grant every existing submission's team an approved access policy over the submission's features.
 *
 * New submissions receive this policy when they are created (`SubmissionService.insertSubmissionRecord`). This
 * backfills the same policy for submissions created before then, so a submission team finds the submission's secured
 * features in search and downloads. The submission routes authorize the team by membership and do not read it.
 *
 * For each active submission with an active team, this writes the same rows the API writes: the reusable
 * `security_scope` (shared by hash), an approved `policy` named `Submission Policy <uuid>`, its single `allow`
 * statement, the `team_policy` link, the derived `team_security_scope` grant and the scope's anchors. A team that
 * already reaches the features through another policy still receives its own, so revoking the other does not remove
 * its access.
 *
 * Search and downloads read secured features through scope anchors. The API queues a job to compute them; here they
 * are computed directly, by the rules of `SecurityScopeRepository.computeAnchorBatch`: a current feature that is
 * secured, itself or through an ancestor, and has no secured ancestor. Features whose closure is not built are skipped;
 * building it queues their anchors.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    SET SEARCH_PATH = biohub, public;

    CREATE TEMPORARY TABLE submission_policy_backfill ON COMMIT DROP AS
    SELECT
      s.submission_id,
      s.uuid,
      s.team_id,
      s.create_user,
      gen_random_uuid() AS policy_id,
      encode(sha256(convert_to('urn:' || s.submission_id || ':*:*', 'UTF8')), 'hex') AS scope_hash
    FROM submission s
    JOIN team t
      ON t.team_id = s.team_id
      AND t.record_end_date IS NULL
    WHERE s.record_end_date IS NULL
      AND NOT EXISTS (
        -- Policy names are not unique, so the named policy must also grant this team this submission's scope.
        SELECT 1
        FROM policy p
        JOIN team_policy tp
          ON tp.policy_id = p.policy_id
          AND tp.team_id = s.team_id
          AND tp.record_end_date IS NULL
        JOIN policy_statement ps
          ON ps.policy_id = p.policy_id
          AND ps.effect = 'allow'
          AND ps.record_end_date IS NULL
        JOIN security_scope ss
          ON ss.security_scope_id = ps.security_scope_id
          AND ss.urn_submission_id = s.submission_id::text
          AND ss.urn_feature_type = '*'
          AND ss.urn_feature_id = '*'
        WHERE p.name = 'Submission Policy ' || s.uuid
          AND p.status = 'approved'
          AND p.record_end_date IS NULL
      );

    INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id)
    SELECT scope_hash, submission_id::text, '*', '*'
    FROM submission_policy_backfill
    ON CONFLICT (scope_hash) DO NOTHING;

    INSERT INTO policy (policy_id, name, description, status, create_user)
    SELECT
      policy_id,
      'Submission Policy ' || uuid,
      'Auto-generated policy granting the team of submission ' || uuid || ' access to its features.',
      'approved',
      create_user
    FROM submission_policy_backfill;

    INSERT INTO policy_statement (policy_id, effect, security_scope_id, create_user)
    SELECT backfill.policy_id, 'allow', ss.security_scope_id, backfill.create_user
    FROM submission_policy_backfill backfill
    JOIN security_scope ss
      ON ss.scope_hash = backfill.scope_hash;

    INSERT INTO team_policy (team_id, policy_id, create_user)
    SELECT team_id, policy_id, create_user
    FROM submission_policy_backfill;

    INSERT INTO team_security_scope (team_id, security_scope_id)
    SELECT backfill.team_id, ss.security_scope_id
    FROM submission_policy_backfill backfill
    JOIN security_scope ss
      ON ss.scope_hash = backfill.scope_hash
    ON CONFLICT (team_id, security_scope_id) DO NOTHING;

    -- Every feature that is secured, itself or through an ancestor.
    CREATE TEMPORARY TABLE submission_policy_secured_feature ON COMMIT DROP AS
    SELECT DISTINCT
      sf.submission_feature_id,
      backfill.scope_hash
    FROM submission_feature_security sfs
    JOIN submission_feature_closure ancestry
      ON ancestry.target_submission_feature_id = sfs.submission_feature_id
      AND ancestry.is_ancestor = true
    JOIN submission_feature sf
      ON sf.submission_feature_id = ancestry.source_submission_feature_id
    JOIN submission_policy_backfill backfill
      ON backfill.submission_id = sf.submission_id
    WHERE sfs.record_effective_date <= now()
      AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
      AND sf.record_effective_date <= now()
      AND (sf.record_end_date IS NULL OR now() < sf.record_end_date)
      AND sf.successor_submission_feature_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM submission_feature_closure closure_ready
        WHERE closure_ready.source_submission_feature_id = sf.submission_feature_id
          AND closure_ready.target_submission_feature_id = sf.submission_feature_id
      );

    ANALYZE submission_policy_secured_feature;

    INSERT INTO security_scope_anchor (security_scope_id, anchor_submission_feature_id)
    SELECT ss.security_scope_id, secured.submission_feature_id
    FROM submission_policy_secured_feature secured
    JOIN security_scope ss
      ON ss.scope_hash = secured.scope_hash
    WHERE NOT EXISTS (
      SELECT 1
      FROM submission_feature_closure ancestry
      JOIN submission_policy_secured_feature ancestor
        ON ancestor.submission_feature_id = ancestry.target_submission_feature_id
      WHERE ancestry.source_submission_feature_id = secured.submission_feature_id
        AND ancestry.target_submission_feature_id <> secured.submission_feature_id
        AND ancestry.is_ancestor = true
    )
    ON CONFLICT (security_scope_id, anchor_submission_feature_id) DO NOTHING;
  `);
}

/**
 * Not reversible: the backfilled policies cannot be told apart from those created by the API.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`SELECT 1;`);
}
