import SQL from 'sql-template-strings';
import { MAX_SERIES_DEPTH } from '../constants/series';
import { CreateSeriesWithTeam, SeriesRecord, SeriesWithPath } from '../models/series';
import { BaseRepository } from './base-repository';
import { buildSeriesPathSubquery } from './sql-fragments';

/**
 * The columns of a `series` row, in the order of {@link SeriesRecord}.
 */
const SERIES_RECORD_COLUMNS = `
  series_id,
  parent_series_id,
  contributor_id,
  team_id,
  name,
  description,
  record_end_date,
  create_date,
  create_user,
  update_date,
  update_user,
  revision_count
`;

/**
 * Repository for the `series` table.
 *
 * An active series is one whose `record_end_date` is null.
 *
 * @export
 * @class SeriesRepository
 * @extends {BaseRepository}
 */
export class SeriesRepository extends BaseRepository {
  /**
   * Insert a series, unless an active series at the same level already has its name.
   *
   * The level is the root series of the contributor, or the subseries of the parent, and names are compared ignoring
   * case. The unique indexes on those levels decide: when the name is taken the statement writes nothing and raises
   * nothing, so the transaction stays usable, and no row is returned.
   *
   * @param {CreateSeriesWithTeam} series - The series to insert, with the team created for it.
   * @return {Promise<SeriesRecord | undefined>} The inserted series, or undefined when the name is taken at its level.
   * @memberof SeriesRepository
   */
  async insertSeries(series: CreateSeriesWithTeam): Promise<SeriesRecord | undefined> {
    const sqlStatement = SQL`
      INSERT INTO series (
        contributor_id,
        parent_series_id,
        name,
        description,
        team_id
      ) VALUES (
        ${series.contributor_id},
        ${series.parent_series_id},
        ${series.name},
        ${series.description},
        ${series.team_id}
      )
      ON CONFLICT DO NOTHING
      RETURNING `
      .append(SERIES_RECORD_COLUMNS)
      .append(';');

    const response = await this.connection.sql(sqlStatement, SeriesRecord);

    return response.rows[0];
  }

  /**
   * Find an active series with its owner's name, its depth, whether it can take a subseries, and its path.
   *
   * @param {number} seriesId - The series to find.
   * @return {Promise<SeriesWithPath | undefined>} The series, or undefined when it does not exist or has ended.
   * @memberof SeriesRepository
   */
  async findSeriesWithPath(seriesId: number): Promise<SeriesWithPath | undefined> {
    // The path subquery is raw, zero-placeholder SQL and must be appended as text.
    const sqlStatement = SQL`
      SELECT
        s.series_id,
        s.parent_series_id,
        s.contributor_id,
        s.name,
        s.description,
        c.client_id AS contributor_name,
        sp.depth,
        (sp.depth < ${MAX_SERIES_DEPTH}) AS can_have_subseries,
        sp.path
      FROM series s
      JOIN contributor c
        ON c.contributor_id = s.contributor_id
      JOIN LATERAL `.append(buildSeriesPathSubquery('s.series_id')).append(SQL` sp ON true
      WHERE s.series_id = ${seriesId}
        AND s.record_end_date IS NULL;
    `);

    const response = await this.connection.sql(sqlStatement, SeriesWithPath);

    return response.rows[0];
  }

  /**
   * Find the active series that has a name at one level, ignoring case.
   *
   * @param {number} contributorId - The contributor that owns the level.
   * @param {(number | null)} parentSeriesId - The parent whose subseries are searched, or null for the contributor's
   * root series.
   * @param {string} name - The name to look for.
   * @return {Promise<SeriesRecord | undefined>} The series with that name, or undefined when the name is free.
   * @memberof SeriesRepository
   */
  async findSeriesByName(
    contributorId: number,
    parentSeriesId: number | null,
    name: string
  ): Promise<SeriesRecord | undefined> {
    const sqlStatement = SQL`
      SELECT `.append(SERIES_RECORD_COLUMNS).append(SQL`
      FROM series
      WHERE contributor_id = ${contributorId}
        AND parent_series_id IS NOT DISTINCT FROM ${parentSeriesId}
        AND lower(name) = lower(${name})
        AND record_end_date IS NULL;
    `);

    const response = await this.connection.sql(sqlStatement, SeriesRecord);

    return response.rows[0];
  }
}
