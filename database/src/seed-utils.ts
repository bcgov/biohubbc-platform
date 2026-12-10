import { Knex } from 'knex';

export type SeedConnection = Knex | Knex.Transaction;

/** The feature types each seeded data request asks for, and its seeded release holds. */
export const SEED_DATA_REQUEST_FEATURE_TYPES = ['animal', 'telemetry'];

/**
 * Recompute the derived reachability closure for a single upload (DELETE + recursive-CTE INSERT).
 *
 * Mirrors `SubmissionFeatureClosureRepository.deleteClosureForUpload` +
 * `SubmissionFeatureClosureRepository.computeClosureForUpload` as a standalone knex helper, since the
 * database package cannot import the api repository. Closure is reachability over the upload's parent
 * and property (feature-reference) edges — content edges (submission_feature_feature) are intentionally
 * excluded. `is_ancestor` flags the pure parent-ancestry subset (the authorization reach); search reads
 * all rows. Delete-then-insert in one transaction keeps the wholesale recompute idempotent.
 *
 * Seeds MUST call this for every upload they create. Read-path security (isEffectivelySecured /
 * isAccessibleToUser) resolves against this table and fails closed when a feature has no closure rows,
 * so closure-less seeded features read as secured-and-inaccessible to everyone — hiding them from search
 * and raising the "Request Data" banner even when nothing is actually policy-secured.
 *
 * @param {SeedConnection} knex
 * @param {string} submission_upload_id The submission upload scope.
 * @returns {Promise<void>}
 */
export const computeSubmissionFeatureClosureForUpload = async (
  knex: SeedConnection,
  submission_upload_id: string
): Promise<void> => {
  await knex.raw(
    `
      DELETE FROM submission_feature_closure c
      USING submission_feature sf
      WHERE sf.submission_upload_id = ?::uuid
        AND c.source_submission_feature_id = sf.submission_feature_id;
    `,
    [submission_upload_id]
  );

  await knex.raw(
    `
      WITH RECURSIVE
      active_features AS (
        SELECT submission_feature_id
        FROM submission_feature
        WHERE submission_upload_id = ?::uuid
          AND record_end_date IS NULL
      ),
      self_loops AS (
        SELECT submission_feature_id AS source, submission_feature_id AS target
        FROM active_features
      ),
      parent_edges AS (
        SELECT child.submission_feature_id AS source, child.parent_submission_feature_id AS target
        FROM submission_feature child
        JOIN active_features af_src ON af_src.submission_feature_id = child.submission_feature_id
        JOIN active_features af_tgt ON af_tgt.submission_feature_id = child.parent_submission_feature_id
        WHERE child.parent_submission_feature_id IS NOT NULL
      ),
      property_edges AS (
        SELECT pf.submission_feature_id AS source, pf.referenced_submission_feature_id AS target
        FROM submission_feature_property_feature pf
        JOIN active_features af_src ON af_src.submission_feature_id = pf.submission_feature_id
        JOIN active_features af_tgt ON af_tgt.submission_feature_id = pf.referenced_submission_feature_id
      ),
      ancestry_edges AS (
        SELECT source, target FROM self_loops
        UNION ALL SELECT source, target FROM parent_edges
      ),
      direct_edges AS (
        SELECT source, target FROM self_loops
        UNION ALL SELECT source, target FROM parent_edges
        UNION ALL SELECT source, target FROM property_edges
      ),
      ancestry_closure AS (
        SELECT source, target FROM ancestry_edges
        UNION
        SELECT c.source, d.target
        FROM ancestry_closure c
        JOIN ancestry_edges d ON d.source = c.target
      ),
      closure AS (
        SELECT source, target FROM direct_edges
        UNION
        SELECT c.source, d.target
        FROM closure c
        JOIN direct_edges d ON d.source = c.target
      )
      INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
      SELECT cl.source, cl.target, (anc.source IS NOT NULL) AS is_ancestor
      FROM closure cl
      LEFT JOIN ancestry_closure anc
        ON anc.source = cl.source AND anc.target = cl.target;
    `,
    [submission_upload_id]
  );
};

/**
 * Grant a seeded submission's team an approved access policy over the whole submission (`urn:<submissionId>:*:*`).
 *
 * Mirrors `SubmissionService.insertSubmissionRecord` as a standalone knex helper, since the database package cannot
 * import the api service. The migration that backfills this policy runs before seeds, so seeds MUST call this for every
 * submission they create.
 *
 * The submission routes authorize the team by membership and do not read this policy; it is for search and downloads.
 * Scope anchors are not written, because the submission has no features yet when its policy is created, so the policy
 * does not reach secured features there until the scope's anchors are computed.
 *
 * @param {SeedConnection} knex
 * @param {number} submission_id Submission whose team receives the policy.
 * @returns {Promise<void>}
 */
export const insertSubmissionTeamPolicy = async (knex: SeedConnection, submission_id: number): Promise<void> => {
  await knex.raw(
    `
      WITH target AS (
        SELECT
          submission_id,
          uuid,
          team_id,
          create_user,
          encode(sha256(convert_to('urn:' || submission_id || ':*:*', 'UTF8')), 'hex') AS scope_hash
        FROM submission
        WHERE submission_id = ?
      ),
      scope AS (
        INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id)
        SELECT scope_hash, submission_id::text, '*', '*'
        FROM target
        RETURNING security_scope_id
      ),
      new_policy AS (
        INSERT INTO policy (name, description, status, create_user)
        SELECT
          'Submission Policy ' || uuid,
          'Auto-generated policy granting the team of submission ' || uuid || ' access to its features.',
          'approved',
          create_user
        FROM target
        RETURNING policy_id
      ),
      new_statement AS (
        INSERT INTO policy_statement (policy_id, effect, security_scope_id, create_user)
        SELECT new_policy.policy_id, 'allow', scope.security_scope_id, target.create_user
        FROM target, new_policy, scope
      ),
      new_team_policy AS (
        INSERT INTO team_policy (team_id, policy_id, create_user)
        SELECT target.team_id, new_policy.policy_id, target.create_user
        FROM target, new_policy
      )
      INSERT INTO team_security_scope (team_id, security_scope_id)
      SELECT target.team_id, scope.security_scope_id
      FROM target, scope;
    `,
    [submission_id]
  );
};

/**
 * Create or reuse the normalized reusable security scope for a policy statement URN.
 *
 * Policy statements are policy-specific, but their URN access envelopes are shared through
 * `security_scope`. This mirrors the API write path: parse the incoming URN into indexed
 * scope columns, hash the full URN for deduplication, and return the existing or inserted
 * scope row so the statement can reference it by `security_scope_id`.
 *
 * @param knex Seed connection.
 * @param urn Policy statement URN, formatted as `urn:<submission_id>:<feature_type>:<feature_id>`.
 * @returns The existing or newly inserted `security_scope` row for the URN.
 */
export const ensureSecurityScope = async (knex: SeedConnection, urn: string) => {
  const [, urnSubmissionId, urnFeatureType, urnFeatureId] = urn.split(':');
  const scopeHashResult = await knex.raw(`SELECT encode(sha256(?::BYTEA), 'hex') as hash`, [urn]);
  const scopeHash = scopeHashResult.rows[0].hash;

  let scope = await knex('security_scope').where({ scope_hash: scopeHash }).first();
  if (!scope) {
    const [inserted] = await knex('security_scope')
      .insert({
        scope_hash: scopeHash,
        urn_submission_id: urnSubmissionId,
        urn_feature_type: urnFeatureType,
        urn_feature_id: urnFeatureId
      })
      .returning('*');
    scope = inserted;
  }

  return scope;
};
