import type { Knex } from 'knex';

/**
 * Revokes the search access that data requests granted before requests moved onto downloads.
 *
 * A data request used to create two teams: the requesting team (`data_request.team_id`) and a
 * second team linked to the request's policy through `team_policy`, which gave its members search
 * access to the policy's scopes. A request is now fulfilled through its download only, so:
 *
 * - every `team_policy` row linking a request's policy to a team is ended, whether or not it was
 *   still active. That is the second team's link, and any link an admin made to the policy by hand,
 *   the requesting team's included: a request's policy grants no search access to anyone;
 * - the linked teams' `team_security_scope` rows are deleted;
 * - a linked team with no other active `team_policy` row and no other use (a `data_request`,
 *   `download_team`, `submission`, `submission_upload` or `ticket` row naming it) is retired: it is
 *   ended if it is still active, and its memberships are ended. A requesting team is never retired,
 *   since its request names it;
 * - the scopes of the linked teams that stay active are re-derived from the links they still have.
 *
 * Grants made outside data requests are not touched, and neither are requesting teams' team and
 * membership rows. Every statement is set-based and bounded by `data_request`: with no matched
 * link, nothing changes.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    --------------------------------------------------------------------------------
    -- 1. MATCH THE TEAMS LINKED TO A REQUEST'S POLICY
    --------------------------------------------------------------------------------
    -- Every team, the requesting team included: a request is fulfilled through a release, never
    -- through search. Ended links are matched too: 1215's migration already ended the links of
    -- requests that were not approved, and their second teams must still be retired. Every later
    -- statement is limited to this set, so an empty match changes nothing.
    CREATE TEMPORARY TABLE data_request_linked_team ON COMMIT DROP AS
    SELECT DISTINCT tp.team_policy_id, tp.team_id, tp.policy_id
    FROM data_request dr
    JOIN download d
      ON d.download_id = dr.download_id
    JOIN team_policy tp
      ON tp.policy_id = d.policy_id;

    --------------------------------------------------------------------------------
    -- 2. END THE LINKS
    --------------------------------------------------------------------------------
    UPDATE team_policy
    SET record_end_date = now()
    WHERE team_policy_id IN (SELECT team_policy_id FROM data_request_linked_team)
      AND record_end_date IS NULL;

    --------------------------------------------------------------------------------
    -- 3. DELETE THE LINKED TEAMS' SCOPES
    --------------------------------------------------------------------------------
    -- Delete, then rebuild in step 7 from the links that remain, as revoking a team policy does.
    DELETE FROM team_security_scope
    WHERE team_id IN (SELECT team_id FROM data_request_linked_team);

    --------------------------------------------------------------------------------
    -- 4. PICK THE LINKED TEAMS TO RETIRE
    --------------------------------------------------------------------------------
    -- A team that still has a link outside the data requests (step 2 ended theirs), or that any
    -- other table names, ended or not, may be in real use: it is kept. A requesting team is named
    -- by its request, so it is always kept. A team ended before this migration is retired too, so
    -- its memberships are ended.
    CREATE TEMPORARY TABLE data_request_retired_team ON COMMIT DROP AS
    SELECT DISTINCT m.team_id
    FROM data_request_linked_team m
    WHERE NOT EXISTS (
        SELECT 1 FROM team_policy tp WHERE tp.team_id = m.team_id AND tp.record_end_date IS NULL
      )
      AND NOT EXISTS (SELECT 1 FROM data_request dr WHERE dr.team_id = m.team_id)
      AND NOT EXISTS (SELECT 1 FROM download_team dt WHERE dt.team_id = m.team_id)
      AND NOT EXISTS (SELECT 1 FROM submission s WHERE s.team_id = m.team_id)
      AND NOT EXISTS (SELECT 1 FROM submission_upload su WHERE su.team_id = m.team_id)
      AND NOT EXISTS (SELECT 1 FROM ticket tk WHERE tk.team_id = m.team_id);

    --------------------------------------------------------------------------------
    -- 5. END THE RETIRED TEAMS
    --------------------------------------------------------------------------------
    UPDATE team
    SET record_end_date = now()
    WHERE team_id IN (SELECT team_id FROM data_request_retired_team)
      AND record_end_date IS NULL;

    --------------------------------------------------------------------------------
    -- 6. END THE RETIRED TEAMS' MEMBERSHIPS
    --------------------------------------------------------------------------------
    UPDATE team_member
    SET record_end_date = now()
    WHERE team_id IN (SELECT team_id FROM data_request_retired_team)
      AND record_end_date IS NULL;

    --------------------------------------------------------------------------------
    -- 7. REBUILD THE KEPT TEAMS' SCOPES
    --------------------------------------------------------------------------------
    -- The same derivation as a team's scope rebuild, for the matched set. The join on an active
    -- team gives retired teams nothing.
    INSERT INTO team_security_scope (team_id, security_scope_id)
    SELECT tp.team_id, ps.security_scope_id
    FROM team_policy tp
    JOIN team t
      ON t.team_id = tp.team_id
      AND t.record_end_date IS NULL
    JOIN policy p
      ON p.policy_id = tp.policy_id
      AND p.record_end_date IS NULL
      AND p.status = 'approved'
    JOIN policy_statement ps
      ON ps.policy_id = tp.policy_id
      AND ps.effect = 'allow'
      AND ps.record_end_date IS NULL
    WHERE tp.team_id IN (SELECT team_id FROM data_request_linked_team)
      AND tp.record_end_date IS NULL
    ON CONFLICT (team_id, security_scope_id) DO NOTHING;
  `);
}

/**
 * Does not reverse {@link up}: which `team_policy`, `team` and `team_member` rows it ended, and
 * which `team_security_scope` rows it deleted, is not recorded. The revoked search access is not
 * restored.
 *
 * @export
 * @return {*}  {Promise<void>}
 */
export async function down(): Promise<void> {
  // Intentionally empty: a data repair is not reversed.
}
