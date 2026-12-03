import { expect } from 'chai';
import { Operation } from 'express-openapi';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { getRequestHandlerMocks } from '../../__mocks__/db';
import { getOperationHandler } from '../../__mocks__/operation';
import { SYSTEM_IDENTITY_SOURCE } from '../../constants/database';
import { SYSTEM_ROLE } from '../../constants/roles';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { HTTP403 } from '../../errors/http-error';
import { POST } from '../../paths/submission/{submissionUuid}/upload';
import { DELETE, GET } from '../../paths/submission/{submissionUuid}/upload/{submissionUploadId}';
import { SubmissionRepository } from '../../repositories/submission-repository';
import { authorizationDependencies } from '../../request-handlers/security/authorization';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { TeamAuthorizationService } from '../../services/authorization/team-authorization-service';
import { ContributorService } from '../../services/contributor-service';
import { ContributorSystemUserService } from '../../services/contributor-system-user-service';
import { SubmissionService } from '../../services/submission-service';
import { SubmissionUploadService } from '../../services/upload/submission-upload-service';
import { UploadIngestionService } from '../../services/upload/upload-ingestion-service';
import { UserService } from '../../services/user-service';
import { getActiveDefaultBlueprintId, getOrCreateIntegrationTicketId } from '../helpers/test-submission-helpers';

describe('submission team access (integration)', function () {
  this.timeout(15000);

  let connection: IDBConnection;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // Creating a submission grants its team an access policy, which queues anchor computation; the queue is not
    // running here, and these tests do not depend on anchors.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    connection = getAPIUserDBConnection();
    await connection.open();
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /**
   * Get two active system users other than the connection's user.
   */
  const getOtherSystemUserIds = async (): Promise<number[]> => {
    const users = await connection.sql<{ system_user_id: number }>(SQL`
      SELECT system_user_id
      FROM biohub.system_user
      WHERE system_user_id <> ${connection.systemUserId()}
        AND record_end_date IS NULL
      ORDER BY system_user_id
      LIMIT 2;
    `);
    expect(users.rowCount).to.equal(2);
    return users.rows.map((row) => row.system_user_id);
  };

  it('grants requestors and submitters submission and upload access before ingestion completes', async () => {
    const requestorSystemUserId = connection.systemUserId();
    const [firstSubmitterSystemUserId, secondSubmitterSystemUserId] = await getOtherSystemUserIds();
    const teamSystemUserIds = [requestorSystemUserId, firstSubmitterSystemUserId, secondSubmitterSystemUserId].sort(
      (a, b) => a - b
    );

    const contributor = await connection.sql(SQL`
      SELECT contributor_id
      FROM contributor
      WHERE record_end_date IS NULL
      ORDER BY contributor_id
      LIMIT 1;
    `);
    const submissionUuid = randomUUID();
    const submissionService = new SubmissionService(connection);
    const { submission_id: submissionId } = await submissionService.insertSubmissionRecord(
      {
        uuid: submissionUuid,
        system_user_id: requestorSystemUserId,
        contributor_id: contributor.rows[0].contributor_id,
        name: 'Pending team access integration test',
        description: 'Submission before feature ingestion completes.',
        comment: 'Integration test',
        default_blueprint_id: null
      },
      [firstSubmitterSystemUserId, requestorSystemUserId, secondSubmitterSystemUserId, firstSubmitterSystemUserId]
    );

    const submission = await connection.sql(SQL`
      SELECT team_id
      FROM submission
      WHERE submission_id = ${submissionId};
    `);
    const submissionTeamId = submission.rows[0].team_id as string;

    const submissionMembers = await connection.sql(SQL`
      SELECT system_user_id
      FROM team_member
      WHERE team_id = ${submissionTeamId}
        AND record_end_date IS NULL
      ORDER BY system_user_id;
    `);
    expect(submissionMembers.rows.map((row) => row.system_user_id)).to.deep.equal(teamSystemUserIds);

    const upload = await connection.sql(SQL`
      INSERT INTO upload (upload_status, record_end_date, create_user)
      VALUES ('pending', now() + interval '30 minutes', ${requestorSystemUserId})
      RETURNING upload_id;
    `);
    const uploadId = upload.rows[0].upload_id as string;
    const ticketId = await getOrCreateIntegrationTicketId(connection, submissionId, uploadId, requestorSystemUserId);
    const blueprintId = await getActiveDefaultBlueprintId(connection);
    const submissionUploadService = new SubmissionUploadService(connection);
    const { submission_upload_id: submissionUploadId } = await submissionUploadService.insertSubmissionUpload(
      {
        submission_id: submissionId,
        upload_id: uploadId,
        ticket_id: ticketId,
        status: 'uploaded',
        blueprint_id: blueprintId
      },
      requestorSystemUserId,
      [firstSubmitterSystemUserId, secondSubmitterSystemUserId, requestorSystemUserId]
    );

    const uploadMembers = await connection.sql(SQL`
      SELECT team_member.system_user_id
      FROM submission_upload
      JOIN team_member
        ON team_member.team_id = submission_upload.team_id
       AND team_member.record_end_date IS NULL
      WHERE submission_upload.submission_upload_id = ${submissionUploadId}
      ORDER BY team_member.system_user_id;
    `);
    expect(uploadMembers.rows.map((row) => row.system_user_id)).to.deep.equal(teamSystemUserIds);

    const submissionRepository = new SubmissionRepository(connection);
    for (const systemUserId of teamSystemUserIds) {
      const visibleSubmissions = await submissionRepository.getSubmissionsByUserId(
        systemUserId,
        { page: 1, limit: 10 },
        { search: 'Pending team access integration test' }
      );

      expect(visibleSubmissions).to.have.length(1);
      expect(visibleSubmissions[0]).to.include({
        submission_id: submissionId,
        security: 'PENDING'
      });
    }
  });

  describe('appending an upload', () => {
    let submissionUuid: string;
    let submissionTeamId: string;
    let ownerSystemUserId: number;
    let otherMemberSystemUserId: number;
    let contributorId: number;
    let newPersonGuid: string;
    let ingestionService: UploadIngestionService;

    beforeEach(async () => {
      sinon.stub(UploadIngestionService.dependencies, 'generateMultipartUploadPresignedUrls').resolves({
        uploadId: 's3-upload-id',
        presignedUrls: [{ partNumber: 1, url: 'https://example.com/part1', partSizeBytes: 100 }],
        partCount: 1
      });
      // Authorization runs on the test's connection so that it sees the uncommitted fixtures.
      sinon.stub(authorizationDependencies, 'getAPIUserDBConnection').returns({
        ...connection,
        open: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {}
      });

      ingestionService = new UploadIngestionService(connection);
      [ownerSystemUserId, otherMemberSystemUserId] = await getOtherSystemUserIds();
      contributorId = await new ContributorService(connection).ensureContributor(randomUUID());

      newPersonGuid = randomUUID();
      submissionUuid = randomUUID();
      const { submission_id: submissionId } = await new SubmissionService(connection).insertSubmissionRecord(
        {
          uuid: submissionUuid,
          system_user_id: ownerSystemUserId,
          contributor_id: contributorId,
          name: 'Append team membership integration test',
          description: 'Appending does not change the submission team.',
          comment: 'Integration test',
          default_blueprint_id: null
        },
        [otherMemberSystemUserId]
      );
      const submission = await connection.sql<{ team_id: string }>(SQL`
        SELECT team_id FROM submission WHERE submission_id = ${submissionId};
      `);
      submissionTeamId = submission.rows[0].team_id;
    });

    /**
     * Get every membership row of a team, including ended ones.
     */
    const getTeamMembers = async (teamId: string) => {
      const members = await connection.sql(SQL`
        SELECT team_member_id, system_user_id, record_end_date, revision_count
        FROM team_member
        WHERE team_id = ${teamId}
        ORDER BY team_member_id;
      `);
      return members.rows;
    };

    /**
     * Get the number of persisted uploads, users and team members.
     */
    const getRecordCounts = async () => {
      const counts = await connection.sql(SQL`
        SELECT
          (SELECT COUNT(*)::integer FROM upload) AS uploads,
          (SELECT COUNT(*)::integer FROM submission_upload) AS submission_uploads,
          (SELECT COUNT(*)::integer FROM "system_user") AS system_users,
          (SELECT COUNT(*)::integer FROM team_member) AS team_members;
      `);
      return counts.rows[0];
    };

    /**
     * Add the caller to the submission's team.
     */
    const addCallerToSubmissionTeam = () =>
      connection.sql(SQL`
        INSERT INTO team_member (system_user_id, team_id) VALUES (${connection.systemUserId()}, ${submissionTeamId});
      `);

    /**
     * Give the caller a system role.
     */
    const addCallerRole = (roleName: SYSTEM_ROLE) =>
      connection.sql(SQL`
        INSERT INTO system_user_role (system_user_id, system_role_id)
        SELECT ${connection.systemUserId()}, system_role_id FROM system_role
        WHERE name = ${roleName} AND record_end_date IS NULL;
      `);

    /**
     * Authorize an operation's route as the caller.
     */
    const authorize = async (operation: Operation, params: Record<string, string>) => {
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.params = params;
      mockReq.system_user = await new UserService(connection).getUserById(connection.systemUserId());

      await getOperationHandler(operation, 0)(mockReq, mockRes, mockNext);
    };

    /**
     * Append as the caller: the route's authorization, then its service operation.
     *
     * Submitters name a new person and, twice, a member of the submission's team.
     */
    const append = async () => {
      await authorize(POST, { submissionUuid });

      const otherMember = await new UserService(connection).getUserById(otherMemberSystemUserId);
      const otherMemberSubmitter = {
        guid: otherMember.user_guid,
        identifier: otherMember.user_identifier,
        identitySource: otherMember.identity_source
      };

      return ingestionService.startArchiveUploadForExistingSubmissionByUuid({
        bytes: 100,
        submissionUuid,
        submitters: [
          { guid: newPersonGuid, identifier: 'new-person', identitySource: SYSTEM_IDENTITY_SOURCE.IDIR },
          otherMemberSubmitter,
          otherMemberSubmitter
        ]
      });
    };

    /**
     * Delete an upload as the caller: the route's authorization, then its service operation.
     */
    const deleteUpload = async (submissionUploadId: string) => {
      await authorize(DELETE, { submissionUuid, submissionUploadId });

      await new SubmissionUploadService(connection).deleteSubmissionUpload(submissionUuid, submissionUploadId);
    };

    /**
     * Expect the caller's append to be forbidden without persisting anything.
     */
    const expectAppendForbidden = async () => {
      const countsBefore = await getRecordCounts();
      const membersBefore = await getTeamMembers(submissionTeamId);
      let failure: unknown;

      try {
        await append();
      } catch (error_) {
        failure = error_;
      }

      expect(failure).to.be.instanceOf(HTTP403);
      expect(await getRecordCounts()).to.eql(countsBefore);
      expect(await getTeamMembers(submissionTeamId)).to.eql(membersBefore);
    };

    /**
     * Expect the caller's append to form the upload's team from the caller and submitters, to leave the
     * submission's team as it was, and to add only the caller to the ticket's team.
     */
    const expectAppendLeavesSubmissionTeamUnchanged = async () => {
      const membersBefore = await getTeamMembers(submissionTeamId);

      const { submissionUploadId } = await append();

      const newPerson = await connection.sql<{ system_user_id: number }>(SQL`
        SELECT system_user_id FROM "system_user" WHERE user_guid = ${newPersonGuid};
      `);
      const uploadMembers = await getTeamMembers(await getUploadTeamId(submissionUploadId));
      expect(uploadMembers.map((member) => member.system_user_id)).to.have.members([
        connection.systemUserId(),
        otherMemberSystemUserId,
        newPerson.rows[0].system_user_id
      ]);
      expect(await getTeamMembers(submissionTeamId)).to.eql(membersBefore);

      const ticket = await connection.sql<{ team_id: string }>(SQL`
        SELECT t.team_id
        FROM ticket t
        JOIN submission_upload su ON su.ticket_id = t.ticket_id
        WHERE su.submission_upload_id = ${submissionUploadId};
      `);
      const ticketMembers = await getTeamMembers(ticket.rows[0].team_id);
      expect(ticketMembers.map((member) => member.system_user_id)).to.eql([connection.systemUserId()]);
    };

    /**
     * Get the team of an upload.
     */
    const getUploadTeamId = async (submissionUploadId: string): Promise<string> => {
      const upload = await connection.sql<{ team_id: string }>(SQL`
        SELECT team_id FROM submission_upload WHERE submission_upload_id = ${submissionUploadId};
      `);
      return upload.rows[0].team_id;
    };

    /**
     * End the caller's membership of a team.
     */
    const endCallerMembership = (teamId: string) =>
      connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${teamId} AND system_user_id = ${connection.systemUserId()} AND record_end_date IS NULL;
      `);

    it('leaves the submission team unchanged for a team member', async () => {
      await addCallerToSubmissionTeam();
      await new ContributorSystemUserService(connection).ensureContributorSystemUser(
        contributorId,
        connection.systemUserId()
      );

      await expectAppendLeavesSubmissionTeamUnchanged();
    });

    it('leaves the submission team unchanged for a system administrator who is not on it', async () => {
      await addCallerRole(SYSTEM_ROLE.SYSTEM_ADMIN);

      const members = await getTeamMembers(submissionTeamId);
      expect(members.map((member) => member.system_user_id)).not.to.include(connection.systemUserId());

      await expectAppendLeavesSubmissionTeamUnchanged();
    });

    it('leaves the submission team unchanged for a system administrator who is on it', async () => {
      await addCallerToSubmissionTeam();
      await addCallerRole(SYSTEM_ROLE.SYSTEM_ADMIN);

      await expectAppendLeavesSubmissionTeamUnchanged();
    });

    it('does not restore the membership of a former member when someone else appends', async () => {
      await addCallerToSubmissionTeam();
      await addCallerRole(SYSTEM_ROLE.SYSTEM_ADMIN);
      await connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${submissionTeamId} AND system_user_id = ${otherMemberSystemUserId};
      `);

      await expectAppendLeavesSubmissionTeamUnchanged();
    });

    it('does not restore the membership of a former member who appends as a system administrator', async () => {
      await addCallerToSubmissionTeam();
      await addCallerRole(SYSTEM_ROLE.SYSTEM_ADMIN);
      await connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${submissionTeamId} AND system_user_id = ${connection.systemUserId()};
      `);

      await expectAppendLeavesSubmissionTeamUnchanged();
    });

    it('forbids a former team member who still belongs to the contributor', async () => {
      await addCallerToSubmissionTeam();
      await new ContributorSystemUserService(connection).ensureContributorSystemUser(
        contributorId,
        connection.systemUserId()
      );
      await connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${submissionTeamId} AND system_user_id = ${connection.systemUserId()};
      `);

      await expectAppendForbidden();
    });

    it('forbids a contributor member who was never on the submission team', async () => {
      await new ContributorSystemUserService(connection).ensureContributorSystemUser(
        contributorId,
        connection.systemUserId()
      );

      await expectAppendForbidden();
    });

    it('forbids a team member who does not belong to the contributor', async () => {
      await addCallerToSubmissionTeam();

      await expectAppendForbidden();
    });

    it('forbids a data administrator who belongs to the contributor but not the submission team', async () => {
      await new ContributorSystemUserService(connection).ensureContributorSystemUser(
        contributorId,
        connection.systemUserId()
      );
      await addCallerRole(SYSTEM_ROLE.DATA_ADMINISTRATOR);

      await expectAppendForbidden();
    });

    it('gives a submitter who is not on the submission team no access to the submission', async () => {
      await addCallerRole(SYSTEM_ROLE.SYSTEM_ADMIN);

      await append();

      const newPerson = await connection.sql<{ system_user_id: number }>(SQL`
        SELECT system_user_id FROM "system_user" WHERE user_guid = ${newPersonGuid};
      `);
      const teamAuthorizationService = new TeamAuthorizationService(connection);
      expect(
        await teamAuthorizationService.isUserAuthorizedForTeamEntity(newPerson.rows[0].system_user_id, {
          entity: 'submission',
          submissionUuid
        })
      ).to.be.false;
    });

    describe('managing the upload', () => {
      let submissionUploadId: string;
      let uploadTeamId: string;

      // The caller belongs to the contributor and to both teams; each test removes what it needs to.
      beforeEach(async () => {
        await addCallerToSubmissionTeam();
        await new ContributorSystemUserService(connection).ensureContributorSystemUser(
          contributorId,
          connection.systemUserId()
        );
        ({ submissionUploadId } = await append());
        uploadTeamId = await getUploadTeamId(submissionUploadId);
      });

      /**
       * Expect the caller's deletion to be forbidden and the upload to remain.
       */
      const expectDeleteForbidden = async () => {
        let failure: unknown;

        try {
          await deleteUpload(submissionUploadId);
        } catch (error_) {
          failure = error_;
        }

        expect(failure).to.be.instanceOf(HTTP403);
        expect(await isUploadActive()).to.be.true;
      };

      /**
       * Check whether the upload has not been deleted.
       */
      const isUploadActive = async (): Promise<boolean> => {
        const upload = await connection.sql(SQL`
          SELECT 1 FROM submission_upload
          WHERE submission_upload_id = ${submissionUploadId} AND record_end_date IS NULL;
        `);
        return upload.rowCount === 1;
      };

      it('allows a member of both teams to delete it', async () => {
        await deleteUpload(submissionUploadId);

        expect(await isUploadActive()).to.be.false;
      });

      it('forbids a member of only the upload team, until they join the submission team', async () => {
        await connection.sql(SQL`
          DELETE FROM team_member
          WHERE team_id = ${submissionTeamId} AND system_user_id = ${connection.systemUserId()};
        `);
        await expectDeleteForbidden();

        await addCallerToSubmissionTeam();
        await deleteUpload(submissionUploadId);

        expect(await isUploadActive()).to.be.false;
      });

      it('forbids an upload team member whose submission membership ended', async () => {
        await endCallerMembership(submissionTeamId);

        await expectDeleteForbidden();
      });

      it('forbids a member of only the submission team, who can still read the upload', async () => {
        await endCallerMembership(uploadTeamId);

        await expectDeleteForbidden();
        await authorize(GET, { submissionUuid, submissionUploadId });
      });

      it('forbids a member of both teams who does not belong to the contributor', async () => {
        await connection.sql(SQL`
          UPDATE contributor_system_user SET record_end_date = now()
          WHERE contributor_id = ${contributorId} AND system_user_id = ${connection.systemUserId()};
        `);

        await expectDeleteForbidden();
      });

      it('forbids a member of both teams when the submission has an end date, even a future one', async () => {
        await connection.sql(SQL`
          UPDATE submission SET record_end_date = now() + interval '1 day' WHERE uuid = ${submissionUuid};
        `);

        await expectDeleteForbidden();
      });

      it('does not accept membership of another submission team', async () => {
        await endCallerMembership(submissionTeamId);
        await new SubmissionService(connection).insertSubmissionRecord({
          uuid: randomUUID(),
          system_user_id: connection.systemUserId(),
          contributor_id: contributorId,
          name: 'Other submission',
          description: 'The caller belongs to this submission only.',
          comment: 'Integration test',
          default_blueprint_id: null
        });

        await expectDeleteForbidden();
      });

      it('allows a system administrator on neither team to delete it', async () => {
        await endCallerMembership(submissionTeamId);
        await endCallerMembership(uploadTeamId);
        await addCallerRole(SYSTEM_ROLE.SYSTEM_ADMIN);

        await deleteUpload(submissionUploadId);

        expect(await isUploadActive()).to.be.false;
      });
    });
  });
});
