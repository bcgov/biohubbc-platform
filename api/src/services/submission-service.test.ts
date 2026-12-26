import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiConflictError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import { HTTP400 } from '../errors/http-error';
import { Blueprint } from '../models/blueprint';
import { PolicyEffect } from '../models/policy-statement';
import { SeriesWithPath } from '../models/series';
import { SubmissionSummary } from '../models/submission';
import { BlueprintRepository } from '../repositories/blueprint-repository';
import { SECURITY_APPLIED_STATUS } from '../repositories/security-repository';
import {
  ICreateSubmission,
  ISubmissionModel,
  SUBMISSION_MESSAGE_TYPE,
  SUBMISSION_STATUS_TYPE,
  SubmissionFeatureRecord,
  SubmissionRecord,
  SubmissionRecordWithSecurity,
  SubmissionRepository
} from '../repositories/submission-repository';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { PolicyService } from './access-policy/policy-service';
import { TeamPolicyService } from './access-policy/team-policy-service';
import { TeamService } from './access-policy/team-service';
import { BlueprintService } from './blueprint-service';
import { SeriesService } from './series-service';
import { SubmissionFeatureService } from './submission-feature-service';
import { SubmissionService } from './submission-service';

chai.use(sinonChai);

/**
 * Build the submitted fields of a submission of contributor 1 that is filed in no series.
 *
 * @param {Partial<ICreateSubmission>} [overrides] - Fields to change.
 * @return {ICreateSubmission} The submission to insert.
 */
function buildCreateSubmission(overrides: Partial<ICreateSubmission> = {}): ICreateSubmission {
  return {
    uuid: 'submission-uuid',
    system_user_id: 1,
    contributor_id: 1,
    name: 'name',
    description: 'description',
    comment: 'comment',
    default_blueprint_id: 4,
    series_id: null,
    ...overrides
  };
}

/**
 * Build series 12, a root series.
 *
 * @param {number} contributorId - The contributor that owns the series.
 * @return {SeriesWithPath} The series.
 */
function buildSeriesWithPath(contributorId: number): SeriesWithPath {
  return {
    series_id: 12,
    parent_series_id: null,
    contributor_id: contributorId,
    contributor_name: 'SIMS',
    name: 'Moose',
    description: null,
    depth: 1,
    can_have_subseries: true,
    path: [{ series_id: 12, name: 'Moose' }]
  };
}

describe('SubmissionService', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('insertSubmissionRecord', () => {
    const teamId = '11111111-1111-1111-1111-111111111111';
    const policyId = '22222222-2222-2222-2222-222222222222';

    const stubPolicyCreation = () => ({
      createPolicy: sinon
        .stub(PolicyService.prototype, 'createPolicyWithStatements')
        .resolves({ policy_id: policyId } as Awaited<ReturnType<PolicyService['createPolicyWithStatements']>>),
      createTeamPolicy: sinon.stub(TeamPolicyService.prototype, 'createTeamPolicy').resolves({
        team_policy_id: '33333333-3333-3333-3333-333333333333',
        team_id: teamId,
        policy_id: policyId,
        record_end_date: null
      })
    });

    /**
     * Stub the writes of a submission insert, and the series lookup that precedes them.
     *
     * @param {SeriesWithPath} [series] - The active series the lookup finds; none by default.
     * @return The stubs of the series lookup, the team insert and the submission insert.
     */
    const stubSubmissionInsert = (series?: SeriesWithPath) => {
      stubPolicyCreation();

      return {
        findSeries: sinon.stub(SeriesService.prototype, 'findSeries').resolves(series),
        createTeam: sinon.stub(TeamService.prototype, 'createTeam').resolves({
          team_id: teamId,
          name: 'Submission Team',
          description: null,
          member_count: 1
        }),
        insertRecord: sinon
          .stub(SubmissionRepository.prototype, 'insertSubmissionRecord')
          .resolves({ submission_id: 7 })
      };
    };

    it("grants the submission's team an approved policy over every feature in the submission", async () => {
      const submissionService = new SubmissionService(getMockDBConnection());
      sinon.stub(TeamService.prototype, 'createTeam').resolves({
        team_id: teamId,
        name: 'Submission Team',
        description: null,
        member_count: 1
      });
      sinon.stub(SubmissionRepository.prototype, 'insertSubmissionRecord').resolves({ submission_id: 7 });
      const { createPolicy, createTeamPolicy } = stubPolicyCreation();

      await submissionService.insertSubmissionRecord({
        uuid: 'submission-uuid',
        comment: 'comment',
        description: 'description',
        name: 'name',
        contributor_id: 1,
        system_user_id: 1,
        default_blueprint_id: 4,
        series_id: null
      });

      expect(createPolicy).to.have.been.calledOnceWithExactly(sinon.match({ status: 'approved' }), [
        { effect: PolicyEffect.ALLOW, submission_feature_urn: 'urn:7:*:*' }
      ]);
      expect(createTeamPolicy).to.have.been.calledOnceWithExactly({ team_id: teamId, policy_id: policyId });
      expect(createTeamPolicy).to.have.been.calledAfter(createPolicy);
    });

    it('should return submission_id on insert', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const createTeam = sinon.stub(TeamService.prototype, 'createTeam').resolves({
        team_id: '11111111-1111-1111-1111-111111111111',
        name: 'Submission Team',
        description: null,
        member_count: 1
      });
      const repo = sinon.stub(SubmissionRepository.prototype, 'insertSubmissionRecord').resolves({ submission_id: 1 });
      stubPolicyCreation();

      const response = await submissionService.insertSubmissionRecord(
        {
          uuid: '',
          comment: 'comment',
          description: 'description',
          name: 'name',
          contributor_id: 1,
          system_user_id: 1,
          default_blueprint_id: 4,
          series_id: null
        },
        [2, 1]
      );

      expect(createTeam).to.have.been.calledOnceWith(
        sinon.match({
          system_user_ids: [1, 2]
        })
      );
      expect(repo).to.have.been.calledOnceWith(
        sinon.match({
          team_id: '11111111-1111-1111-1111-111111111111',
          default_blueprint_id: 4
        })
      );
      expect(repo).to.be.calledOnce;
      expect(response).to.be.eql({ submission_id: 1 });
    });

    it('files the submission in a series of its own contributor', async () => {
      const { findSeries, createTeam, insertRecord } = stubSubmissionInsert(buildSeriesWithPath(1));
      const submission = buildCreateSubmission({ series_id: 12 });

      await new SubmissionService(getMockDBConnection()).insertSubmissionRecord(submission);

      expect(findSeries).to.have.been.calledOnceWithExactly(12);
      expect(insertRecord).to.have.been.calledOnce;
      expect(insertRecord.firstCall.args[0]).to.deep.equal({ ...submission, team_id: teamId });
      expect(createTeam).to.have.been.calledAfter(findSeries);
    });

    it('answers 400 for a series that is missing or has ended, before a team is created', async () => {
      const { createTeam, insertRecord } = stubSubmissionInsert();

      try {
        await new SubmissionService(getMockDBConnection()).insertSubmissionRecord(
          buildCreateSubmission({ series_id: 12 })
        );
        expect.fail('Expected a missing series to be rejected');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal('Series not found');
      }

      expect(createTeam).to.have.callCount(0);
      expect(insertRecord).to.have.callCount(0);
    });

    it('answers 409 for a series of another contributor, before a team is created', async () => {
      const { createTeam, insertRecord } = stubSubmissionInsert(buildSeriesWithPath(2));

      try {
        await new SubmissionService(getMockDBConnection()).insertSubmissionRecord(
          buildCreateSubmission({ series_id: 12 })
        );
        expect.fail('Expected a series of another contributor to be rejected');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiConflictError);
        expect((error as ApiConflictError).message).to.equal('Series belongs to another contributor');
      }

      expect(createTeam).to.have.callCount(0);
      expect(insertRecord).to.have.callCount(0);
    });

    it('files a submission that names no series in no series', async () => {
      const { findSeries, insertRecord } = stubSubmissionInsert();

      await new SubmissionService(getMockDBConnection()).insertSubmissionRecord(
        buildCreateSubmission({ series_id: null })
      );

      expect(findSeries).to.have.callCount(0);
      expect(insertRecord).to.have.been.calledOnce;
      expect(insertRecord.firstCall.args[0].series_id).to.be.null;
    });
  });

  describe('submission feature pages', () => {
    const pagination: ApiPaginationOptions = { page: 2, limit: 10 };

    it("returns a page of the submission's published features in the lifecycle with its total", async () => {
      const features = [
        {
          submission_id: 7,
          submission_feature_id: 20,
          feature_type_name: 'observation',
          feature_type_id: 3
        }
      ];
      const listStub = sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionFeatures').resolves(features);
      const countStub = sinon.stub(SubmissionFeatureService.prototype, 'getSubmissionFeaturesCount').resolves(11);

      const filters = { lifecycle: 'superseded' as const, featureTypeName: 'observation' };

      const page = await new SubmissionService(getMockDBConnection()).getSubmissionFeaturePage(7, filters, pagination);

      expect(listStub).to.have.been.calledOnceWithExactly(7, filters, pagination);
      expect(countStub).to.have.been.calledOnceWithExactly(7, filters);
      expect(page.features).to.eql(features);
      expect(page.pagination.total).to.equal(11);
    });

    it("returns the feature types of the submission's published current features", async () => {
      const featureTypes = [{ feature_type_name: 'observation' }];
      const typesStub = sinon
        .stub(SubmissionFeatureService.prototype, 'getSubmissionFeatureTypes')
        .resolves(featureTypes);

      expect(await new SubmissionService(getMockDBConnection()).getSubmissionFeatureTypes(7)).to.eql(featureTypes);
      expect(typesStub).to.have.been.calledOnceWithExactly(7, { lifecycle: 'current' });
    });
  });

  describe('submission default blueprint', () => {
    const blueprint: Blueprint = {
      blueprint_id: 3,
      name: 'Wildlife',
      version_number: 1,
      description: null,
      is_default: false,
      parent_blueprint_id: null,
      record_effective_date: '2026-01-01',
      record_end_date: '2026-06-01'
    };
    let submissionService: SubmissionService;

    beforeEach(() => {
      submissionService = new SubmissionService(getMockDBConnection());
    });

    it('uses the submission default without consulting the system default or its availability', async () => {
      sinon
        .stub(SubmissionRepository.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ default_blueprint_id: 3 } as ISubmissionModel);
      const systemDefault = sinon.stub(BlueprintRepository.prototype, 'findDefaultBlueprintId');
      const active = sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById');
      sinon.stub(BlueprintService.prototype, 'getBlueprint').resolves(blueprint);

      expect(await submissionService.findSubmissionDefaultBlueprintId(7)).to.equal(3);
      expect(await submissionService.getSubmissionDefaultBlueprint(7)).to.equal(blueprint);
      expect(systemDefault).not.to.have.been.called;
      expect(active).not.to.have.been.called;
    });

    it('falls back to the system default when the submission has no default', async () => {
      sinon
        .stub(SubmissionRepository.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ default_blueprint_id: null } as ISubmissionModel);
      sinon.stub(BlueprintRepository.prototype, 'findDefaultBlueprintId').resolves(1);

      expect(await submissionService.findSubmissionDefaultBlueprintId(7)).to.equal(1);
    });

    it('reports not found when neither default exists', async () => {
      sinon
        .stub(SubmissionRepository.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ default_blueprint_id: null } as ISubmissionModel);
      sinon.stub(BlueprintRepository.prototype, 'findDefaultBlueprintId').resolves(null);

      expect(await submissionService.findSubmissionDefaultBlueprintId(7)).to.be.null;
      try {
        await submissionService.getSubmissionDefaultBlueprint(7);
        expect.fail('Expected ApiNotFoundError');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }
    });

    it('sets an available blueprint as the submission default', async () => {
      sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(3);
      const update = sinon.stub(SubmissionRepository.prototype, 'updateSubmissionDefaultBlueprint').resolves();

      await submissionService.updateSubmissionDefaultBlueprint(7, 3);

      expect(update).to.have.been.calledOnceWithExactly(7, 3);
    });

    it('rejects a blueprint that is not available without changing the submission', async () => {
      sinon.stub(BlueprintRepository.prototype, 'findActiveBlueprintById').resolves(null);
      const update = sinon.stub(SubmissionRepository.prototype, 'updateSubmissionDefaultBlueprint');

      try {
        await submissionService.updateSubmissionDefaultBlueprint(7, 99);
        expect.fail('Expected HTTP400');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP400);
      }
      expect(update).not.to.have.been.called;
    });
  });

  describe('updateSubmissionSeries', () => {
    const series: SeriesWithPath = {
      series_id: 9,
      parent_series_id: null,
      contributor_id: 3,
      contributor_name: 'SIMS',
      name: 'Moose',
      description: null,
      depth: 1,
      can_have_subseries: true,
      path: [{ series_id: 9, name: 'Moose' }]
    };
    let submissionService: SubmissionService;
    let find: sinon.SinonStub;
    let owned: sinon.SinonStub;
    let update: sinon.SinonStub;

    beforeEach(() => {
      submissionService = new SubmissionService(getMockDBConnection());
      find = sinon
        .stub(SubmissionRepository.prototype, 'findSubmissionSeriesAssignment')
        .resolves({ submission_id: 7, contributor_id: 3, series_id: null });
      owned = sinon.stub(SeriesService.prototype, 'getSeriesOwnedByContributor').resolves(series);
      update = sinon.stub(SubmissionRepository.prototype, 'updateSubmissionSeries').resolves();
    });

    it('answers not found for a missing or ended submission before reading any series', async () => {
      find.resolves(undefined);

      try {
        await submissionService.updateSubmissionSeries(7, 9);
        expect.fail('Expected ApiNotFoundError');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
        expect((error as ApiNotFoundError).message).to.equal('Submission not found');
      }

      expect(find).to.have.been.calledOnceWithExactly(7);
      expect(owned).to.have.callCount(0);
      expect(update).to.have.callCount(0);
    });

    it("checks the series against the submission's contributor, then files the submission", async () => {
      await submissionService.updateSubmissionSeries(7, 9);

      expect(owned).to.have.been.calledOnceWithExactly(9, 3);
      expect(update).to.have.been.calledOnceWithExactly(7, 9);
      sinon.assert.callOrder(find, owned, update);
    });

    it('moves a submission that is in another series', async () => {
      find.resolves({ submission_id: 7, contributor_id: 3, series_id: 4 });

      await submissionService.updateSubmissionSeries(7, 9);

      expect(update).to.have.been.calledOnceWithExactly(7, 9);
    });

    for (const { name, failure } of [
      { name: 'a missing series', failure: new ApiNotFoundError('Series not found') },
      {
        name: 'a series of another contributor',
        failure: new ApiConflictError('Series belongs to another contributor')
      }
    ]) {
      it(`passes ${name} through without writing`, async () => {
        owned.rejects(failure);

        try {
          await submissionService.updateSubmissionSeries(7, 9);
          expect.fail('Expected the series check to reject');
        } catch (error) {
          expect(error).to.equal(failure);
        }

        expect(update).to.have.callCount(0);
      });
    }

    it('removes a submission from its series without reading any series', async () => {
      find.resolves({ submission_id: 7, contributor_id: 3, series_id: 9 });

      await submissionService.updateSubmissionSeries(7, null);

      expect(owned).to.have.callCount(0);
      expect(update).to.have.callCount(1);
      expect(update.firstCall.args).to.deep.equal([7, null]);
    });

    it('writes nothing when the submission is already in the series', async () => {
      find.resolves({ submission_id: 7, contributor_id: 3, series_id: 9 });

      await submissionService.updateSubmissionSeries(7, 9);

      expect(owned).to.have.been.calledOnceWithExactly(9, 3);
      expect(update).to.have.callCount(0);
    });

    it('writes nothing when the submission is already in no series', async () => {
      await submissionService.updateSubmissionSeries(7, null);

      expect(find).to.have.been.calledOnceWithExactly(7);
      expect(owned).to.have.callCount(0);
      expect(update).to.have.callCount(0);
    });

    it('removes a submission that is still in the series the caller last saw it in', async () => {
      find.resolves({ submission_id: 7, contributor_id: 3, series_id: 9 });

      await submissionService.updateSubmissionSeries(7, null, 9);

      expect(update).to.have.callCount(1);
      expect(update.firstCall.args).to.deep.equal([7, null]);
    });

    for (const seriesId of [null, 9]) {
      it(`leaves a submission that has been moved to another series, for a seriesId of ${seriesId}`, async () => {
        find.resolves({ submission_id: 7, contributor_id: 3, series_id: 4 });

        try {
          await submissionService.updateSubmissionSeries(7, seriesId, 9);
          expect.fail('Expected ApiConflictError');
        } catch (error) {
          expect(error).to.be.instanceOf(ApiConflictError);
          expect((error as ApiConflictError).message).to.equal('Submission has been moved to another series');
        }

        expect(owned).to.have.callCount(0);
        expect(update).to.have.callCount(0);
      });
    }

    it('writes nothing for a removal named with a series when the submission is already in no series', async () => {
      await submissionService.updateSubmissionSeries(7, null, 9);

      expect(update).to.have.callCount(0);
    });
  });

  describe('insertSubmissionRecordWithPotentialConflict', () => {
    it('should return submission_id on get or insert', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const mockSubmissionRecord: SubmissionRecord = {
        submission_id: 1,
        uuid: '123-456-789',
        security_review_timestamp: '2023-12-12',
        submitted_timestamp: '2023-12-12',
        system_user_id: 3,
        contributor_id: 1,
        name: 'name',
        description: 'description',
        comment: 'comment',
        publish_timestamp: '2023-12-12',
        record_end_date: '2023-12-12',
        create_date: '2023-12-12',
        create_user: 1,
        update_date: null,
        update_user: null,
        revision_count: 0
      };

      const repo = sinon
        .stub(SubmissionRepository.prototype, 'insertSubmissionRecordWithPotentialConflict')
        .resolves(mockSubmissionRecord);
      const createTeam = sinon.stub(TeamService.prototype, 'createTeam').resolves({
        team_id: '11111111-1111-1111-1111-111111111111',
        name: 'Submission Team',
        description: null,
        member_count: 1
      });

      const response = await submissionService.insertSubmissionRecordWithPotentialConflict(
        '123-456-789',
        'submission name',
        'submission desc',
        'submission comment',
        3,
        1
      );

      expect(createTeam).to.have.been.calledOnceWith(
        sinon.match({
          system_user_ids: [3]
        })
      );
      expect(repo).to.have.been.calledOnceWith(
        '123-456-789',
        'submission name',
        'submission desc',
        'submission comment',
        3,
        1,
        '11111111-1111-1111-1111-111111111111'
      );
      expect(response).to.be.eql(mockSubmissionRecord);
    });
  });

  describe('getSubmissionRecordBySubmissionId', () => {
    it('should return submission_id on update', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const repo = sinon
        .stub(SubmissionRepository.prototype, 'getSubmissionRecordBySubmissionId')
        .resolves({ test: 'test' } as unknown as ISubmissionModel);

      const response = await submissionService.getSubmissionRecordBySubmissionId(1);

      expect(repo).to.be.calledOnce;
      expect(response).to.be.eql({ test: 'test' });
    });
  });

  describe('getSubmissionIdByUUID', () => {
    it('should return submission_id on update', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const repo = sinon.stub(SubmissionRepository.prototype, 'getSubmissionIdByUUID').resolves({ submission_id: 1 });

      const response = await submissionService.getSubmissionIdByUUID('test');

      expect(repo).to.be.calledOnce;
      expect(response).to.be.eql({ submission_id: 1 });
    });
  });

  describe('insertSubmissionStatus', () => {
    it('should return submission status data', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const repo = sinon
        .stub(SubmissionRepository.prototype, 'insertSubmissionStatus')
        .resolves({ submission_status_id: 1, submission_status_type_id: 1 });

      const response = await submissionService.insertSubmissionStatus(1, SUBMISSION_STATUS_TYPE.INGESTED);

      expect(repo).to.be.calledOnce;
      expect(response).to.be.eql({ submission_status_id: 1, submission_status_type_id: 1 });
    });
  });

  describe('insertSubmissionMessage', () => {
    it('should return submission message data', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const repo = sinon
        .stub(SubmissionRepository.prototype, 'insertSubmissionMessage')
        .resolves({ submission_message_id: 1, submission_message_type_id: 1 });

      const response = await submissionService.insertSubmissionMessage(
        1,
        SUBMISSION_MESSAGE_TYPE.ERROR,
        'some message'
      );

      expect(repo).to.be.calledOnce;
      expect(response).to.be.eql({ submission_message_id: 1, submission_message_type_id: 1 });
    });
  });

  describe('insertSubmissionStatusAndMessage', () => {
    it('should return submission status id and message id', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const mockMessageResponse = { submission_message_id: 1, submission_message_type_id: 1 };
      const mockStatusResponse = { submission_status_id: 2, submission_status_type_id: 2 };

      const repoStatus = sinon
        .stub(SubmissionRepository.prototype, 'insertSubmissionStatus')
        .resolves(mockStatusResponse);

      const repoMessage = sinon
        .stub(SubmissionRepository.prototype, 'insertSubmissionMessage')
        .resolves(mockMessageResponse);

      const response = await submissionService.insertSubmissionStatusAndMessage(
        1,
        SUBMISSION_STATUS_TYPE.FAILED_METADATA_TO_ES,
        SUBMISSION_MESSAGE_TYPE.ERROR,
        'message'
      );
      expect(repoStatus).to.be.calledOnce;
      expect(repoMessage).to.be.calledOnce;
      expect(response).to.be.eql({
        submission_status_id: 2,
        submission_message_id: 1
      });
    });
  });

  describe('getAdminSubmissionList', () => {
    it('passes the filters to the page and the count and returns pagination totals', async () => {
      const submissionService = new SubmissionService(getMockDBConnection());
      const submission = {
        submission_id: 1,
        uuid: '123e4567-e89b-12d3-a456-426614174000',
        name: 'Moose survey',
        contributor_name: 'contributor',
        submitted_timestamp: '2026-10-01',
        publish_timestamp: null
      };
      const list = sinon.stub(SubmissionRepository.prototype, 'getAdminSubmissionList').resolves([submission]);
      const count = sinon.stub(SubmissionRepository.prototype, 'getAdminSubmissionCount').resolves(21);
      const filters = { keyword: 'moose' };
      const pagination = { page: 3, limit: 10, sort: 'name', order: 'asc' as const };

      const result = await submissionService.getAdminSubmissionList(filters, pagination);

      expect(list).to.have.been.calledOnceWithExactly(filters, pagination);
      expect(count).to.have.been.calledOnceWithExactly(filters);
      expect(result).to.eql({
        submissions: [submission],
        pagination: { total: 21, per_page: 10, current_page: 3, last_page: 3, sort: 'name', order: 'asc' }
      });
    });
  });

  describe('getSubmissionsByUserId', () => {
    it('should return submissions accessible to the given user', async () => {
      const mockSubmissionRecords: SubmissionSummary[] = [
        {
          submission_id: 1,
          uuid: '123-456-789',
          submitted_timestamp: '2023-12-12',
          contributor_id: 1,
          system_user_id: 3,
          name: 'name',
          description: 'description',
          comment: 'comment',
          publish_timestamp: null,
          create_user: 1,
          update_user: null,
          security: SECURITY_APPLIED_STATUS.UNSECURED,
          regions: []
        }
      ];

      const mockDBConnection = getMockDBConnection();

      const getSubmissionsByUserIdStub = sinon
        .stub(SubmissionRepository.prototype, 'getSubmissionsByUserId')
        .resolves(mockSubmissionRecords);

      const submissionService = new SubmissionService(mockDBConnection);
      const pagination: ApiPaginationOptions = { page: 1, limit: 10, sort: 'submitted_timestamp', order: 'desc' };

      const response = await submissionService.getSubmissionsByUserId(3, pagination);

      expect(getSubmissionsByUserIdStub).to.be.calledOnceWith(3, pagination);
      expect(response).to.be.eql(mockSubmissionRecords);
    });
  });

  describe('getSubmissionRecordBySubmissionIdWithSecurity', () => {
    it('should return a submission observation record', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const mockResponse: SubmissionRecordWithSecurity = {
        submission_id: 1,
        uuid: 'string',
        security_review_timestamp: null,
        submitted_timestamp: 'string',
        system_user_id: 3,
        contributor_id: 1,
        name: 'string',
        description: null,
        publish_timestamp: '2023-12-12',
        record_end_date: 'string',
        create_date: 'string',
        create_user: 1,
        update_date: null,
        update_user: null,
        revision_count: 1,
        security: SECURITY_APPLIED_STATUS.SECURED,
        contributor_name: 'contributor',
        last_approved_upload_date: null,
        feature_types: []
      };

      const repo = sinon
        .stub(SubmissionRepository.prototype, 'getSubmissionRecordBySubmissionIdWithSecurity')
        .resolves(mockResponse);

      const response = await submissionService.getSubmissionRecordBySubmissionIdWithSecurity(1, 42);

      expect(repo).to.be.calledOnceWith(1, 42);
      expect(response).to.be.eql(mockResponse);
    });
  });

  describe('createMessages', () => {
    beforeEach(() => {
      sinon.restore();
    });

    it('should create messages and return void', async () => {
      const submissionId = 1;

      const mockMessages = [
        {
          submission_message_type_id: 2,
          label: 'label1',
          message: 'message1',
          data: null
        },
        {
          submission_message_type_id: 3,
          label: 'label2',
          message: 'message2',
          data: {
            dataField: 'dataField'
          }
        }
      ];

      const mockDBConnection = getMockDBConnection();

      const createMessagesStub = sinon.stub(SubmissionRepository.prototype, 'createMessages').resolves(undefined);

      const submissionService = new SubmissionService(mockDBConnection);

      const response = await submissionService.createMessages(submissionId, mockMessages);

      expect(createMessagesStub).to.have.been.calledOnceWith([
        {
          submission_id: submissionId,
          submission_message_type_id: 2,
          label: 'label1',
          message: 'message1',
          data: null
        },
        {
          submission_id: submissionId,
          submission_message_type_id: 3,
          label: 'label2',
          message: 'message2',
          data: {
            dataField: 'dataField'
          }
        }
      ]);
      expect(response).to.be.undefined;
    });
  });

  describe('getSubmissionRootFeature', () => {
    it('finds and returns submission features', async () => {
      const mockDBConnection = getMockDBConnection();
      const submissionService = new SubmissionService(mockDBConnection);

      const submissionFeature: SubmissionFeatureRecord = {
        submission_feature_id: 2,
        uuid: '234-456-234',
        urn: 'urn:3:survey:2',
        submission_id: 3,
        feature_type_id: 1,
        source_id: 'source-id',
        data: {},
        content_hash: null,
        reconciliation: null,
        successor_submission_feature_id: null,
        parent_submission_feature_id: 1,
        record_effective_date: '2024-01-01',
        record_end_date: null,
        create_date: '2024-01-01'
      };

      const getSubmissionRootFeatureStub = sinon
        .stub(SubmissionRepository.prototype, 'getSubmissionRootFeature')
        .resolves(submissionFeature);

      const submissionId = 1;

      const response = await submissionService.getSubmissionRootFeature(submissionId);

      expect(getSubmissionRootFeatureStub).to.be.calledOnceWith(submissionId);
      expect(response).to.be.eql(submissionFeature);
    });
  });
});
