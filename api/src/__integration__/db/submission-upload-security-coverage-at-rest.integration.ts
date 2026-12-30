import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import {
  getSecurityCoverageParityMismatches,
  getSecurityCoverageRows,
  SecurityCoverageRow
} from '../helpers/test-security-assignment-helpers';

/**
 * Security assignments and their coverage over every submission, on the database as it stands: whatever the migration backfilled, the
 * snapshot seed built and earlier writers left. It does not run the backfill itself, and nothing is written.
 *
 * Once the column exists, the data cases pass vacuously on a database with no security rows.
 */
describe('AC7 submission upload security coverage at rest (integration)', function () {
  this.timeout(60000);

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

  it('AC7 has a NOT NULL roaringbitmap coverage_feature_ids column with a comment and no default', async () => {
    const response = await connection.sql(SQL`
      SELECT
        udt_name,
        is_nullable,
        column_default,
        COALESCE(
          length(trim(col_description('biohub.submission_upload_security_assignment'::regclass, ordinal_position))),
          0
        ) > 0 AS has_comment
      FROM information_schema.columns
      WHERE table_schema = 'biohub'
        AND table_name = 'submission_upload_security_assignment'
        AND column_name = 'coverage_feature_ids';
    `);

    expect(response.rows, 'coverage_feature_ids column').to.eql([
      { udt_name: 'roaringbitmap', is_nullable: 'NO', column_default: null, has_comment: true }
    ]);
  });

  it('AC7 leaves no existing row without coverage', async () => {
    const response = await connection.sql(SQL`
      SELECT submission_upload_security_assignment_id
      FROM submission_upload_security_assignment
      WHERE coverage_feature_ids IS NULL
      ORDER BY submission_upload_security_assignment_id;
    `);

    expect(response.rows).to.eql([]);
  });

  it('names only features of its own upload in every assignment bitmap', async () => {
    // The check of a feature's historical ancestors looks for a rule only in the feature's own upload.
    const response = await connection.sql(SQL`
      SELECT assignment.submission_upload_security_assignment_id, assigned.submission_feature_id
      FROM submission_upload_security_assignment assignment
      CROSS JOIN LATERAL rb_iterate(assignment.assigned_feature_ids) AS assigned(submission_feature_id)
      WHERE NOT EXISTS (
        SELECT 1
        FROM submission_feature sf
        WHERE sf.submission_feature_id = assigned.submission_feature_id
          AND sf.submission_upload_id = assignment.submission_upload_id
      )
      ORDER BY assignment.submission_upload_security_assignment_id, assigned.submission_feature_id;
    `);

    expect(response.rows).to.eql([]);
  });

  it('names a feature in the bitmap of one source only for each rule', async () => {
    // No constraint holds this. The rollback of migration 20261228120000 makes one row per feature and rule, and fails on two.
    const response = await connection.sql(SQL`
      SELECT assigned.submission_feature_id, assignment.security_rule_id
      FROM submission_upload_security_assignment assignment
      CROSS JOIN LATERAL rb_iterate(assignment.assigned_feature_ids) AS assigned(submission_feature_id)
      GROUP BY assigned.submission_feature_id, assignment.security_rule_id
      HAVING count(*) > 1
      ORDER BY assigned.submission_feature_id, assignment.security_rule_id;
    `);

    expect(response.rows).to.eql([]);
  });

  it('AC7 stores fresh, run-optimised coverage on every row of every submission', async () => {
    const submissions = await connection.sql<{ submission_id: number }>(SQL`
      SELECT DISTINCT su.submission_id
      FROM submission_upload_security_assignment assignment
      JOIN submission_upload su
        ON su.submission_upload_id = assignment.submission_upload_id
      ORDER BY su.submission_id;
    `);

    for (const { submission_id } of submissions.rows) {
      const rows = await getSecurityCoverageRows(connection, submission_id);

      const stored = rows.map((row: SecurityCoverageRow) => ({
        id: row.submission_upload_security_assignment_id,
        feature_ids: row.coverage_feature_ids,
        is_run_optimised: row.is_run_optimised
      }));
      const fresh = rows.map((row: SecurityCoverageRow) => ({
        id: row.submission_upload_security_assignment_id,
        feature_ids: row.expected_feature_ids,
        is_run_optimised: true
      }));

      expect(stored, `coverage of submission ${submission_id}`).to.eql(fresh);
    }
  });

  it('AC7 agrees with isEffectivelySecured for every available feature', async () => {
    const mismatches = await getSecurityCoverageParityMismatches(connection);

    expect(mismatches).to.eql([]);
  });
});
