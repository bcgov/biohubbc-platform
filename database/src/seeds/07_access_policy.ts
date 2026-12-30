import { Knex } from 'knex';
import { ensureSecurityScope } from '../seed-utils';

/**
 * Inserts default access policies for accessing secured data.
 * Idempotent: safe to run when policies/teams already exist (e.g. re-run in test).
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function seed(knex: Knex): Promise<void> {
  await knex.raw(`
    SET SCHEMA 'biohub';
    SET SEARCH_PATH = 'biohub','public';
  `);

  // Resolve create_user for inserts (audit trigger may set it; fallback for environments where it does not)
  const createUserRow = await knex('system_user').whereNull('record_end_date').select('system_user_id').first();
  const createUser = createUserRow?.system_user_id ?? 1;

  /** ------------------------------------------------------------------
   * 1. TELEMETRY POLICY + TEAM
   * ------------------------------------------------------------------ */
  let telemetryPolicy = await knex('policy').where({ name: 'Telemetry Access' }).whereNull('record_end_date').first();

  if (!telemetryPolicy) {
    const [inserted] = await knex('policy')
      .insert({
        name: 'Telemetry Access',
        description: 'Grants read access to all Telemetry submission features',
        status: 'approved',
        create_user: createUser
      })
      .returning('*');
    telemetryPolicy = inserted;
  }

  let telemetryTeam = await knex('team').where({ name: 'Telemetry Team' }).whereNull('record_end_date').first();

  if (!telemetryTeam) {
    const [inserted] = await knex('team')
      .insert({
        name: 'Telemetry Team',
        description: 'Team assigned to default Telemetry access policy',
        create_user: createUser
      })
      .returning('*');
    telemetryTeam = inserted;
  }

  const telemetryTeamPolicyExists = await knex('team_policy')
    .where({
      team_id: telemetryTeam.team_id,
      policy_id: telemetryPolicy.policy_id
    })
    .whereNull('record_end_date')
    .first();

  if (!telemetryTeamPolicyExists) {
    await knex('team_policy').insert({
      team_id: telemetryTeam.team_id,
      policy_id: telemetryPolicy.policy_id,
      create_user: createUser
    });
  }

  const telemetryScope = await ensureSecurityScope(knex, 'urn:*:telemetry:*');

  let telemetryStatement = await knex('policy_statement')
    .where({
      policy_id: telemetryPolicy.policy_id,
      effect: 'allow',
      security_scope_id: telemetryScope.security_scope_id
    })
    .whereNull('record_end_date')
    .first();

  if (!telemetryStatement) {
    const [inserted] = await knex('policy_statement')
      .insert({
        policy_id: telemetryPolicy.policy_id,
        effect: 'allow',
        security_scope_id: telemetryScope.security_scope_id,
        create_user: createUser
      })
      .returning('*');
    telemetryStatement = inserted;
  }

  // Add all non-system users (IDIR/BCEID) to Telemetry Team (skip if already member)
  await knex.raw(
    `
    INSERT INTO team_member (system_user_id, team_id, create_user)
    SELECT su.system_user_id, ?, (SELECT system_user_id FROM "system_user" WHERE record_end_date IS NULL LIMIT 1)
    FROM "system_user" su
    WHERE su.user_identity_source_id IN (
      SELECT user_identity_source_id
      FROM user_identity_source
      WHERE LOWER(name) NOT IN ('system', 'database')
    )
    AND NOT EXISTS (
      SELECT 1 FROM team_member tm
      WHERE tm.system_user_id = su.system_user_id AND tm.team_id = ?
    );
  `,
    [telemetryTeam.team_id, telemetryTeam.team_id]
  );

  /** ------------------------------------------------------------------
   * 2. SAMPLING SITES TEAM
   * ------------------------------------------------------------------ */
  let adminPolicy = await knex('policy')
    .where({ name: 'Secret Sampling Sites Access' })
    .whereNull('record_end_date')
    .first();

  if (!adminPolicy) {
    const [inserted] = await knex('policy')
      .insert({
        name: 'Secret Sampling Sites Access',
        description: 'Grants unrestricted access to all submission features and data',
        status: 'approved',
        create_user: createUser
      })
      .returning('*');
    adminPolicy = inserted;
  }

  let adminTeam = await knex('team').where({ name: 'Secret Sampling Sites Team' }).whereNull('record_end_date').first();

  if (!adminTeam) {
    const [inserted] = await knex('team')
      .insert({
        name: 'Secret Sampling Sites Team',
        description: 'Team assigned to unrestricted administrative access',
        create_user: createUser
      })
      .returning('*');
    adminTeam = inserted;
  }

  const adminTeamPolicyExists = await knex('team_policy')
    .where({
      team_id: adminTeam.team_id,
      policy_id: adminPolicy.policy_id
    })
    .whereNull('record_end_date')
    .first();

  if (!adminTeamPolicyExists) {
    await knex('team_policy').insert({
      team_id: adminTeam.team_id,
      policy_id: adminPolicy.policy_id,
      create_user: createUser
    });
  }

  const adminScope = await ensureSecurityScope(knex, 'urn:*:study_area:*');

  const adminStatementExists = await knex('policy_statement')
    .where({
      policy_id: adminPolicy.policy_id,
      effect: 'allow',
      security_scope_id: adminScope.security_scope_id
    })
    .whereNull('record_end_date')
    .first();

  if (!adminStatementExists) {
    await knex('policy_statement').insert({
      policy_id: adminPolicy.policy_id,
      effect: 'allow',
      security_scope_id: adminScope.security_scope_id,
      create_user: createUser
    });
  }

  // Add all non-system users (IDIR/BCEID) to the Sampling Sites Team so any logged-in dev can exercise
  // the study_area lock demo the snapshot secures under this team's scope (skip if already a member).
  await knex.raw(
    `
    INSERT INTO team_member (system_user_id, team_id, create_user)
    SELECT su.system_user_id, ?, (SELECT system_user_id FROM "system_user" WHERE record_end_date IS NULL LIMIT 1)
    FROM "system_user" su
    WHERE su.user_identity_source_id IN (
      SELECT user_identity_source_id
      FROM user_identity_source
      WHERE LOWER(name) NOT IN ('system', 'database')
    )
    AND NOT EXISTS (
      SELECT 1 FROM team_member tm
      WHERE tm.system_user_id = su.system_user_id AND tm.team_id = ?
    );
  `,
    [adminTeam.team_id, adminTeam.team_id]
  );

  /** ------------------------------------------------------------------
   * 3. WIRE SCOPE TABLES FOR EACH POLICY STATEMENT
   *
   * Point each policy statement at its normalized security_scope and
   * grant the statement's team access via team_security_scope.
   *
   * This seed intentionally creates only the global policy/team/scope
   * config. It never secures a dataset/submission root or writes
   * submission_feature_security, security assignment bitmaps
   * (submission_upload_security_assignment) or scope bitmaps for real
   * data — those are owned by the committed snapshot seed
   * (10_snapshot_features.ts), which builds these scopes' bitmaps from
   * their URNs. Securing a submission
   * root here would cascade through the reachability closure and lock every
   * feature in the submission, defeating the partial-secure demo.
   * ------------------------------------------------------------------ */
  const statements = [
    { statement: telemetryStatement, urn: 'urn:*:telemetry:*', team: telemetryTeam },
    {
      statement: await knex('policy_statement')
        .where({ policy_id: adminPolicy.policy_id, security_scope_id: adminScope.security_scope_id })
        .whereNull('record_end_date')
        .first(),
      urn: 'urn:*:study_area:*',
      team: adminTeam
    }
  ];

  for (const { statement, urn, team } of statements) {
    if (!statement) {
      continue;
    }

    const scope = await ensureSecurityScope(knex, urn);

    if (statement.security_scope_id !== scope.security_scope_id) {
      await knex('policy_statement')
        .where({ policy_statement_id: statement.policy_statement_id })
        .update({ security_scope_id: scope.security_scope_id });
    }

    // Grant team access to the scope
    const tssExists = await knex('team_security_scope')
      .where({ team_id: team.team_id, security_scope_id: scope.security_scope_id })
      .first();
    if (!tssExists) {
      await knex('team_security_scope').insert({
        team_id: team.team_id,
        security_scope_id: scope.security_scope_id
      });
    }
  }
}
