// Acceptance tests for SIMSBIOHUB-1214 — a ticket returns the download versions linked to it
// (its data releases) to system admins only.
//
//   AC2 — TicketService.getTicket returns `download_versions`: empty for a non-admin; for a
//         system admin, one entry per version linked to the ticket, with the download's name,
//         the version's status and decision, and a feature count per feature type.
//
// The test connection is the API user, a non-admin. A test acts as a system admin by giving
// that user the `System Administrator` role inside its transaction.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { DownloadVersionRepository } from '../../repositories/download/download-version-repository';
import { DownloadPolicyService } from '../../services/download/download-policy-service';
import { DownloadService } from '../../services/download/download-service';
import { TicketService } from '../../services/ticket-service';
import { ArtifactService } from '../../services/upload/artifact-service';

interface TicketWithReleases {
  ticketId: string;
  downloadId: string;
  /** The download's policy name, which each release reports as its name. */
  downloadName: string;
  /** The version with two per-type artifacts: Animal 12, Survey 3. */
  versionWithArtifactsId: string;
  /** The version with no artifacts. */
  versionWithoutArtifactsId: string;
  /** A version of the same download linked to a different ticket. */
  versionOnOtherTicketId: string;
}

describe('Ticket download versions (integration)', function () {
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

  // ── Helpers ──────────────────────────────────────────────────────────

  /** Give the test user the System Administrator role for the rest of the transaction. */
  async function becomeSystemAdmin(): Promise<void> {
    const result = await connection.sql(SQL`
      INSERT INTO system_user_role (system_user_id, system_role_id)
      SELECT ${connection.systemUserId()}, system_role_id
      FROM system_role
      WHERE name = 'System Administrator';
    `);
    expect(result.rowCount, 'System Administrator role row').to.equal(1);
  }

  async function createTicket(): Promise<string> {
    const ticket = await new TicketService(connection).createTicket({
      subject: `Data release ${randomUUID().slice(0, 8)}`,
      description: null,
      priority: 'medium'
    });
    return ticket.ticket_id;
  }

  /** Link a Parquet artifact for one feature type, with its feature count, to a version. */
  async function linkArtifact(
    downloadId: string,
    downloadVersionId: string,
    featureTypeName: string,
    featureCount: number
  ): Promise<void> {
    const { artifact_id } = await new ArtifactService(connection).insertArtifact({
      bucket: 'test-bucket',
      object_key: `downloads/${downloadId}/versions/${downloadVersionId}/${featureTypeName}/data.parquet`,
      byte_size: 1024,
      artifact_status: 'uploaded',
      checksum_sha256: 'a'.repeat(64),
      uploaded_at: new Date().toISOString(),
      format: 'parquet'
    });
    await new DownloadVersionRepository(connection).createDownloadVersionArtifact(
      downloadVersionId,
      artifact_id,
      featureTypeName,
      featureCount
    );
  }

  /**
   * A ticket with two pending versions of one download (one with two per-type artifacts, one
   * with none), plus a third version of that download linked to another ticket.
   */
  async function seedTicketWithReleases(): Promise<TicketWithReleases> {
    const downloadName = `Ticket releases ${randomUUID().slice(0, 8)}`;
    const { policy_id } = await new DownloadPolicyService(connection).createDownloadPolicy({
      name: downloadName,
      description: null,
      expressionId: null
    });
    const { download_id: downloadId } = await new DownloadService(connection).createDownload({
      policyId: policy_id,
      format: 'parquet',
      requestedBy: connection.systemUserId()
    });

    const ticketId = await createTicket();
    const otherTicketId = await createTicket();

    const versionRepo = new DownloadVersionRepository(connection);
    const withArtifacts = await versionRepo.createDownloadVersion(downloadId, ticketId, 'pending');
    const withoutArtifacts = await versionRepo.createDownloadVersion(downloadId, ticketId, 'pending');
    const onOtherTicket = await versionRepo.createDownloadVersion(downloadId, otherTicketId, 'pending');

    await linkArtifact(downloadId, withArtifacts.download_version_id, 'Animal', 12);
    await linkArtifact(downloadId, withArtifacts.download_version_id, 'Survey', 3);
    // The other ticket's version has a count too, so a leak across tickets would show up in the counts.
    await linkArtifact(downloadId, onOtherTicket.download_version_id, 'Animal', 99);

    return {
      ticketId,
      downloadId,
      downloadName,
      versionWithArtifactsId: withArtifacts.download_version_id,
      versionWithoutArtifactsId: withoutArtifacts.download_version_id,
      versionOnOtherTicketId: onOtherTicket.download_version_id
    };
  }

  /** A version's stored build status, read below the service. */
  async function readStatus(downloadVersionId: string): Promise<string> {
    const result = await connection.sql(SQL`
      SELECT status
      FROM download_version
      WHERE download_version_id = ${downloadVersionId};
    `);
    expect(result.rowCount, 'download_version row').to.equal(1);
    return result.rows[0].status;
  }

  // ── Tests ────────────────────────────────────────────────────────────

  it('AC2 — a non-admin reading a ticket with linked versions gets no releases', async () => {
    const seeded = await seedTicketWithReleases();

    const ticket = await new TicketService(connection).getTicket(seeded.ticketId);

    expect(ticket.ticket_id).to.equal(seeded.ticketId);
    expect(ticket.download_versions).to.deep.equal([]);
  });

  it('AC2 — a system admin reading a ticket gets its linked versions with per-type feature counts', async () => {
    const seeded = await seedTicketWithReleases();
    await becomeSystemAdmin();

    const ticket = await new TicketService(connection).getTicket(seeded.ticketId);

    expect(ticket.download_versions, 'download_versions').to.be.an('array');
    expect(
      ticket.download_versions.map((version) => version.download_version_id),
      'only the versions linked to this ticket'
    ).to.have.members([seeded.versionWithArtifactsId, seeded.versionWithoutArtifactsId]);

    const withArtifacts = ticket.download_versions.find(
      (version) => version.download_version_id === seeded.versionWithArtifactsId
    );
    const withoutArtifacts = ticket.download_versions.find(
      (version) => version.download_version_id === seeded.versionWithoutArtifactsId
    );

    expect(withArtifacts).to.include({
      download_version_id: seeded.versionWithArtifactsId,
      download_id: seeded.downloadId,
      name: seeded.downloadName,
      status: await readStatus(seeded.versionWithArtifactsId),
      decision: 'pending'
    });
    expect(withArtifacts?.feature_type_counts).to.have.deep.members([
      { feature_type_name: 'Animal', feature_count: 12 },
      { feature_type_name: 'Survey', feature_count: 3 }
    ]);

    expect(withoutArtifacts).to.include({
      download_version_id: seeded.versionWithoutArtifactsId,
      download_id: seeded.downloadId,
      name: seeded.downloadName,
      status: await readStatus(seeded.versionWithoutArtifactsId),
      decision: 'pending'
    });
    expect(withoutArtifacts?.feature_type_counts).to.deep.equal([]);
  });
});
