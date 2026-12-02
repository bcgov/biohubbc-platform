// Integration test for the row lock the scheduler takes on a download's newest version.
//
// A scheduled rerun copies the newest version's decision. Without the lock, a deny or reset that
// commits between the scheduler's read and its insert leaves the new version approved, releasing
// what the decision holds back. The scheduler must wait for a decision in flight and then act on
// the committed one: a denial is carried to the new version.
//
// The lock is only observable across sessions, so the download and its version are COMMITTED and
// torn down explicitly. The schedule row is created inside the scheduler's own transaction and
// rolled back, so the running API's poller never sees it.

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadScheduleService } from '../../services/download/download-schedule-service';
import { DownloadService } from '../../services/download/download-service';

describe('Download schedule decision lock (integration)', function () {
  this.timeout(20000);

  let policyId: string;
  let downloadId: string;
  let downloadVersionId: string;
  let adminConnection: IDBConnection;
  let schedulerConnection: IDBConnection;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    const fixtureConnection = getAPIUserDBConnection();

    try {
      await fixtureConnection.open();
      const policy = await new DownloadPolicyService(fixtureConnection).createDownloadPolicy({
        name: `Test policy ${Date.now()}-${randomUUID().slice(0, 8)}`,
        description: null,
        expressionId: null
      });
      policyId = policy.policy_id;
      const download = await new DownloadService(fixtureConnection).createDownload({
        policyId,
        format: 'parquet',
        requestedBy: fixtureConnection.systemUserId()
      });
      downloadId = download.download_id;
      const version = await new DownloadVersionRepository(fixtureConnection).createDownloadVersion(
        downloadId,
        null,
        'approved'
      );
      downloadVersionId = version.download_version_id;
      await fixtureConnection.commit();
    } finally {
      fixtureConnection.release();
    }

    adminConnection = getAPIUserDBConnection();
    schedulerConnection = getAPIUserDBConnection();
    await adminConnection.open();
    await schedulerConnection.open();

    // Reruns never reach the real queue; the version insert still lands in the scheduler's transaction.
    sinon.stub(DownloadService.dependencies, 'publishProcessDownloadJob').resolves({
      status: 'published',
      jobId: 'job-1'
    });
  });

  afterEach(async () => {
    sinon.restore();
    await schedulerConnection.rollback();
    schedulerConnection.release();
    await adminConnection.rollback();
    adminConnection.release();

    // Committed fixtures: tear down explicitly, in FK order.
    const cleanupConnection = getAPIUserDBConnection();

    try {
      await cleanupConnection.open();
      await cleanupConnection.sql(SQL`DELETE FROM download_version WHERE download_id = ${downloadId};`);
      await cleanupConnection.sql(SQL`DELETE FROM download WHERE download_id = ${downloadId};`);
      await cleanupConnection.sql(SQL`DELETE FROM policy_statement WHERE policy_id = ${policyId};`);
      await cleanupConnection.sql(SQL`DELETE FROM policy WHERE policy_id = ${policyId};`);
      await cleanupConnection.commit();
    } finally {
      cleanupConnection.release();
    }
  });

  it('a scheduled rerun waits for a denial in flight and is created denied', async () => {
    // Due long ago, so this schedule is inside the tick's bounded, oldest-first claim.
    await schedulerConnection.sql(SQL`
      INSERT INTO download_schedule (download_id, cron_expression, timezone, next_run_date)
      VALUES (${downloadId}, '0 2 * * *', 'America/Vancouver', now() - interval '10 years');
    `);

    // The admin denies the approved, ticketless version; the decision is not yet committed.
    await new DownloadService(adminConnection).updateDownloadVersionDecision(downloadId, downloadVersionId, 'denied');

    let tickSettled = false;
    const tick = new DownloadScheduleService(schedulerConnection).runDueSchedules().finally(() => {
      tickSettled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(tickSettled, 'the tick waits on the version row the decision holds').to.be.false;

    await adminConnection.commit();
    await tick;

    const created = await schedulerConnection.sql(SQL`
      SELECT decision, ticket_id
      FROM download_version
      WHERE download_id = ${downloadId}
        AND download_version_id <> ${downloadVersionId};
    `);
    expect(created.rows).to.deep.equal([{ decision: 'denied', ticket_id: null }]);
  });
});
