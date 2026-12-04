/* Run from database/: npm run test:bcgw
 * Applies the BCGW migration to a minimal schema in a disposable database, runs the
 * assertions, then checks rollback and replay. Uses the local Docker PostGIS container.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
require('ts-node').register({ project: path.resolve(__dirname, '../../tsconfig.json') });
const knex = require('knex')({ client: 'pg' });
const migration = require('../../src/migrations/20261204000000_create_bcgw_views.ts');

const container = process.env.BCGW_TEST_CONTAINER || 'biohub-db-all-container';
const database = `bcgw_test_${process.pid}`;
const role = `bcgw-test-${process.pid}`;
process.env.DB_USER_BCGW = role;
process.env.DB_USER_BCGW_PASS = "fixture'password";

const psql = (sql, db = '') =>
  execFileSync(
    'docker',
    [
      'exec',
      '-i',
      container,
      'sh',
      '-c',
      'exec psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "${1:-$POSTGRES_DB}"',
      'sh',
      db
    ],
    { input: sql, encoding: 'utf8' }
  );

const capture = async (direction) => {
  const statements = [];
  await migration[direction]({ ref: (value) => knex.ref(value), raw: async (sql) => statements.push(sql) });
  return statements.join('\n');
};

const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');

(async () => {
  const up = await capture('up');
  const down = await capture('down');
  const access = `DO $$ BEGIN
    ASSERT (SELECT count(*) FROM pg_views WHERE schemaname = 'bcgw') = 6;
    ASSERT NOT EXISTS (SELECT FROM pg_matviews WHERE schemaname IN ('bcgw', 'bcgw_internal'));
    ASSERT (SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = '${role}') = 6;
    ASSERT has_table_privilege('${role}', 'bcgw.wld_observations_public', 'SELECT');
    ASSERT has_table_privilege('${role}', 'bcgw.wld_telemetry_all', 'SELECT');
    ASSERT NOT has_schema_privilege('${role}', 'bcgw_internal', 'USAGE');
  END $$;\n`;
  const sql = [
    "BEGIN; SET LOCAL TIME ZONE 'UTC'; SET LOCAL client_min_messages = warning;",
    read('schema.sql'),
    read('fixtures.sql'),
    up,
    access,
    read('assertions.sql'),
    down,
    up,
    down,
    'ROLLBACK;'
  ].join('\n');

  psql(`CREATE DATABASE ${database};`);
  try {
    psql(sql, database);
    console.log('PASS');
  } finally {
    psql(`DROP DATABASE ${database};`);
    await knex.destroy();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
