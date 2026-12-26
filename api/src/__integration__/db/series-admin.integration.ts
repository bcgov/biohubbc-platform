// Integration tests for the administrative series API: the series lists and their counts, one series with its path, the
// submissions of a series, the search for submissions to add, filing a submission, the series of a submission, and
// creating a series.

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import SQL from 'sql-template-strings';
import { MAX_SERIES_DEPTH } from '../../constants/series';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError, ApiNotFoundError, ApiValidationError } from '../../errors/api-error';
import { Contributor } from '../../models/contributor';
import { SeriesRecord } from '../../models/series';
import { SubmissionUploadSubmitter } from '../../models/submission-upload';
import { ContributorService } from '../../services/contributor-service';
import { SeriesService } from '../../services/series-service';
import { SubmissionService } from '../../services/submission-service';
import { UserService } from '../../services/user-service';
import { ApiPaginationOptions } from '../../zod-schema/pagination';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { captureRejection } from '../helpers/test-rejection-helpers';
import { assignTestSubmissionToSeries, createTestSeries, endTestSeries } from '../helpers/test-series-helpers';
import { createIntegrationSubmissionTeam } from '../helpers/test-submission-helpers';

/** The series most tests read: two contributors, one with a three-level tree and one with a single root. */
interface SeriesTree {
  /** The contributor of `alpha`, `year2025`, `year2024` and `spring`. */
  contributorA: Contributor;
  /** The contributor of `beta`. */
  contributorB: Contributor;
  /** A root series with two subseries. */
  alpha: SeriesRecord;
  /** A subseries of `alpha`. */
  year2025: SeriesRecord;
  /** A subseries of `alpha`. */
  year2024: SeriesRecord;
  /** A subseries of `year2025`, at the deepest level. */
  spring: SeriesRecord;
  /** A root series of the other contributor. */
  beta: SeriesRecord;
}

const FIRST_PAGE: ApiPaginationOptions = { page: 1, limit: 25 };

/**
 * Every sortable column puts the three root series of the sort test in an order of its own, so a case passes only when
 * its own column is sorted on.
 */
const ROOT_SORT_CASES: { pagination: ApiPaginationOptions; expected: string[] }[] = [
  { pagination: { ...FIRST_PAGE, sort: 'name', order: 'asc' }, expected: ['Alpha', 'Beta', 'Gamma'] },
  { pagination: { ...FIRST_PAGE, sort: 'name', order: 'desc' }, expected: ['Gamma', 'Beta', 'Alpha'] },
  { pagination: { ...FIRST_PAGE, sort: 'contributor_name', order: 'asc' }, expected: ['Gamma', 'Alpha', 'Beta'] },
  { pagination: { ...FIRST_PAGE, sort: 'contributor_name', order: 'desc' }, expected: ['Beta', 'Alpha', 'Gamma'] },
  { pagination: { ...FIRST_PAGE, sort: 'subseries_count', order: 'asc' }, expected: ['Beta', 'Alpha', 'Gamma'] },
  { pagination: { ...FIRST_PAGE, sort: 'subseries_count', order: 'desc' }, expected: ['Gamma', 'Alpha', 'Beta'] },
  { pagination: { ...FIRST_PAGE, sort: 'submission_count', order: 'asc' }, expected: ['Beta', 'Gamma', 'Alpha'] },
  { pagination: { ...FIRST_PAGE, sort: 'submission_count', order: 'desc' }, expected: ['Alpha', 'Gamma', 'Beta'] }
];

/**
 * Create a contributor with a chosen client id, so a sort by contributor name has a known order.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {string} clientId - The contributor's client id.
 * @return {Promise<Contributor>} The contributor.
 */
async function createNamedContributor(connection: IDBConnection, clientId: string): Promise<Contributor> {
  const contributorId = await new ContributorService(connection).ensureContributor(clientId);

  return { contributor_id: contributorId, client_id: clientId };
}

/**
 * Create the series of a {@link SeriesTree}. The names of the contributors and of the root series end with the token.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {string} token - Text unique to the test.
 * @return {Promise<SeriesTree>} The contributors and the series.
 */
async function createSeriesTree(connection: IDBConnection, token: string): Promise<SeriesTree> {
  const contributorA = await createNamedContributor(connection, `a-${token}`);
  const contributorB = await createNamedContributor(connection, `b-${token}`);
  const contributorId = contributorA.contributor_id;

  const alpha = await new SeriesService(connection).insertSeries(
    {
      contributor_id: contributorId,
      parent_series_id: null,
      name: `Alpha ${token}`,
      description: 'Alpha description'
    },
    [connection.systemUserId()]
  );
  const year2025 = await createTestSeries(connection, { contributorId, parentSeriesId: alpha.series_id, name: '2025' });
  const year2024 = await createTestSeries(connection, { contributorId, parentSeriesId: alpha.series_id, name: '2024' });
  const spring = await createTestSeries(connection, {
    contributorId,
    parentSeriesId: year2025.series_id,
    name: 'Spring'
  });
  const beta = await createTestSeries(connection, {
    contributorId: contributorB.contributor_id,
    name: `Beta ${token}`
  });

  return { contributorA, contributorB, alpha, year2025, year2024, spring, beta };
}

/**
 * Insert one active submission per name for a contributor, all on one access team, and return them in the order given.
 *
 * Each is submitted a day earlier than the one before it, so the default order of a series' submissions (newest first)
 * is the order of `names`.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} contributorId - The contributor that owns the submissions.
 * @param {string[]} names - The names of the submissions.
 * @return {Promise<{ submission_id: number; name: string; submitted_timestamp: string }[]>} The submissions.
 */
async function createTestSubmissions(
  connection: IDBConnection,
  contributorId: number,
  names: string[]
): Promise<{ submission_id: number; name: string; submitted_timestamp: string }[]> {
  const systemUserId = connection.systemUserId();
  const teamId = await createIntegrationSubmissionTeam(connection, systemUserId);

  const response = await connection.sql<{ submission_id: number; name: string; submitted_timestamp: string }>(SQL`
    WITH inserted AS (
      INSERT INTO submission
        (uuid, system_user_id, team_id, contributor_id, name, description, comment, create_user, submitted_timestamp)
      SELECT
        gen_random_uuid(), ${systemUserId}, ${teamId}, ${contributorId}, item.name, 'Test description',
        'Test comment', ${systemUserId}, now() - make_interval(days => item.ordinality::integer)
      FROM unnest(${names}::text[]) WITH ORDINALITY AS item(name, ordinality)
      RETURNING submission_id, name, submitted_timestamp
    )
    SELECT submission_id, name, submitted_timestamp FROM inserted ORDER BY submitted_timestamp DESC;
  `);

  return response.rows;
}

/**
 * End a submission: set its `record_end_date`, so it is no longer active.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} submissionId - The submission to end.
 * @return {Promise<void>}
 */
async function endSubmission(connection: IDBConnection, submissionId: number): Promise<void> {
  await connection.sql(SQL`UPDATE submission SET record_end_date = now() WHERE submission_id = ${submissionId};`);
}

/**
 * Read the series and the contributor of a submission, and the number of times its row was updated.
 *
 * @param {IDBConnection} connection - The open connection to read on.
 * @param {number} submissionId - The submission to read.
 * @return {Promise<{ series_id: number | null; contributor_id: number; revision_count: number }>} The columns read.
 */
async function readSubmissionFiling(
  connection: IDBConnection,
  submissionId: number
): Promise<{ series_id: number | null; contributor_id: number; revision_count: number }> {
  const response = await connection.sql<{
    series_id: number | null;
    contributor_id: number;
    revision_count: number;
  }>(SQL`SELECT series_id, contributor_id, revision_count FROM submission WHERE submission_id = ${submissionId};`);

  return response.rows[0];
}

/**
 * Assert that an action rejects with a not found error.
 *
 * @param {() => Promise<unknown>} action - The action expected to reject.
 * @param {string} message - The error's exact message.
 * @return {Promise<void>}
 */
async function expectNotFound(action: () => Promise<unknown>, message: string): Promise<void> {
  const error = await captureRejection(action());

  expect(error).to.be.instanceOf(ApiNotFoundError);
  expect((error as ApiNotFoundError).message).to.equal(message);
}

describe('admin series (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;
  let seriesService: SeriesService;
  let submissionService: SubmissionService;
  let token: string;
  let tree: SeriesTree;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    seriesService = new SeriesService(connection);
    submissionService = new SubmissionService(connection);
    token = randomUUID();
    tree = await createSeriesTree(connection, token);
  });

  afterEach(async () => {
    await connection.rollback();
    await connection.release();
  });

  /**
   * Add a third root series, with three subseries and two submissions, for a third contributor whose name sorts before
   * those of the tree.
   *
   * @return {Promise<void>}
   */
  async function createGamma(): Promise<void> {
    const { contributor_id: contributorId } = await createNamedContributor(connection, `0-${token}`);
    const gamma = await createTestSeries(connection, { contributorId, name: `Gamma ${token}` });
    for (const name of ['One', 'Two', 'Three']) {
      await createTestSeries(connection, { contributorId, parentSeriesId: gamma.series_id, name });
    }
    for (const submission of await createTestSubmissions(connection, contributorId, ['First', 'Second'])) {
      await assignTestSubmissionToSeries(connection, submission.submission_id, gamma.series_id);
    }
  }

  /**
   * Create four submissions of contributor A, one filed in `2025` and one in `Alpha`, and one of contributor B.
   *
   * @return {Promise<{ one: number; two: number; elk: number }>} The ids of the submissions that can be added to
   * `Alpha`.
   */
  async function createSearchFixture(): Promise<{ one: number; two: number; elk: number }> {
    const [one, two, here, elk] = await createTestSubmissions(connection, tree.contributorA.contributor_id, [
      'Moose survey one',
      'Moose survey two',
      'Moose survey here',
      'Elk survey'
    ]);
    await createTestSubmissions(connection, tree.contributorB.contributor_id, ['Moose survey other']);
    await assignTestSubmissionToSeries(connection, two.submission_id, tree.year2025.series_id);
    await assignTestSubmissionToSeries(connection, here.submission_id, tree.alpha.series_id);

    return { one: one.submission_id, two: two.submission_id, elk: elk.submission_id };
  }

  describe('root series list', () => {
    it('lists the active root series of every contributor by name with their direct counts', async () => {
      const { alpha, beta, year2025, contributorA, contributorB } = tree;
      const [first, second, third] = await createTestSubmissions(connection, contributorA.contributor_id, [
        'First',
        'Second',
        'Third'
      ]);
      await assignTestSubmissionToSeries(connection, first.submission_id, alpha.series_id);
      await assignTestSubmissionToSeries(connection, second.submission_id, year2025.series_id);
      await assignTestSubmissionToSeries(connection, third.submission_id, year2025.series_id);

      const result = await seriesService.getSeriesList({ keyword: token }, FIRST_PAGE);

      expect(result).to.deep.equal({
        series: [
          {
            series_id: alpha.series_id,
            name: `Alpha ${token}`,
            description: 'Alpha description',
            contributor_id: contributorA.contributor_id,
            contributor_name: `a-${token}`,
            subseries_count: 2,
            submission_count: 1
          },
          {
            series_id: beta.series_id,
            name: `Beta ${token}`,
            description: null,
            contributor_id: contributorB.contributor_id,
            contributor_name: `b-${token}`,
            subseries_count: 0,
            submission_count: 0
          }
        ],
        pagination: { total: 2, per_page: 25, current_page: 1, last_page: 1, sort: undefined, order: undefined }
      });
    });

    it('matches the keyword against the series name ignoring case', async () => {
      const result = await seriesService.getSeriesList({ keyword: `ALPHA ${token}`.toUpperCase() }, FIRST_PAGE);

      expect(result.series.map((series) => series.name)).to.deep.equal([`Alpha ${token}`]);
      expect(result.pagination.total).to.equal(1);
    });

    it('ignores whitespace around the keyword', async () => {
      const result = await seriesService.getSeriesList({ keyword: `  Alpha ${token} ` }, FIRST_PAGE);

      expect(result.series.map((series) => series.name)).to.deep.equal([`Alpha ${token}`]);
      expect(result.pagination.total).to.equal(1);
    });

    it('sorts by each sortable column in the requested order', async () => {
      await createGamma();
      const submissions = await createTestSubmissions(connection, tree.contributorA.contributor_id, [
        'First',
        'Second',
        'Third'
      ]);
      for (const submission of submissions) {
        await assignTestSubmissionToSeries(connection, submission.submission_id, tree.alpha.series_id);
      }

      const results = await Promise.all(
        ROOT_SORT_CASES.map(({ pagination }) => seriesService.getSeriesList({ keyword: token }, pagination))
      );

      expect(results.map((result) => result.series.map((series) => series.name))).to.deep.equal(
        ROOT_SORT_CASES.map(({ expected }) => expected.map((name) => `${name} ${token}`))
      );
    });

    it('returns the requested page and the total of all pages', async () => {
      await createGamma();

      const result = await seriesService.getSeriesList(
        { keyword: token },
        { page: 2, limit: 1, sort: 'name', order: 'asc' }
      );

      expect(result.series.map((series) => series.name)).to.deep.equal([`Beta ${token}`]);
      expect(result.pagination).to.deep.equal({
        total: 3,
        per_page: 1,
        current_page: 2,
        last_page: 3,
        sort: 'name',
        order: 'asc'
      });
    });
  });

  describe('subseries list', () => {
    it('lists the active direct subseries of a series in the shape of the root list', async () => {
      const { alpha, year2025, year2024, contributorA } = tree;
      const [submission] = await createTestSubmissions(connection, contributorA.contributor_id, ['First']);
      await assignTestSubmissionToSeries(connection, submission.submission_id, year2025.series_id);

      const result = await seriesService.getSubseriesList(alpha.series_id, {}, FIRST_PAGE);

      expect(result).to.deep.equal({
        series: [
          {
            series_id: year2024.series_id,
            name: '2024',
            description: null,
            contributor_id: contributorA.contributor_id,
            contributor_name: `a-${token}`,
            subseries_count: 0,
            submission_count: 0
          },
          {
            series_id: year2025.series_id,
            name: '2025',
            description: null,
            contributor_id: contributorA.contributor_id,
            contributor_name: `a-${token}`,
            subseries_count: 1,
            submission_count: 1
          }
        ],
        pagination: { total: 2, per_page: 25, current_page: 1, last_page: 1, sort: undefined, order: undefined }
      });
    });

    it('matches the keyword among the subseries', async () => {
      const result = await seriesService.getSubseriesList(tree.alpha.series_id, { keyword: '2025' }, FIRST_PAGE);

      expect(result.series.map((series) => series.series_id)).to.deep.equal([tree.year2025.series_id]);
      expect(result.pagination.total).to.equal(1);
    });

    it('answers not found for a missing series', async () => {
      await expectNotFound(() => seriesService.getSubseriesList(0, {}, FIRST_PAGE), 'Series not found');
    });
  });

  describe('series detail', () => {
    it('returns the contributor, depth and path of a series at each of the three levels', async () => {
      const { alpha, year2025, spring, contributorA } = tree;
      const owner = { contributor_id: contributorA.contributor_id, contributor_name: `a-${token}` };
      const alphaItem = { series_id: alpha.series_id, name: `Alpha ${token}` };
      const yearItem = { series_id: year2025.series_id, name: '2025' };
      const springItem = { series_id: spring.series_id, name: 'Spring' };

      const results = await Promise.all(
        [alpha, year2025, spring].map((series) => seriesService.getSeries(series.series_id))
      );

      expect(results).to.deep.equal([
        {
          ...owner,
          ...alphaItem,
          parent_series_id: null,
          description: 'Alpha description',
          depth: 1,
          can_have_subseries: true,
          path: [alphaItem]
        },
        {
          ...owner,
          ...yearItem,
          parent_series_id: alpha.series_id,
          description: null,
          depth: 2,
          can_have_subseries: true,
          path: [alphaItem, yearItem]
        },
        {
          ...owner,
          ...springItem,
          parent_series_id: year2025.series_id,
          description: null,
          depth: 3,
          can_have_subseries: false,
          path: [alphaItem, yearItem, springItem]
        }
      ]);
    });

    it('answers not found for a missing series and for an ended series', async () => {
      await endTestSeries(connection, tree.year2024.series_id);

      await expectNotFound(() => seriesService.getSeries(0), 'Series not found');
      await expectNotFound(() => seriesService.getSeries(tree.year2024.series_id), 'Series not found');
    });
  });

  describe('ended series and submissions', () => {
    it('leaves ended series and ended submissions out of every list, count and search', async () => {
      const { alpha, beta, year2025, year2024, contributorA } = tree;
      const [kept, gone] = await createTestSubmissions(connection, contributorA.contributor_id, [
        'Kept survey',
        'Gone survey'
      ]);
      await assignTestSubmissionToSeries(connection, kept.submission_id, alpha.series_id);
      await assignTestSubmissionToSeries(connection, gone.submission_id, alpha.series_id);
      await endTestSeries(connection, beta.series_id);
      await endTestSeries(connection, year2024.series_id);
      await endSubmission(connection, gone.submission_id);

      const roots = await seriesService.getSeriesList({ keyword: token }, FIRST_PAGE);
      expect(
        roots.series.map(({ series_id, subseries_count, submission_count }) => ({
          series_id,
          subseries_count,
          submission_count
        }))
      ).to.deep.equal([{ series_id: alpha.series_id, subseries_count: 1, submission_count: 1 }]);
      expect(roots.pagination.total).to.equal(1);

      const subseries = await seriesService.getSubseriesList(alpha.series_id, {}, FIRST_PAGE);
      expect(subseries.series.map((series) => series.series_id)).to.deep.equal([year2025.series_id]);
      expect(subseries.pagination.total).to.equal(1);

      const submissions = await seriesService.getSeriesSubmissionList(alpha.series_id, FIRST_PAGE);
      expect(submissions.submissions).to.deep.equal([{ ...kept, upload_count: 0 }]);
      expect(submissions.pagination.total).to.equal(1);

      expect(await seriesService.getAssignableSubmissions(year2025.series_id, 'survey')).to.deep.equal([
        {
          submission_id: kept.submission_id,
          name: 'Kept survey',
          series_id: alpha.series_id,
          series_path: [{ series_id: alpha.series_id, name: `Alpha ${token}` }]
        }
      ]);
    });
  });

  describe('series submission list', () => {
    it('lists the submissions filed directly in the series, newest first, with their active upload counts', async () => {
      const { alpha, year2025, contributorA } = tree;
      const [first, second, third] = await createTestSubmissions(connection, contributorA.contributor_id, [
        'First',
        'Second',
        'Third'
      ]);
      await assignTestSubmissionToSeries(connection, first.submission_id, alpha.series_id);
      await assignTestSubmissionToSeries(connection, second.submission_id, alpha.series_id);
      await assignTestSubmissionToSeries(connection, third.submission_id, year2025.series_id);
      await createTestUpload(connection, first.submission_id);
      const draftUploadId = await createTestUpload(connection, first.submission_id);
      const endedUploadId = await createTestUpload(connection, first.submission_id);
      await connection.sql(
        SQL`UPDATE submission_upload SET status = 'draft' WHERE submission_upload_id = ${draftUploadId};`
      );
      await connection.sql(
        SQL`UPDATE submission_upload SET record_end_date = now() WHERE submission_upload_id = ${endedUploadId};`
      );

      const result = await seriesService.getSeriesSubmissionList(alpha.series_id, FIRST_PAGE);

      expect(result).to.deep.equal({
        submissions: [
          { ...first, upload_count: 2 },
          { ...second, upload_count: 0 }
        ],
        pagination: { total: 2, per_page: 25, current_page: 1, last_page: 1, sort: undefined, order: undefined }
      });
    });

    it('sorts by each sortable column and pages', async () => {
      const { alpha, contributorA } = tree;
      // Each sortable column puts these three in an order of its own. They are listed newest first, in order of id.
      const submissions = await createTestSubmissions(connection, contributorA.contributor_id, [
        'Moose',
        'Bear',
        'Wolf'
      ]);
      const [moose, bear, wolf] = submissions.map((submission) => submission.submission_id);
      for (const submissionId of [moose, bear, wolf]) {
        await assignTestSubmissionToSeries(connection, submissionId, alpha.series_id);
      }
      for (const submissionId of [moose, bear, bear]) {
        await createTestUpload(connection, submissionId);
      }
      const cases: { pagination: ApiPaginationOptions; expected: number[] }[] = [
        { pagination: { ...FIRST_PAGE, sort: 'submission_id', order: 'asc' }, expected: [moose, bear, wolf] },
        { pagination: { ...FIRST_PAGE, sort: 'submission_id', order: 'desc' }, expected: [wolf, bear, moose] },
        { pagination: { ...FIRST_PAGE, sort: 'name', order: 'asc' }, expected: [bear, moose, wolf] },
        { pagination: { ...FIRST_PAGE, sort: 'name', order: 'desc' }, expected: [wolf, moose, bear] },
        { pagination: { ...FIRST_PAGE, sort: 'submitted_timestamp', order: 'asc' }, expected: [wolf, bear, moose] },
        { pagination: { ...FIRST_PAGE, sort: 'submitted_timestamp', order: 'desc' }, expected: [moose, bear, wolf] },
        { pagination: { ...FIRST_PAGE, sort: 'upload_count', order: 'asc' }, expected: [wolf, moose, bear] },
        { pagination: { ...FIRST_PAGE, sort: 'upload_count', order: 'desc' }, expected: [bear, moose, wolf] }
      ];

      const [secondPage, ...results] = await Promise.all([
        seriesService.getSeriesSubmissionList(alpha.series_id, { page: 2, limit: 1 }),
        ...cases.map(({ pagination }) => seriesService.getSeriesSubmissionList(alpha.series_id, pagination))
      ]);

      expect(results.map((result) => result.submissions.map((row) => row.submission_id))).to.deep.equal(
        cases.map(({ expected }) => expected)
      );
      expect(secondPage).to.deep.equal({
        submissions: [{ ...submissions[1], upload_count: 2 }],
        pagination: { total: 3, per_page: 1, current_page: 2, last_page: 3, sort: undefined, order: undefined }
      });
    });

    it('answers not found for an ended series', async () => {
      await endTestSeries(connection, tree.beta.series_id);

      await expectNotFound(
        () => seriesService.getSeriesSubmissionList(tree.beta.series_id, FIRST_PAGE),
        'Series not found'
      );
    });
  });

  describe('assignable submission search', () => {
    it("finds the contributor's submissions by name, each with the series it is filed in, and leaves out those already in the series", async () => {
      const { alpha, year2025 } = tree;
      const { one, two } = await createSearchFixture();

      const result = await seriesService.getAssignableSubmissions(alpha.series_id, 'moose SURVEY');

      expect(result).to.deep.equal([
        { submission_id: one, name: 'Moose survey one', series_id: null, series_path: null },
        {
          submission_id: two,
          name: 'Moose survey two',
          series_id: year2025.series_id,
          series_path: [
            { series_id: alpha.series_id, name: `Alpha ${token}` },
            { series_id: year2025.series_id, name: '2025' }
          ]
        }
      ]);
    });

    it('finds a submission by its id', async () => {
      const { elk } = await createSearchFixture();

      const result = await seriesService.getAssignableSubmissions(tree.alpha.series_id, String(elk));

      expect(result).to.deep.equal([{ submission_id: elk, name: 'Elk survey', series_id: null, series_path: null }]);
    });

    it('finds a submission by its id and name together, as the result is labelled', async () => {
      const { one } = await createSearchFixture();

      const result = await seriesService.getAssignableSubmissions(tree.alpha.series_id, `${one} moose survey one`);

      expect(result).to.deep.equal([
        { submission_id: one, name: 'Moose survey one', series_id: null, series_path: null }
      ]);
    });

    it('matches every submission of the contributor when the keyword is blank', async () => {
      const { one, two, elk } = await createSearchFixture();

      const result = await seriesService.getAssignableSubmissions(tree.alpha.series_id, '   ');

      expect(result.map((submission) => submission.submission_id)).to.deep.equal([elk, one, two]);
    });

    it('returns the first 50 matches by name', async () => {
      const names = Array.from({ length: 51 }, (_, index) => `Bulk ${String(index + 1).padStart(2, '0')}`);
      await createTestSubmissions(connection, tree.contributorA.contributor_id, [...names].reverse());

      const result = await seriesService.getAssignableSubmissions(tree.alpha.series_id, 'bulk');

      expect(result.map((submission) => submission.name)).to.deep.equal(names.slice(0, 50));
    });

    it('answers not found for a missing series', async () => {
      await expectNotFound(() => seriesService.getAssignableSubmissions(0, 'moose'), 'Series not found');
    });
  });

  describe('filing a submission', () => {
    let submissionId: number;

    beforeEach(async () => {
      const [submission] = await createTestSubmissions(connection, tree.contributorA.contributor_id, ['First']);
      submissionId = submission.submission_id;
    });

    it('files a submission in a series, moves it to another and removes it, leaving its contributor unchanged', async () => {
      const { alpha, year2025, contributorA } = tree;

      for (const seriesId of [year2025.series_id, alpha.series_id, null]) {
        await submissionService.updateSubmissionSeries(submissionId, seriesId);

        const { series_id, contributor_id } = await readSubmissionFiling(connection, submissionId);
        expect({ series_id, contributor_id }).to.deep.equal({
          series_id: seriesId,
          contributor_id: contributorA.contributor_id
        });
      }
    });

    it('writes nothing when the request repeats', async () => {
      for (const seriesId of [tree.year2025.series_id, null]) {
        await submissionService.updateSubmissionSeries(submissionId, seriesId);
        const filed = await readSubmissionFiling(connection, submissionId);

        await submissionService.updateSubmissionSeries(submissionId, seriesId);

        expect(filed.series_id).to.equal(seriesId);
        expect(await readSubmissionFiling(connection, submissionId)).to.deep.equal(filed);
      }
    });

    it('rejects a series of another contributor with a conflict and leaves the submission where it was', async () => {
      await submissionService.updateSubmissionSeries(submissionId, tree.year2025.series_id);
      const filed = await readSubmissionFiling(connection, submissionId);

      const error = await captureRejection(submissionService.updateSubmissionSeries(submissionId, tree.beta.series_id));

      expect(error).to.be.instanceOf(ApiConflictError);
      expect((error as ApiConflictError).message).to.equal('Series belongs to another contributor');
      expect(filed.series_id).to.equal(tree.year2025.series_id);
      expect(await readSubmissionFiling(connection, submissionId)).to.deep.equal(filed);
    });

    it('removes a submission only from the series the caller last saw it in', async () => {
      const { alpha, year2025 } = tree;
      await submissionService.updateSubmissionSeries(submissionId, year2025.series_id);
      const filed = await readSubmissionFiling(connection, submissionId);

      const error = await captureRejection(
        submissionService.updateSubmissionSeries(submissionId, null, alpha.series_id)
      );

      expect(error).to.be.instanceOf(ApiConflictError);
      expect((error as ApiConflictError).message).to.equal('Submission has been moved to another series');
      expect(await readSubmissionFiling(connection, submissionId)).to.deep.equal(filed);

      await submissionService.updateSubmissionSeries(submissionId, null, year2025.series_id);

      expect((await readSubmissionFiling(connection, submissionId)).series_id).to.be.null;
    });

    it('answers not found for a missing or ended submission and for a missing or ended series', async () => {
      const { alpha, year2024, contributorA } = tree;
      const [ended] = await createTestSubmissions(connection, contributorA.contributor_id, ['Ended']);
      await endSubmission(connection, ended.submission_id);
      await endTestSeries(connection, year2024.series_id);

      await expectNotFound(() => submissionService.updateSubmissionSeries(0, alpha.series_id), 'Submission not found');
      await expectNotFound(
        () => submissionService.updateSubmissionSeries(ended.submission_id, alpha.series_id),
        'Submission not found'
      );
      await expectNotFound(() => submissionService.updateSubmissionSeries(submissionId, 0), 'Series not found');
      await expectNotFound(
        () => submissionService.updateSubmissionSeries(submissionId, year2024.series_id),
        'Series not found'
      );
    });
  });

  describe('submission series', () => {
    let submissionId: number;

    beforeEach(async () => {
      const [submission] = await createTestSubmissions(connection, tree.contributorA.contributor_id, ['Moose survey']);
      submissionId = submission.submission_id;
    });

    it('returns a filed submission with its series id and the path from the root series', async () => {
      const { alpha, year2025, spring } = tree;
      await assignTestSubmissionToSeries(connection, submissionId, spring.series_id);

      const result = await seriesService.getSubmissionWithSeriesPath(submissionId);

      expect(result).to.deep.equal({
        submission_id: submissionId,
        name: 'Moose survey',
        series_id: spring.series_id,
        series_path: [
          { series_id: alpha.series_id, name: `Alpha ${token}` },
          { series_id: year2025.series_id, name: '2025' },
          { series_id: spring.series_id, name: 'Spring' }
        ]
      });
    });

    it('lists an ended ancestor in the path', async () => {
      const { alpha, year2025 } = tree;
      await assignTestSubmissionToSeries(connection, submissionId, year2025.series_id);
      await endTestSeries(connection, alpha.series_id);

      const result = await seriesService.getSubmissionWithSeriesPath(submissionId);

      expect(result.series_path).to.deep.equal([
        { series_id: alpha.series_id, name: `Alpha ${token}` },
        { series_id: year2025.series_id, name: '2025' }
      ]);
    });

    it('returns a null series id and a null path for a submission filed in no series', async () => {
      const result = await seriesService.getSubmissionWithSeriesPath(submissionId);

      expect(result).to.deep.equal({
        submission_id: submissionId,
        name: 'Moose survey',
        series_id: null,
        series_path: null
      });
    });

    it('answers not found for a missing and for an ended submission', async () => {
      await assignTestSubmissionToSeries(connection, submissionId, tree.alpha.series_id);
      await endSubmission(connection, submissionId);

      await expectNotFound(() => seriesService.getSubmissionWithSeriesPath(0), 'Submission not found');
      await expectNotFound(() => seriesService.getSubmissionWithSeriesPath(submissionId), 'Submission not found');
    });
  });

  describe('creating a series as an administrator', () => {
    it('creates a root series for the chosen contributor and returns it, with the caller and the submitters on its team', async () => {
      const contributorId = tree.contributorA.contributor_id;

      const created = await seriesService.createSeries(
        {
          contributor_id: contributorId,
          parent_series_id: null,
          name: `  Created ${token} `,
          description: 'About'
        },
        [{ guid: token, identifier: `user-${token}`, identitySource: 'IDIR' }]
      );

      expect(created).to.deep.equal({
        series_id: created.series_id,
        parent_series_id: null,
        contributor_id: contributorId,
        contributor_name: `a-${token}`,
        name: `Created ${token}`,
        description: 'About',
        depth: 1,
        can_have_subseries: true,
        path: [{ series_id: created.series_id, name: `Created ${token}` }]
      });

      const submitter = await connection.sql<{ system_user_id: number }>(
        SQL`SELECT system_user_id FROM "system_user" WHERE user_guid = ${token};`
      );
      const members = await connection.sql<{ system_user_id: number }>(SQL`
        SELECT tm.system_user_id
        FROM series s
        JOIN team_member tm ON tm.team_id = s.team_id
        WHERE s.series_id = ${created.series_id}
          AND tm.record_end_date IS NULL
        ORDER BY tm.system_user_id;
      `);
      expect(members.rows.map((row) => row.system_user_id)).to.deep.equal(
        [connection.systemUserId(), submitter.rows[0].system_user_id].sort((a, b) => a - b)
      );
    });

    it('creates a subseries under a series of the same contributor', async () => {
      const { alpha, year2025, contributorA } = tree;

      const created = await seriesService.createSeries(
        {
          contributor_id: contributorA.contributor_id,
          parent_series_id: year2025.series_id,
          name: 'Fall',
          description: null
        },
        []
      );

      expect(created).to.deep.equal({
        series_id: created.series_id,
        parent_series_id: year2025.series_id,
        contributor_id: contributorA.contributor_id,
        contributor_name: `a-${token}`,
        name: 'Fall',
        description: null,
        depth: 3,
        can_have_subseries: false,
        path: [
          { series_id: alpha.series_id, name: `Alpha ${token}` },
          { series_id: year2025.series_id, name: '2025' },
          { series_id: created.series_id, name: 'Fall' }
        ]
      });
    });

    it('rejects a submitter whose account is inactive as an invalid request, and creates nothing', async () => {
      const contributorId = tree.contributorA.contributor_id;
      const inactive: SubmissionUploadSubmitter = {
        guid: token,
        identifier: `user-${token}`,
        identitySource: 'IDIR'
      };
      const [systemUserId] = await new UserService(connection).ensureSystemUsers([inactive]);
      await connection.sql(
        SQL`UPDATE "system_user" SET record_end_date = now() WHERE system_user_id = ${systemUserId};`
      );

      const error = await captureRejection(
        seriesService.createSeries(
          { contributor_id: contributorId, parent_series_id: null, name: `Created ${token}`, description: null },
          [inactive]
        )
      );

      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Submitter account is inactive');
      expect((await seriesService.getSeriesList({ keyword: `Created ${token}` }, FIRST_PAGE)).series).to.be.empty;
    });

    it('rejects a contributor that does not exist or has ended', async () => {
      const endedContributorId = tree.contributorB.contributor_id;
      await connection.sql(
        SQL`UPDATE contributor SET record_end_date = now() WHERE contributor_id = ${endedContributorId};`
      );

      for (const contributorId of [0, endedContributorId]) {
        const error = await captureRejection(
          seriesService.createSeries(
            { contributor_id: contributorId, parent_series_id: null, name: 'New', description: null },
            []
          )
        );

        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal('Contributor not found');
      }
    });

    it("applies the series rules: another contributor's parent and a taken name conflict, a fourth level and an ended parent are invalid", async () => {
      const { beta, spring, year2024, contributorA } = tree;
      await endTestSeries(connection, year2024.series_id);
      const attempt = (parentSeriesId: number | null, name: string) =>
        captureRejection(
          seriesService.createSeries(
            {
              contributor_id: contributorA.contributor_id,
              parent_series_id: parentSeriesId,
              name,
              description: null
            },
            []
          )
        );

      const otherContributor = await attempt(beta.series_id, 'New');
      expect(otherContributor).to.be.instanceOf(ApiConflictError);
      expect((otherContributor as ApiConflictError).message).to.equal('Parent series belongs to another contributor');

      const takenName = await attempt(null, `alpha ${token}`);
      expect(takenName).to.be.instanceOf(ApiConflictError);
      expect((takenName as ApiConflictError).message).to.equal('A series with this name already exists');

      const fourthLevel = await attempt(spring.series_id, 'New');
      expect(fourthLevel).to.be.instanceOf(ApiValidationError);
      expect((fourthLevel as ApiValidationError).message).to.equal(
        `A series can be nested at most ${MAX_SERIES_DEPTH} levels deep`
      );

      const endedParent = await attempt(year2024.series_id, 'New');
      expect(endedParent).to.be.instanceOf(ApiValidationError);
      expect((endedParent as ApiValidationError).message).to.equal('Parent series not found');
    });
  });
});
