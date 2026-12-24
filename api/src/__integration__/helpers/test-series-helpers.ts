import { randomUUID } from 'node:crypto';
import SQL from 'sql-template-strings';
import { IDBConnection } from '../../database/db';
import { SeriesRecord } from '../../models/series';
import { ContributorService } from '../../services/contributor-service';
import { SeriesService } from '../../services/series-service';
import { SubmissionService } from '../../services/submission-service';

/**
 * Create a contributor with a random client id.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @return {Promise<number>} The id of the new contributor.
 */
export function createTestContributor(connection: IDBConnection): Promise<number> {
  return new ContributorService(connection).ensureContributor(randomUUID());
}

/**
 * Read the contributor of a submission.
 *
 * `createTestSubmission` always uses the 'SIMS' contributor, and a submission can only be filed in a series of its
 * own contributor, so a series made for a test submission is created with this id.
 *
 * @param {IDBConnection} connection - The open connection the fixture is read on.
 * @param {number} submissionId - The submission to read. It must be active.
 * @return {Promise<number>} The id of the submission's contributor.
 */
export async function getTestSubmissionContributorId(connection: IDBConnection, submissionId: number): Promise<number> {
  const contributor = await new ContributorService(connection).getContributorBySubmissionId(submissionId);

  return contributor.contributor_id;
}

/**
 * Create a series, and its team, through `SeriesService.insertSeries`.
 *
 * A subseries has the contributor of its parent, so pass the parent's `contributorId` with `parentSeriesId`.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {object} [options] - Overrides for the series.
 * @param {number} [options.contributorId] - The contributor that owns the series. A new contributor by default.
 * @param {(number | null)} [options.parentSeriesId] - The parent series. Null, a root series, by default.
 * @param {string} [options.name] - The name of the series. A random name by default.
 * @param {number[]} [options.systemUserIds] - The members of the series' team. The connection's user by default.
 * @return {Promise<SeriesRecord>} The created series.
 */
export async function createTestSeries(
  connection: IDBConnection,
  options: { contributorId?: number; parentSeriesId?: number | null; name?: string; systemUserIds?: number[] } = {}
): Promise<SeriesRecord> {
  const contributorId = options.contributorId ?? (await createTestContributor(connection));

  return new SeriesService(connection).insertSeries(
    {
      contributor_id: contributorId,
      parent_series_id: options.parentSeriesId ?? null,
      name: options.name ?? `Series ${randomUUID()}`,
      description: null
    },
    options.systemUserIds ?? [connection.systemUserId()]
  );
}

/**
 * File a submission in a series, or take it out of its series, through `SubmissionService.updateSubmissionSeries`.
 *
 * The submission must be active, and the series must be an active series of the submission's contributor.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} submissionId - The submission to file.
 * @param {(number | null)} seriesId - The series to file the submission in, or null for no series.
 * @return {Promise<void>} Resolves once the submission is filed.
 */
export function assignTestSubmissionToSeries(
  connection: IDBConnection,
  submissionId: number,
  seriesId: number | null
): Promise<void> {
  return new SubmissionService(connection).updateSubmissionSeries(submissionId, seriesId);
}

/**
 * End a series: set its `record_end_date`, so it is no longer active.
 *
 * @param {IDBConnection} connection - The open connection the fixture is written on.
 * @param {number} seriesId - The series to end.
 * @return {Promise<void>}
 */
export async function endTestSeries(connection: IDBConnection, seriesId: number): Promise<void> {
  await connection.sql(SQL`
    UPDATE series
    SET record_end_date = now()
    WHERE series_id = ${seriesId};
  `);
}
