// Integration tests for the series a contributor's members create, search and file new submissions in, and for the
// Contributor rule that guards the series endpoints.

import { expect } from 'chai';
import { Operation } from 'express-openapi';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { getRequestHandlerMocks } from '../../__mocks__/db';
import { getOperationHandler } from '../../__mocks__/operation';
import { MAX_INTEGER_ID, SYSTEM_IDENTITY_SOURCE } from '../../constants/database';
import { MAX_SERIES_DEPTH, MAX_SERIES_SEARCH_RESULTS } from '../../constants/series';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError, ApiValidationError } from '../../errors/api-error';
import { HTTP403 } from '../../errors/http-error';
import { MatchedSeries, SeriesRecord } from '../../models/series';
import { CreateSubmissionArchiveUploadInput } from '../../models/submission-upload';
import { POST as createSeriesOperation } from '../../paths/series';
import { POST as searchSeriesOperation } from '../../paths/series/search';
import { authorizationDependencies } from '../../request-handlers/security/authorization';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { ContributorService } from '../../services/contributor-service';
import { ContributorSystemUserService } from '../../services/contributor-system-user-service';
import { SeriesService } from '../../services/series-service';
import { UploadIngestionService } from '../../services/upload/upload-ingestion-service';
import { UserService } from '../../services/user-service';
import {
  createTestContributor,
  createTestSeries,
  endTestSeries,
  getOtherSystemUserId,
  getTestSeriesTeamMemberIds
} from '../helpers/test-series-helpers';

/** A series id that no fixture reaches. */
const MISSING_SERIES_ID = MAX_INTEGER_ID;

/** The series endpoints, each with a valid body that names no contributor. */
const SERIES_ENDPOINTS: { label: string; operation: Operation; body: object }[] = [
  { label: 'POST /api/series', operation: createSeriesOperation, body: { name: 'Moose', parentSeriesId: null } },
  { label: 'POST /api/series/search', operation: searchSeriesOperation, body: { keyword: '' } }
];

/**
 * Count the rows that creating a series writes.
 *
 * @param {IDBConnection} connection - The open connection to read on.
 * @return {Promise<object>} The number of series, teams and team members.
 */
async function getSeriesRecordCounts(connection: IDBConnection): Promise<object> {
  const response = await connection.sql(SQL`
    SELECT
      (SELECT COUNT(*)::integer FROM series) AS series,
      (SELECT COUNT(*)::integer FROM team) AS teams,
      (SELECT COUNT(*)::integer FROM team_member) AS team_members;
  `);

  return response.rows[0];
}

/**
 * Count the rows that creating a submission with its first upload writes.
 *
 * @param {IDBConnection} connection - The open connection to read on.
 * @return {Promise<object>} The number of submissions, teams, team members, uploads and system users.
 */
async function getSubmissionRecordCounts(connection: IDBConnection): Promise<object> {
  const response = await connection.sql(SQL`
    SELECT
      (SELECT COUNT(*)::integer FROM submission) AS submissions,
      (SELECT COUNT(*)::integer FROM team) AS teams,
      (SELECT COUNT(*)::integer FROM team_member) AS team_members,
      (SELECT COUNT(*)::integer FROM upload) AS uploads,
      (SELECT COUNT(*)::integer FROM submission_upload) AS submission_uploads,
      (SELECT COUNT(*)::integer FROM "system_user") AS system_users;
  `);

  return response.rows[0];
}

/**
 * Read the series and the contributor of a submission.
 *
 * @param {IDBConnection} connection - The open connection to read on.
 * @param {string} submissionUuid - The submission to read.
 * @return {Promise<{ series_id: number | null; contributor_id: number }>} The columns read.
 */
async function getSubmissionFiling(
  connection: IDBConnection,
  submissionUuid: string
): Promise<{ series_id: number | null; contributor_id: number }> {
  const response = await connection.sql<{ series_id: number | null; contributor_id: number }>(SQL`
    SELECT series_id, contributor_id FROM submission WHERE uuid = ${submissionUuid};
  `);

  return response.rows[0];
}

/**
 * Build a request for a new submission and its first upload.
 *
 * @param {number} contributorId - The contributor the submission is created for.
 * @param {(number | null)} [seriesId] - The series to file it in. The request carries no `seriesId` when omitted.
 * @return {CreateSubmissionArchiveUploadInput} The request.
 */
function buildArchiveUpload(contributorId: number, seriesId?: number | null): CreateSubmissionArchiveUploadInput {
  return {
    contributorId,
    bytes: 100,
    name: 'Series integration test',
    description: 'A submission that may name a series.',
    comment: 'Integration test',
    ...(seriesId === undefined ? {} : { seriesId })
  };
}

/**
 * Assert that an operation rejects with an error of a class and an exact message.
 *
 * @param {Promise<unknown>} operation - The operation expected to reject.
 * @param {Function} errorClass - The class of the error.
 * @param {string} message - The error's exact message.
 * @return {Promise<void>}
 */
async function expectRejection(
  operation: Promise<unknown>,
  errorClass: new (...args: any[]) => Error,
  message: string
): Promise<void> {
  let failure: unknown;

  try {
    await operation;
  } catch (error) {
    failure = error;
  }

  expect(failure).to.be.instanceOf(errorClass);
  expect((failure as Error).message).to.equal(message);
}

/**
 * Prepare the authorization step of an endpoint for the connection's user. It runs on the test's connection, so it sees
 * the uncommitted fixtures.
 *
 * @param {IDBConnection} connection - The open connection the fixtures were written on.
 * @param {Operation} operation - The endpoint's operation.
 * @param {object} body - The request body.
 * @param {object} token - The caller's token.
 * @return The request, the `next` callback, and a function that runs the step.
 */
async function prepareAuthorization(connection: IDBConnection, operation: Operation, body: object, token: object) {
  sinon.stub(authorizationDependencies, 'getAPIUserDBConnection').returns({
    ...connection,
    open: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {}
  });

  const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
  mockReq.body = body;
  mockReq.keycloak_token = token;
  mockReq.system_user = await new UserService(connection).getUserById(connection.systemUserId());

  return {
    mockReq,
    mockNext,
    authorize: async () => getOperationHandler(operation, 0)(mockReq, mockRes, mockNext)
  };
}

/**
 * Build the search result expected for a series.
 *
 * @param {SeriesRecord} series - The series found.
 * @param {SeriesRecord[]} ancestors - The series above it, the root first.
 * @return {MatchedSeries} The search result.
 */
function toMatchedSeries(series: SeriesRecord, ...ancestors: SeriesRecord[]): MatchedSeries {
  return {
    series_id: series.series_id,
    name: series.name,
    path: [...ancestors, series].map(({ series_id, name }) => ({ series_id, name }))
  };
}

describe('Series for contributors (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let seriesService: SeriesService;
  let clientId: string;
  let contributorId: number;
  let otherClientId: string;
  let otherContributorId: number;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    // Creating a submission grants its team an access policy, which queues a scope bitmap build; the queue is not
    // running here, and these tests do not depend on the bitmap.
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeFeatureBitmapJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });
    sinon.stub(UploadIngestionService.dependencies, 'generateMultipartUploadPresignedUrls').resolves({
      uploadId: 's3-upload-id',
      presignedUrls: [{ partNumber: 1, url: 'https://example.com/part1', partSizeBytes: 100 }],
      partCount: 1
    });

    connection = getAPIUserDBConnection();
    await connection.open();

    seriesService = new SeriesService(connection);

    const contributorService = new ContributorService(connection);
    clientId = randomUUID();
    otherClientId = randomUUID();
    contributorId = await contributorService.ensureContributor(clientId);
    otherContributorId = await contributorService.ensureContributor(otherClientId);
    await new ContributorSystemUserService(connection).ensureContributorSystemUser(
      contributorId,
      connection.systemUserId()
    );
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    await connection.release();
  });

  describe('creating a series', () => {
    it('creates a root series for the contributor with the caller and the submitters on its team', async () => {
      const newPersonGuid = randomUUID();
      const otherUser = await new UserService(connection).getUserById(await getOtherSystemUserId(connection));

      const created = await seriesService.createSeries(
        {
          contributor_id: contributorId,
          parent_series_id: null,
          name: 'Moose Monitoring',
          description: 'Annual counts'
        },
        [
          { guid: newPersonGuid, identifier: 'series-submitter', identitySource: SYSTEM_IDENTITY_SOURCE.IDIR },
          {
            guid: otherUser.user_guid as string,
            identifier: otherUser.user_identifier,
            identitySource: otherUser.identity_source as SYSTEM_IDENTITY_SOURCE
          }
        ]
      );

      expect(created).to.deep.equal({
        series_id: created.series_id,
        parent_series_id: null,
        contributor_id: contributorId,
        contributor_name: clientId,
        name: 'Moose Monitoring',
        description: 'Annual counts',
        depth: 1,
        can_have_subseries: true,
        path: [{ series_id: created.series_id, name: 'Moose Monitoring' }]
      });

      const newPerson = await connection.sql<{ system_user_id: number }>(SQL`
        SELECT system_user_id FROM "system_user" WHERE user_guid = ${newPersonGuid};
      `);
      expect(await getTestSeriesTeamMemberIds(connection, created.series_id)).to.deep.equal(
        [connection.systemUserId(), otherUser.system_user_id, newPerson.rows[0].system_user_id].sort((a, b) => a - b)
      );
    });

    it('creates a subseries under a series of the same contributor with a team of its own', async () => {
      const parent = await createTestSeries(connection, { contributorId, name: 'Moose Monitoring' });

      const created = await seriesService.createSeries(
        { contributor_id: contributorId, parent_series_id: parent.series_id, name: '2025', description: null },
        []
      );

      expect(created).to.deep.equal({
        series_id: created.series_id,
        parent_series_id: parent.series_id,
        contributor_id: contributorId,
        contributor_name: clientId,
        name: '2025',
        description: null,
        depth: 2,
        can_have_subseries: true,
        path: [
          { series_id: parent.series_id, name: 'Moose Monitoring' },
          { series_id: created.series_id, name: '2025' }
        ]
      });
      expect(await getTestSeriesTeamMemberIds(connection, created.series_id)).to.deep.equal([
        connection.systemUserId()
      ]);

      const teams = await connection.sql<{ count: number }>(SQL`
        SELECT COUNT(DISTINCT team_id)::integer AS count
        FROM series
        WHERE series_id IN (${parent.series_id}, ${created.series_id});
      `);
      expect(teams.rows[0].count).to.equal(2);
    });

    it('answers 409 for a parent that belongs to another contributor and creates nothing', async () => {
      const parent = await createTestSeries(connection, { contributorId: otherContributorId });
      const countsBefore = await getSeriesRecordCounts(connection);

      await expectRejection(
        seriesService.createSeries(
          { contributor_id: contributorId, parent_series_id: parent.series_id, name: '2025', description: null },
          []
        ),
        ApiConflictError,
        'Parent series belongs to another contributor'
      );

      expect(await getSeriesRecordCounts(connection)).to.deep.equal(countsBefore);
    });

    it('answers 409 for a root name already taken, ignoring case, and creates nothing', async () => {
      await createTestSeries(connection, { contributorId, name: 'Moose' });
      const countsBefore = await getSeriesRecordCounts(connection);

      await expectRejection(
        seriesService.createSeries(
          { contributor_id: contributorId, parent_series_id: null, name: 'moose', description: null },
          []
        ),
        ApiConflictError,
        'A series with this name already exists'
      );

      expect(await getSeriesRecordCounts(connection)).to.deep.equal(countsBefore);
    });

    it('answers 409 for a name already taken under the same parent and creates nothing', async () => {
      const parent = await createTestSeries(connection, { contributorId });
      await createTestSeries(connection, { contributorId, parentSeriesId: parent.series_id, name: '2025' });
      const countsBefore = await getSeriesRecordCounts(connection);

      await expectRejection(
        seriesService.createSeries(
          { contributor_id: contributorId, parent_series_id: parent.series_id, name: '2025', description: null },
          []
        ),
        ApiConflictError,
        'A series with this name already exists'
      );

      expect(await getSeriesRecordCounts(connection)).to.deep.equal(countsBefore);
    });

    it('answers 400 for a parent that does not exist and creates nothing', async () => {
      const countsBefore = await getSeriesRecordCounts(connection);

      await expectRejection(
        seriesService.createSeries(
          { contributor_id: contributorId, parent_series_id: MISSING_SERIES_ID, name: '2025', description: null },
          []
        ),
        ApiValidationError,
        'Parent series not found'
      );

      expect(await getSeriesRecordCounts(connection)).to.deep.equal(countsBefore);
    });

    it('answers 400 for a parent that has ended and creates nothing', async () => {
      const parent = await createTestSeries(connection, { contributorId });
      await endTestSeries(connection, parent.series_id);
      const countsBefore = await getSeriesRecordCounts(connection);

      await expectRejection(
        seriesService.createSeries(
          { contributor_id: contributorId, parent_series_id: parent.series_id, name: '2025', description: null },
          []
        ),
        ApiValidationError,
        'Parent series not found'
      );

      expect(await getSeriesRecordCounts(connection)).to.deep.equal(countsBefore);
    });

    it('answers 400 for a fourth level and creates nothing', async () => {
      const root = await createTestSeries(connection, { contributorId });
      const child = await createTestSeries(connection, { contributorId, parentSeriesId: root.series_id });
      const grandchild = await createTestSeries(connection, { contributorId, parentSeriesId: child.series_id });
      const countsBefore = await getSeriesRecordCounts(connection);

      await expectRejection(
        seriesService.createSeries(
          { contributor_id: contributorId, parent_series_id: grandchild.series_id, name: 'Week 1', description: null },
          []
        ),
        ApiValidationError,
        `A series can be nested at most ${MAX_SERIES_DEPTH} levels deep`
      );

      expect(await getSeriesRecordCounts(connection)).to.deep.equal(countsBefore);
    });
  });

  describe('searching series', () => {
    let moose: SeriesRecord;
    let zebra: SeriesRecord;
    let mooseAlpha: SeriesRecord;
    let year2025: SeriesRecord;
    let mooseElsewhere: SeriesRecord;

    beforeEach(async () => {
      mooseAlpha = await createTestSeries(connection, { contributorId, name: 'Moose Alpha' });
      year2025 = await createTestSeries(connection, {
        contributorId,
        parentSeriesId: mooseAlpha.series_id,
        name: '2025'
      });
      moose = await createTestSeries(connection, { contributorId, name: 'Moose' });
      zebra = await createTestSeries(connection, { contributorId, parentSeriesId: moose.series_id, name: 'Zebra' });
      const retired = await createTestSeries(connection, {
        contributorId,
        parentSeriesId: moose.series_id,
        name: 'Retired'
      });
      await endTestSeries(connection, retired.series_id);
      mooseElsewhere = await createTestSeries(connection, {
        contributorId: otherContributorId,
        name: 'Moose Elsewhere'
      });
    });

    it("lists the contributor's active series by path, each directly before its subseries", async () => {
      expect(await seriesService.getMatchedSeries(contributorId, '')).to.deep.equal([
        toMatchedSeries(moose),
        toMatchedSeries(zebra, moose),
        toMatchedSeries(mooseAlpha),
        toMatchedSeries(year2025, mooseAlpha)
      ]);
    });

    it("finds a series by an ancestor's name, ignoring case", async () => {
      expect(await seriesService.getMatchedSeries(contributorId, 'MOOSE ALPHA')).to.deep.equal([
        toMatchedSeries(mooseAlpha),
        toMatchedSeries(year2025, mooseAlpha)
      ]);
    });

    it('finds a series by text that spans two names of its path', async () => {
      expect(await seriesService.getMatchedSeries(contributorId, 'alpha / 20')).to.deep.equal([
        toMatchedSeries(year2025, mooseAlpha)
      ]);
    });

    it('searches with the keyword trimmed', async () => {
      expect(await seriesService.getMatchedSeries(contributorId, '  zebra  ')).to.deep.equal([
        toMatchedSeries(zebra, moose)
      ]);
    });

    it('returns only the series of the contributor searched', async () => {
      expect(await seriesService.getMatchedSeries(otherContributorId, 'moose')).to.deep.equal([
        toMatchedSeries(mooseElsewhere)
      ]);
    });

    it(`returns the first ${MAX_SERIES_SEARCH_RESULTS} series by path`, async () => {
      const names = Array.from(
        { length: MAX_SERIES_SEARCH_RESULTS + 1 },
        (_, index) => `Limit ${String(index + 1).padStart(2, '0')}`
      );
      const limitContributorId = await createTestContributor(connection);
      // The last name is created first, so neither insertion order nor id order gives the expected list.
      for (const name of [...names].reverse()) {
        await createTestSeries(connection, { contributorId: limitContributorId, name });
      }

      const found = await seriesService.getMatchedSeries(limitContributorId, 'limit');

      expect(found.map(({ name }) => name)).to.deep.equal(names.slice(0, MAX_SERIES_SEARCH_RESULTS));
    });
  });

  describe('creating a submission in a series', () => {
    let ingestionService: UploadIngestionService;

    beforeEach(() => {
      ingestionService = new UploadIngestionService(connection);
    });

    it('files the new submission in the series and leaves both with the contributor it was created for', async () => {
      const series = await createTestSeries(connection, { contributorId });

      const { submissionUuid } = await ingestionService.createSubmissionArchiveUpload(
        buildArchiveUpload(contributorId, series.series_id)
      );

      expect(await getSubmissionFiling(connection, submissionUuid)).to.deep.equal({
        series_id: series.series_id,
        contributor_id: contributorId
      });
      const owner = await connection.sql<{ contributor_id: number }>(SQL`
        SELECT contributor_id FROM series WHERE series_id = ${series.series_id};
      `);
      expect(owner.rows[0].contributor_id).to.equal(contributorId);
    });

    for (const seriesId of [undefined, null]) {
      it(`files the new submission in no series when seriesId is ${seriesId}`, async () => {
        const { submissionUuid } = await ingestionService.createSubmissionArchiveUpload(
          buildArchiveUpload(contributorId, seriesId)
        );

        expect(await getSubmissionFiling(connection, submissionUuid)).to.deep.equal({
          series_id: null,
          contributor_id: contributorId
        });
      });
    }

    it('answers 409 for a series of another contributor and creates nothing', async () => {
      const series = await createTestSeries(connection, { contributorId: otherContributorId });
      const countsBefore = await getSubmissionRecordCounts(connection);

      await expectRejection(
        ingestionService.createSubmissionArchiveUpload(buildArchiveUpload(contributorId, series.series_id)),
        ApiConflictError,
        'Series belongs to another contributor'
      );

      expect(await getSubmissionRecordCounts(connection)).to.deep.equal(countsBefore);
    });

    it('answers 400 for a series that does not exist and creates nothing', async () => {
      const countsBefore = await getSubmissionRecordCounts(connection);

      await expectRejection(
        ingestionService.createSubmissionArchiveUpload(buildArchiveUpload(contributorId, MISSING_SERIES_ID)),
        ApiValidationError,
        'Series not found'
      );

      expect(await getSubmissionRecordCounts(connection)).to.deep.equal(countsBefore);
    });

    it('answers 400 for a series that has ended and creates nothing', async () => {
      const series = await createTestSeries(connection, { contributorId });
      await endTestSeries(connection, series.series_id);
      const countsBefore = await getSubmissionRecordCounts(connection);

      await expectRejection(
        ingestionService.createSubmissionArchiveUpload(buildArchiveUpload(contributorId, series.series_id)),
        ApiValidationError,
        'Series not found'
      );

      expect(await getSubmissionRecordCounts(connection)).to.deep.equal(countsBefore);
    });
  });

  describe('the Contributor rule on the series endpoints', () => {
    for (const { label, operation, body } of SERIES_ENDPOINTS) {
      it(`${label} authorizes a member for the contributor the body names`, async () => {
        const request = await prepareAuthorization(connection, operation, { ...body, clientId }, {});

        await request.authorize();

        expect(request.mockReq.contributor_id).to.equal(contributorId);
        expect(request.mockNext.callCount).to.equal(1);
      });

      it(`${label} authorizes a member for the client of their token when the body names none`, async () => {
        const request = await prepareAuthorization(connection, operation, body, { clientId });

        await request.authorize();

        expect(request.mockReq.contributor_id).to.equal(contributorId);
        expect(request.mockNext.callCount).to.equal(1);
      });

      it(`${label} answers 403 to a member of one contributor who names another`, async () => {
        const request = await prepareAuthorization(
          connection,
          operation,
          { ...body, clientId: otherClientId },
          { clientId }
        );

        await expectRejection(request.authorize(), HTTP403, 'Access Denied');

        expect(request.mockNext.callCount).to.equal(0);
      });

      it(`${label} answers 403 once the caller's membership has ended`, async () => {
        await connection.sql(SQL`
          UPDATE contributor_system_user
          SET record_end_date = now()
          WHERE contributor_id = ${contributorId}
            AND system_user_id = ${connection.systemUserId()};
        `);
        const request = await prepareAuthorization(connection, operation, { ...body, clientId }, {});

        await expectRejection(request.authorize(), HTTP403, 'Access Denied');

        expect(request.mockNext.callCount).to.equal(0);
      });
    }
  });
});
