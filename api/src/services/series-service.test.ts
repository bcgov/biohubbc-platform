import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { MAX_SERIES_DEPTH } from '../constants/series';
import { ApiConflictError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import { SeriesRecord, SeriesWithPath } from '../models/series';
import { Team } from '../models/team';
import { SeriesRepository } from '../repositories/series-repository';
import { TeamService } from './access-policy/team-service';
import { SeriesService } from './series-service';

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

/**
 * Await a promise that must reject, and return what it rejected with.
 *
 * @param {Promise<unknown>} promise - The promise expected to reject.
 * @return {Promise<unknown>} The rejection.
 */
async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  return expect.fail('Expected the promise to reject');
}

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
});
