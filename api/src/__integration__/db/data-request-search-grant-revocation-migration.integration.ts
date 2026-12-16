// Acceptance tests for SIMSBIOHUB-1216 — the migration revokes the search access data requests granted
// before requests moved onto downloads: no team_policy row stays active between a request's policy and
// any team, and every second team (a team linked to a request's policy that is not its requesting team)
// with no other active link or use is ended with its memberships.
//
// Read-only: the tests observe the migrated database. The transaction is rolled back all the same.
// On a database that never had old-style requests (no second team) both pass trivially; they bite on a
// database that had them and ran the migration.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';

describe('Data request search grant revocation migration (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
  });

  describe('AC1 — search access granted through data requests is revoked', () => {
    it("AC1 — search access granted through data requests is revoked: no active team_policy row links a data request's policy to any team", async () => {
      const response = await connection.sql(SQL`
        SELECT data_request.data_request_id, team_policy.team_policy_id, team_policy.team_id
        FROM data_request
        INNER JOIN download
          ON download.download_id = data_request.download_id
        INNER JOIN team_policy
          ON team_policy.policy_id = download.policy_id
         AND team_policy.record_end_date IS NULL;
      `);

      expect(response.rows, "active team_policy rows linking a request's policy to a team").to.deep.equal([]);
    });
  });

  describe('AC2 — second teams used for nothing else are retired', () => {
    it("AC2 — second teams used for nothing else are retired: every team linked to a data request's policy that is not its requesting team and has no other active link or use is ended, with its memberships", async () => {
      const response = await connection.sql(SQL`
        SELECT DISTINCT team.team_id
        FROM data_request
        INNER JOIN download
          ON download.download_id = data_request.download_id
        INNER JOIN team_policy second_link
          ON second_link.policy_id = download.policy_id
         AND second_link.team_id <> data_request.team_id
        INNER JOIN team
          ON team.team_id = second_link.team_id
        WHERE NOT EXISTS (
            SELECT 1 FROM team_policy WHERE team_policy.team_id = team.team_id AND team_policy.record_end_date IS NULL
          )
          AND NOT EXISTS (SELECT 1 FROM data_request other_request WHERE other_request.team_id = team.team_id)
          AND NOT EXISTS (SELECT 1 FROM download_team WHERE download_team.team_id = team.team_id)
          AND NOT EXISTS (SELECT 1 FROM submission WHERE submission.team_id = team.team_id)
          AND NOT EXISTS (SELECT 1 FROM submission_upload WHERE submission_upload.team_id = team.team_id)
          AND NOT EXISTS (SELECT 1 FROM ticket WHERE ticket.team_id = team.team_id)
          AND (
            team.record_end_date IS NULL
            OR EXISTS (
              SELECT 1 FROM team_member WHERE team_member.team_id = team.team_id AND team_member.record_end_date IS NULL
            )
          );
      `);

      expect(
        response.rows,
        'second teams with no other link or use that are active or keep an active membership'
      ).to.deep.equal([]);
    });
  });
});
