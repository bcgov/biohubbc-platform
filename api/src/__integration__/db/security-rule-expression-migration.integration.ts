// Acceptance tests for SIMSBIOHUB-1260 — the shape the migration leaves: security_rule holds its one
// expression in an optional, indexed expression_id, and security_rule_expression is gone.
//
// Read-only: the tests observe the schema of the migrated database, not the backfill. The transaction is
// rolled back all the same.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';

describe('Security rule expression migration (integration)', function () {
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

  describe('A security rule points to its expression', () => {
    it('security_rule.expression_id is a nullable uuid', async () => {
      const response = await connection.sql(SQL`
        SELECT data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema = 'biohub'
          AND table_name = 'security_rule'
          AND column_name = 'expression_id';
      `);

      expect(response.rows).to.deep.equal([{ data_type: 'uuid', is_nullable: 'YES' }]);
    });

    it('security_rule.expression_id references expression.expression_id with no delete action', async () => {
      const response = await connection.sql(SQL`
        SELECT
          pg_constraint.confrelid = 'biohub.expression'::regclass AS references_expression,
          referenced_column.attname::text AS referenced_column,
          pg_constraint.confdeltype::text AS delete_action
        FROM pg_constraint
        INNER JOIN pg_attribute AS referencing_column
          ON referencing_column.attrelid = pg_constraint.conrelid
          AND pg_constraint.conkey = ARRAY[referencing_column.attnum]
        INNER JOIN pg_attribute AS referenced_column
          ON referenced_column.attrelid = pg_constraint.confrelid
          AND pg_constraint.confkey = ARRAY[referenced_column.attnum]
        WHERE pg_constraint.contype = 'f'
          AND pg_constraint.conrelid = 'biohub.security_rule'::regclass
          AND referencing_column.attname = 'expression_id';
      `);

      expect(response.rows).to.deep.equal([
        { references_expression: true, referenced_column: 'expression_id', delete_action: 'a' }
      ]);
    });

    it('security_rule has an index that leads with expression_id', async () => {
      const response = await connection.sql(SQL`
        SELECT count(*)::integer AS index_count
        FROM pg_indexes
        WHERE schemaname = 'biohub'
          AND tablename = 'security_rule'
          AND indexdef ~ '\\(expression_id[,) ]';
      `);

      expect(response.rows[0].index_count).to.be.greaterThan(0);
    });
  });

  describe('The link table is dropped', () => {
    it('security_rule_expression no longer exists', async () => {
      const response = await connection.sql(SQL`
        SELECT to_regclass('biohub.security_rule_expression')::text AS table_name;
      `);

      expect(response.rows).to.deep.equal([{ table_name: null }]);
    });
  });
});
