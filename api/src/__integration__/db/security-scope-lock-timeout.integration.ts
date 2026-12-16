// A request that needs a security scope's row while another transaction holds it (a bitmap build holds it
// for the whole build) is refused with a 409 after the scope lock timeout, instead of waiting until the
// holder commits.
//
// This needs two transactions, so it uses two connections. The holder locks a wildcard scope that the seed
// committed, without changing it; both transactions are rolled back, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError } from '../../errors/api-error';
import { ensureHTTPError } from '../../errors/http-error';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';

describe('Security scope lock timeout (integration)', function () {
  // The request waits the full scope lock timeout (5 s) before it is refused.
  this.timeout(20000);

  let holder: IDBConnection;
  let request: IDBConnection;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    holder = getAPIUserDBConnection();
    request = getAPIUserDBConnection();
    await holder.open();
    await request.open();
  });

  afterEach(async () => {
    sinon.restore();
    await request.rollback();
    request.release();
    await holder.rollback();
    holder.release();
  });

  it('refuses a rule removal with a 409 while another transaction holds a matching scope row', async () => {
    // A wildcard scope matches every submission, so removing any submission's rules must lock it.
    const held = await holder.sql(SQL`
      SELECT security_scope_id
      FROM security_scope
      WHERE urn_submission_id = '*'
      ORDER BY security_scope_id
      LIMIT 1
      FOR NO KEY UPDATE;
    `);
    expect(held.rowCount, 'the seed provides a wildcard scope').to.equal(1);

    const queueStub = sinon
      .stub(SecurityScopeService.prototype, 'publishScopeFeatureBitmapRefreshJobsForSubmission')
      .resolves();
    const startedAt = Date.now();

    let thrown: unknown;
    try {
      await new SecurityScopeService(request).revokeSubmissionFromScopeFeatureBitmaps(1);
    } catch (error) {
      thrown = error;
    }

    const waitedMs = Date.now() - startedAt;

    expect(thrown).to.be.instanceOf(ApiConflictError);
    // What the API answers with.
    const httpError = ensureHTTPError(thrown);
    expect(httpError.status).to.equal(409);
    expect(httpError.message).to.equal('Another change to the same data is in progress. Try again in a moment.');
    // It waited for the lock, and stopped at the timeout rather than at the holder's commit.
    expect(waitedMs).to.be.within(4000, 10000);
    expect(queueStub.called).to.be.false;
  });

  it('takes the lock at once when nothing holds the scope row', async () => {
    sinon.stub(SecurityScopeService.prototype, 'publishScopeFeatureBitmapRefreshJobsForSubmission').resolves();
    const startedAt = Date.now();

    await new SecurityScopeService(request).revokeSubmissionFromScopeFeatureBitmaps(1);

    expect(Date.now() - startedAt).to.be.lessThan(2000);
  });
});
