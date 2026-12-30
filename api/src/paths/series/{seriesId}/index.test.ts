import Ajv from 'ajv';
import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { GET, getAccessibleSeries } from '.';
import { getMockDBConnection, getRequestHandlerMocks, registerTransactionStubs } from '../../../__mocks__/db';
import { getOperationHandler, getParameterSchema, getResponseBodySchema } from '../../../__mocks__/operation';
import { MAX_INTEGER_ID } from '../../../constants/database';
import { SYSTEM_ROLE } from '../../../constants/roles';
import { ApiNotFoundError } from '../../../errors/api-error';
import { HTTP403 } from '../../../errors/http-error';
import { AccessibleSeriesWithContents } from '../../../models/series';
import { SystemUserExtended } from '../../../models/system-user';
import { SeriesTeamRecord } from '../../../models/team-authorization';
import { TeamAuthorizationRepository } from '../../../repositories/authorization/team-authorization-repository';
import { authorizationDependencies } from '../../../request-handlers/security/authorization';
import { SeriesService } from '../../../services/series-service';

chai.use(sinonChai);

const seriesWithContents: AccessibleSeriesWithContents = {
  series: {
    series_id: 7,
    contributor_id: 4,
    contributor_name: 'SIMS',
    name: 'Spring',
    description: null,
    depth: 3,
    can_have_subseries: false,
    path: [
      { series_id: 1, name: 'Moose', is_accessible: false },
      { series_id: 3, name: '2025', is_accessible: true },
      { series_id: 7, name: 'Spring', is_accessible: true }
    ]
  },
  subseries: [{ series_id: 9, name: 'North', description: null }],
  submissions: [
    { submission_id: 41, name: 'Flight 1', submitted_timestamp: '2026-10-01T00:00:00.000Z', upload_count: 2 }
  ]
};

/**
 * Prepare a request for series 7 from system user 12, to run through the Team rule.
 *
 * @param {SYSTEM_ROLE} role - The caller's system role.
 * @param {(SeriesTeamRecord | null)} membership - The caller's membership of the series' team, if any.
 * @return The request handler mocks and the stub of the membership lookup.
 */
function prepareTeamAuthorization(role: SYSTEM_ROLE, membership: SeriesTeamRecord | null) {
  const mocks = getRequestHandlerMocks();
  mocks.mockReq.params = { seriesId: '7' };
  mocks.mockReq.system_user = { system_user_id: 12, role_names: [role] } as unknown as SystemUserExtended;

  sinon.stub(authorizationDependencies, 'getAPIUserDBConnection').returns(getMockDBConnection());
  const findMembership = sinon
    .stub(TeamAuthorizationRepository.prototype, 'findTeamMembershipBySeriesId')
    .resolves(membership);

  return { ...mocks, findMembership };
}

describe('paths/series/{seriesId}', () => {
  afterEach(() => sinon.restore());

  it('authorizes by membership of the series team alone', async () => {
    const authorize = sinon.stub(authorizationDependencies, 'authorizeRequest').resolves(true);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };

    await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);

    expect(authorize.firstCall.args[0].authorization_scheme).to.deep.equal({
      and: [{ discriminator: 'Team', entity: 'series', seriesId: 7 }]
    });
  });

  for (const role of [SYSTEM_ROLE.MEMBER, SYSTEM_ROLE.DATA_ADMINISTRATOR]) {
    it(`answers 403 to a ${role} who is not on the series team`, async () => {
      const { mockReq, mockRes, mockNext, findMembership } = prepareTeamAuthorization(role, null);

      try {
        await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);
        expect.fail('Expected forbidden');
      } catch (error) {
        expect(error).to.be.instanceOf(HTTP403);
        expect((error as HTTP403).message).to.equal('Access Denied');
      }

      expect(findMembership).to.have.been.calledOnceWithExactly(12, 7);
      expect(mockNext).to.have.callCount(0);
    });
  }

  it('lets a member of the series team through', async () => {
    const { mockReq, mockRes, mockNext, findMembership } = prepareTeamAuthorization(SYSTEM_ROLE.MEMBER, {
      series_id: 7,
      record_end_date: null
    });

    await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);

    expect(findMembership).to.have.been.calledOnceWithExactly(12, 7);
    expect(mockNext).to.have.been.calledOnce;
  });

  it('lets a System Administrator who is not on the series team through', async () => {
    const { mockReq, mockRes, mockNext } = prepareTeamAuthorization(SYSTEM_ROLE.SYSTEM_ADMIN, null);

    await getOperationHandler(GET, 0)(mockReq, mockRes, mockNext);

    expect(mockNext).to.have.been.calledOnce;
  });

  it('answers with the series, its subseries and its submissions as the caller sees them', async () => {
    const { commit, rollback, release } = registerTransactionStubs({ systemUserId: () => 42 });
    const read = sinon.stub(SeriesService.prototype, 'getAccessibleSeries').resolves(seriesWithContents);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };

    await getAccessibleSeries()(mockReq, mockRes, mockNext);

    expect(read).to.have.been.calledOnceWithExactly(7, 42);
    expect(mockRes.statusValue).to.equal(200);
    expect(mockRes.jsonValue).to.deep.equal(seriesWithContents);
    const validate = new Ajv({ strict: false }).compile(getResponseBodySchema(GET, 200));
    expect(validate(mockRes.jsonValue), JSON.stringify(validate.errors)).to.be.true;
    expect(commit).to.have.been.calledOnce;
    expect(rollback).to.have.callCount(0);
    expect(release).to.have.been.calledOnce;
    expect(commit).to.have.been.calledBefore(release);
  });

  it('rolls back and rethrows when the series is not found', async () => {
    const { commit, rollback, release } = registerTransactionStubs();
    const failure = new ApiNotFoundError('Series not found');
    sinon.stub(SeriesService.prototype, 'getAccessibleSeries').rejects(failure);
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { seriesId: '7' };

    try {
      await getAccessibleSeries()(mockReq, mockRes, mockNext);
      expect.fail('Expected the service error');
    } catch (error) {
      expect(error).to.equal(failure);
    }

    expect(commit).to.have.callCount(0);
    expect(rollback).to.have.been.calledOnce;
    expect(release).to.have.been.calledOnce;
  });

  it('takes the series id as a positive integer an id column can hold', () => {
    const validate = new Ajv({ strict: false }).compile(getParameterSchema(GET, 'seriesId'));

    expect([1, MAX_INTEGER_ID, 0, MAX_INTEGER_ID + 1, 'abc'].map((value) => validate(value))).to.deep.equal([
      true,
      true,
      false,
      false,
      false
    ]);
  });
});
