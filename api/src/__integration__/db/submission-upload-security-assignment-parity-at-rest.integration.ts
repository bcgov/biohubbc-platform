import { expect } from 'chai';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { getSecurityAssignmentParityMismatches } from '../helpers/test-security-assignment-helpers';

/**
 * Parity of the assignment bitmaps with `submission_feature_security` over every upload, on the database as it
 * stands: whatever the migration backfilled, the snapshot seed wrote and earlier writers left. It does not run the
 * backfill statement, and it passes on a database with no security rows. Nothing is written.
 *
 * The readers use the bitmaps; the rows are kept in step until the table is dropped (SIMSBIOHUB-1269).
 */
describe('submission upload security assignment parity at rest (integration)', function () {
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

  it('holds every security row of every upload in its bitmap, and nothing else', async () => {
    const mismatches = await getSecurityAssignmentParityMismatches(connection);

    expect(mismatches).to.eql([]);
  });
});
