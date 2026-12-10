// Acceptance tests for SIMSBIOHUB-1215 — the shape the migration leaves: data_request.download_id is
// required, data_request.policy_id is dropped, each request's download carries the request's requester
// and is linked to the requesting team through download_team, and no team_policy row stays active for a
// request that is not approved.
//
// Read-only: the tests observe the migrated, seeded database. They check the schema and every request in
// it, not the backfill itself: on a fresh database data_request is empty when the migration runs, and the
// seeded requests are written in the new shape. The transaction is rolled back all the same.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';

describe('Data request download migration (integration)', function () {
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

  describe('AC8 — existing requests move onto downloads', () => {
    it('AC8 — existing requests move onto downloads: download_id is NOT NULL and policy_id is not a column', async () => {
      const response = await connection.sql(SQL`
        SELECT
          (
            SELECT is_nullable
            FROM information_schema.columns
            WHERE table_schema = 'biohub'
              AND table_name = 'data_request'
              AND column_name = 'download_id'
          ) AS download_id_nullable,
          (
            SELECT count(*)::integer
            FROM information_schema.columns
            WHERE table_schema = 'biohub'
              AND table_name = 'data_request'
              AND column_name = 'policy_id'
          ) AS policy_id_column_count;
      `);

      expect(response.rows[0]).to.deep.equal({
        download_id_nullable: 'NO',
        policy_id_column_count: 0
      });
    });

    it("AC8 — existing requests move onto downloads: every request's download has the request's requester and an active download_team row for its team", async () => {
      const response = await connection.sql(SQL`
        SELECT
          data_request.data_request_id,
          data_request.requested_by AS request_requested_by,
          download.requested_by AS download_requested_by,
          (
            SELECT count(*)::integer
            FROM download_team
            WHERE download_team.download_id = download.download_id
              AND download_team.team_id = data_request.team_id
              AND download_team.record_end_date IS NULL
          ) AS active_download_team_count
        FROM data_request
        INNER JOIN download
          ON download.download_id = data_request.download_id;
      `);

      const requestCount = await connection.sql(SQL`
        SELECT count(*)::integer AS request_count FROM data_request;
      `);
      expect(response.rowCount, 'every data request joins to its download').to.equal(
        requestCount.rows[0].request_count
      );

      for (const row of response.rows) {
        expect(row.download_requested_by, `download.requested_by of request ${row.data_request_id}`).to.equal(
          row.request_requested_by
        );
        expect(row.active_download_team_count, `active download_team rows of request ${row.data_request_id}`).to.equal(
          1
        );
      }
    });

    it('AC8 — existing requests move onto downloads: no team_policy row is active for a request whose policy is not approved', async () => {
      const response = await connection.sql(SQL`
        SELECT data_request.data_request_id, policy.status, team_policy.team_policy_id
        FROM data_request
        INNER JOIN download
          ON download.download_id = data_request.download_id
        INNER JOIN policy
          ON policy.policy_id = download.policy_id
        INNER JOIN team_policy
          ON team_policy.policy_id = policy.policy_id
         AND team_policy.record_end_date IS NULL
        WHERE policy.status <> 'approved';
      `);

      expect(response.rows, 'active team_policy rows of requests that are not approved').to.deep.equal([]);
    });
  });
});
