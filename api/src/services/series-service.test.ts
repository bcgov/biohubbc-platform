import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { captureRejection } from '../__integration__/helpers/test-rejection-helpers';
import { getMockDBConnection } from '../__mocks__/db';
import { MAX_SERIES_DEPTH } from '../constants/series';
import { ApiConflictError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import {
  AccessibleSeries,
  CreateSeries,
  MatchedSeries,
  PublicSeries,
  SeriesPathItem,
  SeriesRecord,
  SeriesWithAccessiblePath,
  SeriesWithCounts,
  SeriesWithPath,
  SubmissionWithSeriesPath,
  SubmissionWithUploadCount,
  Subseries
} from '../models/series';
import { SubmissionUploadSubmitter } from '../models/submission-upload';
import { Team } from '../models/team';
import { ContributorRepository } from '../repositories/contributor-repository';
import { SeriesRepository } from '../repositories/series-repository';
import { ApiPaginationOptions } from '../zod-schema/pagination';
import { TeamService } from './access-policy/team-service';
import { SeriesService } from './series-service';
import { UserService } from './user-service';

chai.use(sinonChai);

const teamId = '11111111-1111-1111-1111-111111111111';

const mockTeam: Team = {
  team_id: teamId,
  name: 'Series Team 22222222-2222-2222-2222-222222222222',
  description: 'Auto-generated team whose members can see a series in the Portal.',
  member_count: 2
};

const mockRecord: SeriesRecord = {
  series_id: 10,
  parent_series_id: null,
  contributor_id: 1,
  team_id: teamId,
  name: 'Skeena Region Moose Habitat Monitoring',
  description: null,
  record_end_date: null,
  create_date: '2026-12-24T00:00:00.000Z',
  create_user: 5,
  update_date: null,
  update_user: null,
  revision_count: 0
};

const mockParent: SeriesWithPath = {
  series_id: 10,
  parent_series_id: null,
  contributor_id: 1,
  name: 'Skeena Region Moose Habitat Monitoring',
  description: null,
  contributor_name: 'SIMS',
  depth: 1,
  can_have_subseries: true,
  path: [{ series_id: 10, name: 'Skeena Region Moose Habitat Monitoring' }]
};

const mockSeriesWithCounts: SeriesWithCounts = {
  series_id: 11,
  name: '2025',
  description: null,
  contributor_id: 1,
  contributor_name: 'SIMS',
  subseries_count: 2,
  submission_count: 3
};

const mockSubmission: SubmissionWithUploadCount = {
  submission_id: 12,
  name: 'Moose survey',
  submitted_timestamp: '2026-10-01T00:00:00.000Z',
  upload_count: 2
};

describe('SeriesService', () => {
  let service: SeriesService;
  let findSeriesWithPathStub: sinon.SinonStub;
  let findSeriesByNameStub: sinon.SinonStub;
  let insertSeriesStub: sinon.SinonStub;
  let createTeamStub: sinon.SinonStub;

  beforeEach(() => {
    service = new SeriesService(getMockDBConnection());
    findSeriesWithPathStub = sinon.stub(SeriesRepository.prototype, 'findSeriesWithPath').resolves(mockParent);
    findSeriesByNameStub = sinon.stub(SeriesRepository.prototype, 'findSeriesByName').resolves(undefined);
    insertSeriesStub = sinon.stub(SeriesRepository.prototype, 'insertSeries').resolves(mockRecord);
    createTeamStub = sinon.stub(TeamService.prototype, 'createTeam').resolves(mockTeam);
  });

  afterEach(() => sinon.restore());

  describe('insertSeries', () => {
    it('creates the team and then a root series on it, and returns the series', async () => {
      const result = await service.insertSeries(
        {
          contributor_id: 1,
          parent_series_id: null,
          name: 'Skeena Region Moose Habitat Monitoring',
          description: null
        },
        [5, 6]
      );

      expect(result).to.equal(mockRecord);
      expect(findSeriesWithPathStub.callCount).to.equal(0);
      expect(findSeriesByNameStub).to.have.been.calledOnceWithExactly(
        1,
        null,
        'Skeena Region Moose Habitat Monitoring'
      );
      expect(createTeamStub).to.have.been.calledOnce;
      expect(createTeamStub.firstCall.args[0].name).to.match(
        /^Series Team [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );
      expect(createTeamStub.firstCall.args[0].description).to.equal(
        'Auto-generated team whose members can see a series in the Portal.'
      );
      expect(createTeamStub.firstCall.args[0].system_user_ids).to.eql([5, 6]);
      expect(insertSeriesStub).to.have.been.calledOnceWithExactly({
        contributor_id: 1,
        parent_series_id: null,
        name: 'Skeena Region Moose Habitat Monitoring',
        description: null,
        team_id: teamId
      });
      expect(createTeamStub).to.have.been.calledBefore(insertSeriesStub);
    });

    it('creates a subseries under an active parent of the same contributor that can take one', async () => {
      const subseries = { ...mockRecord, series_id: 11, parent_series_id: 10, name: '2025' };
      insertSeriesStub.resolves(subseries);

      const result = await service.insertSeries(
        { contributor_id: 1, parent_series_id: 10, name: '2025', description: 'Second year' },
        [5]
      );

      expect(result).to.equal(subseries);
      expect(findSeriesWithPathStub).to.have.been.calledOnceWithExactly(10);
      expect(findSeriesByNameStub).to.have.been.calledOnceWithExactly(1, 10, '2025');
      expect(insertSeriesStub).to.have.been.calledOnceWithExactly({
        contributor_id: 1,
        parent_series_id: 10,
        name: '2025',
        description: 'Second year',
        team_id: teamId
      });
    });

    it('trims the name and the description before checking the name and writing', async () => {
      await service.insertSeries(
        { contributor_id: 1, parent_series_id: null, name: '  Moose  ', description: ' Notes ' },
        [5]
      );

      expect(findSeriesByNameStub).to.have.been.calledOnceWithExactly(1, null, 'Moose');
      expect(insertSeriesStub.firstCall.args[0].name).to.equal('Moose');
      expect(insertSeriesStub.firstCall.args[0].description).to.equal('Notes');
    });

    it('stores a blank description as null', async () => {
      await service.insertSeries({ contributor_id: 1, parent_series_id: null, name: 'Moose', description: '   ' }, [5]);

      expect(insertSeriesStub.firstCall.args[0].description).to.be.null;
    });

    it('puts a system user that is listed twice on the team once', async () => {
      await service.insertSeries(
        { contributor_id: 1, parent_series_id: null, name: 'Moose', description: null },
        [5, 6, 5]
      );

      expect(createTeamStub.firstCall.args[0].system_user_ids).to.eql([5, 6]);
    });

    it('rejects a blank name before reading or writing anything', async () => {
      const error = await captureRejection(
        service.insertSeries({ contributor_id: 1, parent_series_id: 10, name: '   ', description: null }, [5])
      );

      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Series name is required');
      expect(findSeriesWithPathStub.callCount).to.equal(0);
      expect(findSeriesByNameStub.callCount).to.equal(0);
      expect(createTeamStub.callCount).to.equal(0);
      expect(insertSeriesStub.callCount).to.equal(0);
    });

    it('rejects a parent that does not exist or has ended', async () => {
      findSeriesWithPathStub.resolves(undefined);

      const error = await captureRejection(
        service.insertSeries({ contributor_id: 1, parent_series_id: 10, name: '2025', description: null }, [5])
      );

      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Parent series not found');
      expect(findSeriesByNameStub.callCount).to.equal(0);
      expect(createTeamStub.callCount).to.equal(0);
      expect(insertSeriesStub.callCount).to.equal(0);
    });

    it('rejects a parent that belongs to another contributor, whatever its depth', async () => {
      findSeriesWithPathStub.resolves({
        ...mockParent,
        contributor_id: 2,
        depth: MAX_SERIES_DEPTH,
        can_have_subseries: false
      });

      const error = await captureRejection(
        service.insertSeries({ contributor_id: 1, parent_series_id: 10, name: '2025', description: null }, [5])
      );

      expect(error).to.be.instanceOf(ApiConflictError);
      expect((error as ApiConflictError).message).to.equal('Parent series belongs to another contributor');
      expect(findSeriesByNameStub.callCount).to.equal(0);
      expect(createTeamStub.callCount).to.equal(0);
      expect(insertSeriesStub.callCount).to.equal(0);
    });

    it('rejects a parent at the deepest level', async () => {
      findSeriesWithPathStub.resolves({ ...mockParent, depth: MAX_SERIES_DEPTH, can_have_subseries: false });

      const error = await captureRejection(
        service.insertSeries({ contributor_id: 1, parent_series_id: 10, name: '2025', description: null }, [5])
      );

      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal(
        `A series can be nested at most ${MAX_SERIES_DEPTH} levels deep`
      );
      expect(findSeriesByNameStub.callCount).to.equal(0);
      expect(createTeamStub.callCount).to.equal(0);
      expect(insertSeriesStub.callCount).to.equal(0);
    });

    it('rejects a name an active series at the level already has, before a team is created', async () => {
      findSeriesByNameStub.resolves(mockRecord);

      const error = await captureRejection(
        service.insertSeries({ contributor_id: 1, parent_series_id: null, name: ' MOOSE ', description: null }, [5])
      );

      expect(error).to.be.instanceOf(ApiConflictError);
      expect((error as ApiConflictError).message).to.equal('A series with this name already exists');
      expect(findSeriesByNameStub).to.have.been.calledOnceWithExactly(1, null, 'MOOSE');
      expect(createTeamStub.callCount).to.equal(0);
      expect(insertSeriesStub.callCount).to.equal(0);
    });

    it('rejects with the same conflict when the insert writes no row', async () => {
      insertSeriesStub.resolves(undefined);

      const error = await captureRejection(
        service.insertSeries({ contributor_id: 1, parent_series_id: null, name: 'Moose', description: null }, [5])
      );

      expect(error).to.be.instanceOf(ApiConflictError);
      expect((error as ApiConflictError).message).to.equal('A series with this name already exists');
      expect(createTeamStub.callCount).to.equal(1);
      expect(insertSeriesStub.callCount).to.equal(1);
    });
  });

  describe('findSeries', () => {
    it('returns the active series the repository finds', async () => {
      const result = await service.findSeries(10);

      expect(result).to.equal(mockParent);
      expect(findSeriesWithPathStub).to.have.been.calledOnceWithExactly(10);
    });

    it('returns undefined for a series that does not exist or has ended', async () => {
      findSeriesWithPathStub.resolves(undefined);

      const result = await service.findSeries(10);

      expect(result).to.be.undefined;
    });
  });

  describe('getSeries', () => {
    it('returns the series with its path', async () => {
      const result = await service.getSeries(10);

      expect(result).to.equal(mockParent);
      expect(findSeriesWithPathStub).to.have.been.calledOnceWithExactly(10);
    });

    it('rejects with not found for a series that does not exist or has ended', async () => {
      findSeriesWithPathStub.resolves(undefined);

      const error = await captureRejection(service.getSeries(10));

      expect(error).to.be.instanceOf(ApiNotFoundError);
      expect((error as ApiNotFoundError).message).to.equal('Series not found');
    });
  });

  describe('createSeries', () => {
    const newSeries: CreateSeries = { contributor_id: 1, parent_series_id: null, name: 'Moose', description: null };
    const submitters: SubmissionUploadSubmitter[] = [
      { guid: 'ABC', identifier: 'first', identitySource: 'IDIR' },
      { guid: 'DEF', identifier: 'second', identitySource: 'IDIR' }
    ];
    let findContributorStub: sinon.SinonStub;
    let validateSubmittersActiveStub: sinon.SinonStub;
    let ensureSystemUsersStub: sinon.SinonStub;

    beforeEach(() => {
      service = new SeriesService(getMockDBConnection({ systemUserId: () => 5 }));
      findContributorStub = sinon
        .stub(ContributorRepository.prototype, 'findContributorById')
        .resolves({ contributor_id: 1, client_id: 'SIMS' });
      validateSubmittersActiveStub = sinon.stub(UserService.prototype, 'validateSubmittersActive').resolves();
      ensureSystemUsersStub = sinon.stub(UserService.prototype, 'ensureSystemUsers').resolves([12, 13]);
    });

    it('rejects an unknown or ended contributor before resolving submitters or creating anything', async () => {
      findContributorStub.resolves(undefined);
      const insert = sinon.stub(service, 'insertSeries');

      const error = await captureRejection(service.createSeries(newSeries, submitters));

      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Contributor not found');
      expect(ensureSystemUsersStub).to.have.callCount(0);
      expect(insert).to.have.callCount(0);
    });

    it('rejects an inactive submitter before adding any submitter or creating anything', async () => {
      const failure = new ApiValidationError('Submitter account is inactive');
      validateSubmittersActiveStub.rejects(failure);
      const insert = sinon.stub(service, 'insertSeries');

      const error = await captureRejection(service.createSeries(newSeries, submitters));

      expect(error).to.equal(failure);
      expect(validateSubmittersActiveStub).to.have.been.calledOnceWithExactly(submitters);
      expect(ensureSystemUsersStub).to.have.callCount(0);
      expect(insert).to.have.callCount(0);
    });

    it('puts the caller and the resolved submitters on the team and returns the series read back', async () => {
      const insert = sinon.stub(service, 'insertSeries').resolves(mockRecord);
      const get = sinon.stub(service, 'getSeries').resolves(mockParent);

      const result = await service.createSeries(newSeries, submitters);

      expect(result).to.equal(mockParent);
      expect(findContributorStub).to.have.been.calledOnceWithExactly(1);
      expect(ensureSystemUsersStub).to.have.been.calledOnceWithExactly(submitters);
      expect(insert).to.have.been.calledOnceWithExactly(newSeries, [5, 12, 13]);
      expect(get).to.have.been.calledOnceWithExactly(10);
    });

    it('passes a rule the series breaks through', async () => {
      const failure = new ApiConflictError('A series with this name already exists');
      sinon.stub(service, 'insertSeries').rejects(failure);
      const get = sinon.stub(service, 'getSeries');

      const error = await captureRejection(service.createSeries(newSeries, submitters));

      expect(error).to.equal(failure);
      expect(get).to.have.callCount(0);
    });
  });

  describe('getSeriesList', () => {
    it('returns the page of root series and its totals', async () => {
      const list = sinon.stub(SeriesRepository.prototype, 'getSeriesList').resolves([mockSeriesWithCounts]);
      const count = sinon.stub(SeriesRepository.prototype, 'getSeriesCount').resolves(21);
      const pagination: ApiPaginationOptions = { page: 3, limit: 10, sort: 'name', order: 'asc' };

      const result = await service.getSeriesList({ keyword: 'moose' }, pagination);

      expect(list).to.have.been.calledOnceWithExactly({ parentSeriesId: null, keyword: 'moose' }, pagination);
      expect(count).to.have.been.calledOnceWithExactly({ parentSeriesId: null, keyword: 'moose' });
      expect(result).to.eql({
        series: [mockSeriesWithCounts],
        pagination: { total: 21, per_page: 10, current_page: 3, last_page: 3, sort: 'name', order: 'asc' }
      });
    });

    for (const { keyword, expected } of [
      { keyword: '  moose ', expected: 'moose' },
      { keyword: '   ', expected: undefined }
    ]) {
      it(`filters by ${JSON.stringify(expected)} for the keyword ${JSON.stringify(keyword)}`, async () => {
        const list = sinon.stub(SeriesRepository.prototype, 'getSeriesList').resolves([]);
        const count = sinon.stub(SeriesRepository.prototype, 'getSeriesCount').resolves(0);
        const pagination: ApiPaginationOptions = { page: 1, limit: 25 };

        await service.getSeriesList({ keyword }, pagination);

        expect(list).to.have.been.calledOnceWithExactly({ parentSeriesId: null, keyword: expected }, pagination);
        expect(count).to.have.been.calledOnceWithExactly({ parentSeriesId: null, keyword: expected });
      });
    }
  });

  describe('getSubseriesList', () => {
    const pagination: ApiPaginationOptions = { page: 1, limit: 25 };

    for (const { keyword, expected } of [
      { keyword: '  2025 ', expected: '2025' },
      { keyword: '   ', expected: undefined }
    ]) {
      it(`filters by ${JSON.stringify(expected)} for the keyword ${JSON.stringify(keyword)}`, async () => {
        const list = sinon.stub(SeriesRepository.prototype, 'getSeriesList').resolves([]);
        const count = sinon.stub(SeriesRepository.prototype, 'getSeriesCount').resolves(0);

        await service.getSubseriesList(10, { keyword }, pagination);

        expect(list).to.have.been.calledOnceWithExactly({ parentSeriesId: 10, keyword: expected }, pagination);
        expect(count).to.have.been.calledOnceWithExactly({ parentSeriesId: 10, keyword: expected });
      });
    }

    it('returns the page of direct subseries and its totals', async () => {
      const list = sinon.stub(SeriesRepository.prototype, 'getSeriesList').resolves([mockSeriesWithCounts]);
      const count = sinon.stub(SeriesRepository.prototype, 'getSeriesCount').resolves(1);

      const result = await service.getSubseriesList(10, {}, pagination);

      expect(findSeriesWithPathStub).to.have.been.calledOnceWithExactly(10);
      expect(list).to.have.been.calledOnceWithExactly({ parentSeriesId: 10, keyword: undefined }, pagination);
      expect(count).to.have.been.calledOnceWithExactly({ parentSeriesId: 10, keyword: undefined });
      expect(result).to.eql({
        series: [mockSeriesWithCounts],
        pagination: { total: 1, per_page: 25, current_page: 1, last_page: 1, sort: undefined, order: undefined }
      });
    });

    it('answers not found for a missing or ended series before listing', async () => {
      const failure = new ApiNotFoundError('Series not found');
      sinon.stub(service, 'getSeries').rejects(failure);
      const list = sinon.stub(SeriesRepository.prototype, 'getSeriesList');
      const count = sinon.stub(SeriesRepository.prototype, 'getSeriesCount');

      const error = await captureRejection(service.getSubseriesList(10, {}, pagination));

      expect(error).to.equal(failure);
      expect(list).to.have.callCount(0);
      expect(count).to.have.callCount(0);
    });
  });

  describe('getSeriesSubmissionList', () => {
    const pagination: ApiPaginationOptions = { page: 2, limit: 10, sort: 'upload_count', order: 'desc' };

    it('returns the page of submissions and its totals', async () => {
      const list = sinon.stub(SeriesRepository.prototype, 'getSeriesSubmissionList').resolves([mockSubmission]);
      const count = sinon.stub(SeriesRepository.prototype, 'getSeriesSubmissionCount').resolves(11);

      const result = await service.getSeriesSubmissionList(10, pagination);

      expect(findSeriesWithPathStub).to.have.been.calledOnceWithExactly(10);
      expect(list).to.have.been.calledOnceWithExactly(10, pagination);
      expect(count).to.have.been.calledOnceWithExactly(10);
      expect(result).to.eql({
        submissions: [mockSubmission],
        pagination: { total: 11, per_page: 10, current_page: 2, last_page: 2, sort: 'upload_count', order: 'desc' }
      });
    });

    it('answers not found for a missing or ended series before listing', async () => {
      const failure = new ApiNotFoundError('Series not found');
      sinon.stub(service, 'getSeries').rejects(failure);
      const list = sinon.stub(SeriesRepository.prototype, 'getSeriesSubmissionList');
      const count = sinon.stub(SeriesRepository.prototype, 'getSeriesSubmissionCount');

      const error = await captureRejection(service.getSeriesSubmissionList(10, pagination));

      expect(error).to.equal(failure);
      expect(list).to.have.callCount(0);
      expect(count).to.have.callCount(0);
    });
  });

  describe('getAssignableSubmissions', () => {
    it('searches with the keyword trimmed', async () => {
      const rows: SubmissionWithSeriesPath[] = [
        { submission_id: 12, name: 'Moose survey', series_id: null, series_path: null }
      ];
      const search = sinon.stub(SeriesRepository.prototype, 'getAssignableSubmissions').resolves(rows);

      const result = await service.getAssignableSubmissions(10, '  moose ');

      expect(result).to.equal(rows);
      expect(findSeriesWithPathStub).to.have.been.calledOnceWithExactly(10);
      expect(search).to.have.been.calledOnceWithExactly(10, 'moose');
    });

    it('answers not found for a missing or ended series before searching', async () => {
      const failure = new ApiNotFoundError('Series not found');
      sinon.stub(service, 'getSeries').rejects(failure);
      const search = sinon.stub(SeriesRepository.prototype, 'getAssignableSubmissions');

      const error = await captureRejection(service.getAssignableSubmissions(10, 'moose'));

      expect(error).to.equal(failure);
      expect(search).to.have.callCount(0);
    });
  });

  describe('getSeriesOwnedByContributor', () => {
    it('returns a series of the contributor', async () => {
      const result = await service.getSeriesOwnedByContributor(10, 1);

      expect(result).to.equal(mockParent);
      expect(findSeriesWithPathStub).to.have.been.calledOnceWithExactly(10);
    });

    it('rejects a series of another contributor with a conflict', async () => {
      const error = await captureRejection(service.getSeriesOwnedByContributor(10, 2));

      expect(error).to.be.instanceOf(ApiConflictError);
      expect((error as ApiConflictError).message).to.equal('Series belongs to another contributor');
    });

    it('answers not found for a missing or ended series', async () => {
      const failure = new ApiNotFoundError('Series not found');
      sinon.stub(service, 'getSeries').rejects(failure);

      const error = await captureRejection(service.getSeriesOwnedByContributor(10, 1));

      expect(error).to.equal(failure);
    });
  });

  describe('getMatchedSeries', () => {
    it('searches the contributor with the keyword trimmed', async () => {
      const rows: MatchedSeries[] = [{ series_id: 12, name: 'Moose', path: [{ series_id: 12, name: 'Moose' }] }];
      const search = sinon.stub(SeriesRepository.prototype, 'getMatchedSeries').resolves(rows);

      const result = await service.getMatchedSeries(7, '  moose alpha  ');

      expect(result).to.equal(rows);
      expect(search).to.have.been.calledOnceWithExactly(7, 'moose alpha');
    });

    it('lists the contributor by path when the keyword is blank', async () => {
      const search = sinon.stub(SeriesRepository.prototype, 'getMatchedSeries').resolves([]);

      await service.getMatchedSeries(7, '   ');

      expect(search).to.have.been.calledOnceWithExactly(7, '');
    });
  });

  describe('getSubmissionWithSeriesPath', () => {
    it('returns the submission with its series id and path', async () => {
      const submission: SubmissionWithSeriesPath = {
        submission_id: 7,
        name: 'Moose 2025',
        series_id: 11,
        series_path: [
          { series_id: 10, name: 'Moose Monitoring' },
          { series_id: 11, name: '2025' }
        ]
      };
      const find = sinon.stub(SeriesRepository.prototype, 'findSubmissionWithSeriesPath').resolves(submission);

      const result = await service.getSubmissionWithSeriesPath(7);

      expect(result).to.equal(submission);
      expect(find).to.have.been.calledOnceWithExactly(7);
    });

    it('returns a submission filed in no series with a null series id and path', async () => {
      const submission: SubmissionWithSeriesPath = {
        submission_id: 7,
        name: 'Moose 2025',
        series_id: null,
        series_path: null
      };
      sinon.stub(SeriesRepository.prototype, 'findSubmissionWithSeriesPath').resolves(submission);

      const result = await service.getSubmissionWithSeriesPath(7);

      expect(result).to.equal(submission);
    });

    it('answers not found when no active submission has the id', async () => {
      sinon.stub(SeriesRepository.prototype, 'findSubmissionWithSeriesPath').resolves(undefined);

      const error = await captureRejection(service.getSubmissionWithSeriesPath(7));

      expect(error).to.be.instanceOf(ApiNotFoundError);
      expect((error as ApiNotFoundError).message).to.equal('Submission not found');
    });
  });

  describe('getAccessibleSeriesList', () => {
    const row: AccessibleSeries = {
      series_id: 7,
      name: 'Moose',
      create_date: '2026-12-24T00:00:00.000Z',
      contributor_name: 'SIMS',
      path: [{ series_id: 7, name: 'Moose' }]
    };

    it('returns the page and its pagination', async () => {
      const list = sinon.stub(SeriesRepository.prototype, 'getAccessibleSeriesList').resolves([row]);
      const count = sinon.stub(SeriesRepository.prototype, 'getAccessibleSeriesCount').resolves(4);
      const pagination: ApiPaginationOptions = { page: 2, limit: 2, sort: 'path', order: 'asc' };

      const result = await service.getAccessibleSeriesList(5, { keyword: 'moose' }, pagination);

      expect(result).to.deep.equal({
        series: [row],
        pagination: { total: 4, per_page: 2, current_page: 2, last_page: 2, sort: 'path', order: 'asc' }
      });
      expect(list).to.have.been.calledOnceWithExactly(5, { keyword: 'moose' }, pagination);
      expect(count).to.have.been.calledOnceWithExactly(5, { keyword: 'moose' });
    });

    for (const { label, keyword, expected } of [
      { label: 'trims the keyword', keyword: '  moose ', expected: 'moose' },
      { label: 'lists every series for a blank keyword', keyword: '   ', expected: undefined }
    ]) {
      it(label, async () => {
        const list = sinon.stub(SeriesRepository.prototype, 'getAccessibleSeriesList').resolves([row]);
        const count = sinon.stub(SeriesRepository.prototype, 'getAccessibleSeriesCount').resolves(1);
        const pagination: ApiPaginationOptions = { page: 1, limit: 25 };

        await service.getAccessibleSeriesList(5, { keyword }, pagination);

        expect(list).to.have.been.calledOnceWithExactly(5, { keyword: expected }, pagination);
        expect(count).to.have.been.calledOnceWithExactly(5, { keyword: expected });
      });
    }
  });

  describe('getAccessibleSeries', () => {
    it('returns the series with the subseries and submissions the user can open', async () => {
      const series: SeriesWithAccessiblePath = {
        series_id: 7,
        contributor_id: 1,
        contributor_name: 'SIMS',
        name: '2025',
        description: null,
        depth: 1,
        can_have_subseries: true,
        path: [{ series_id: 7, name: '2025', is_accessible: true }]
      };
      const subseries: Subseries[] = [{ series_id: 9, name: 'Spring', description: null }];
      const find = sinon.stub(SeriesRepository.prototype, 'findSeriesWithAccessiblePath').resolves(series);
      const readSubseries = sinon.stub(SeriesRepository.prototype, 'getAccessibleSubseries').resolves(subseries);
      const readSubmissions = sinon
        .stub(SeriesRepository.prototype, 'getAccessibleSeriesSubmissions')
        .resolves([mockSubmission]);

      const result = await service.getAccessibleSeries(7, 5);

      expect(result).to.deep.equal({ series, subseries, submissions: [mockSubmission] });
      expect(find).to.have.been.calledOnceWithExactly(7, 5);
      expect(readSubseries).to.have.been.calledOnceWithExactly(7, 5);
      expect(readSubmissions).to.have.been.calledOnceWithExactly(7, 5);
    });

    it('answers not found when no active series has the id, before reading its contents', async () => {
      sinon.stub(SeriesRepository.prototype, 'findSeriesWithAccessiblePath').resolves(undefined);
      const readSubseries = sinon.stub(SeriesRepository.prototype, 'getAccessibleSubseries');
      const readSubmissions = sinon.stub(SeriesRepository.prototype, 'getAccessibleSeriesSubmissions');

      const error = await captureRejection(service.getAccessibleSeries(7, 5));

      expect(error).to.be.instanceOf(ApiNotFoundError);
      expect((error as ApiNotFoundError).message).to.equal('Series not found');
      expect(readSubseries).to.have.callCount(0);
      expect(readSubmissions).to.have.callCount(0);
    });
  });

  describe('getPublicSeries', () => {
    it('returns the public series with its public subseries', async () => {
      const series: PublicSeries = {
        series_id: 11,
        name: '2025',
        description: null,
        path: [
          { series_id: 4, name: 'Moose Monitoring' },
          { series_id: 11, name: '2025' }
        ]
      };
      const subseries: Subseries[] = [
        { series_id: 12, name: 'Autumn', description: null },
        { series_id: 13, name: 'Spring', description: 'Spring flights' }
      ];
      const find = sinon.stub(SeriesRepository.prototype, 'findPublicSeries').resolves(series);
      const readSubseries = sinon.stub(SeriesRepository.prototype, 'getPublicSubseries').resolves(subseries);

      const result = await service.getPublicSeries(11);

      expect(result).to.deep.equal({ series, subseries });
      expect(find).to.have.been.calledOnceWithExactly(11);
      expect(readSubseries).to.have.been.calledOnceWithExactly(11);
    });

    it('answers not found when no active public series has the id, before reading its subseries', async () => {
      sinon.stub(SeriesRepository.prototype, 'findPublicSeries').resolves(undefined);
      const readSubseries = sinon.stub(SeriesRepository.prototype, 'getPublicSubseries');

      const error = await captureRejection(service.getPublicSeries(11));

      expect(error).to.be.instanceOf(ApiNotFoundError);
      expect((error as ApiNotFoundError).message).to.equal('Series not found');
      expect(readSubseries).to.have.callCount(0);
    });
  });

  describe('findPublicSeriesPathBySubmissionFeatureId', () => {
    it("returns the series path of the feature's submission", async () => {
      const path: SeriesPathItem[] = [
        { series_id: 4, name: 'Moose Monitoring' },
        { series_id: 11, name: '2025' },
        { series_id: 12, name: 'Spring' }
      ];
      const find = sinon
        .stub(SeriesRepository.prototype, 'findPublicSeriesPathBySubmissionFeatureId')
        .resolves({ series_path: path });

      const result = await service.findPublicSeriesPathBySubmissionFeatureId(42);

      expect(result).to.deep.equal(path);
      expect(find).to.have.been.calledOnceWithExactly(42);
    });

    it('returns null when the submission has no public series path', async () => {
      sinon
        .stub(SeriesRepository.prototype, 'findPublicSeriesPathBySubmissionFeatureId')
        .resolves({ series_path: null });

      const result = await service.findPublicSeriesPathBySubmissionFeatureId(42);

      expect(result).to.be.null;
    });

    it('returns null when no feature has the id', async () => {
      sinon.stub(SeriesRepository.prototype, 'findPublicSeriesPathBySubmissionFeatureId').resolves(undefined);

      const result = await service.findPublicSeriesPathBySubmissionFeatureId(42);

      expect(result).to.be.null;
    });
  });
});
