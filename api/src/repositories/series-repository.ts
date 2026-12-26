import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { MAX_ASSIGNABLE_SUBMISSION_RESULTS, MAX_SERIES_DEPTH, MAX_SERIES_SEARCH_RESULTS } from '../constants/series';
import { getKnex } from '../database/db';
import { CountResult } from '../models/count';
import {
  CreateSeriesWithTeam,
  MatchedSeries,
  SeriesListFilters,
  SeriesRecord,
  SeriesWithCounts,
  SeriesWithPath,
  SubmissionWithSeriesPath,
  SubmissionWithUploadCount
} from '../models/series';
import { ApiPaginationOptions } from '../zod-schema/pagination';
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

  /**
   * Get one page of active series with the name of each one's contributor and the numbers of its active direct
   * subseries and of the active submissions filed directly in it. Lists the root series of every contributor, or the
   * direct subseries of one series.
   *
   * @param {SeriesListFilters} filters - The parent whose subseries are listed (null for roots) and an optional keyword.
   * @param {ApiPaginationOptions} pagination - Page, page size and a sort column restricted by the endpoint.
   * @return {Promise<SeriesWithCounts[]>} The page of series, with stable ordering.
   * @memberof SeriesRepository
   */
  async getSeriesList(filters: SeriesListFilters, pagination: ApiPaginationOptions): Promise<SeriesWithCounts[]> {
    const knex = getKnex();

    // Every sortable field is a selected output column, which Postgres prefers over same-named input columns.
    const query = knex('series as s')
      .select(
        's.series_id',
        's.name',
        's.description',
        's.contributor_id',
        'c.client_id as contributor_name',
        knex.raw(
          '(SELECT count(*)::integer FROM series child WHERE child.parent_series_id = s.series_id AND child.record_end_date IS NULL) AS subseries_count'
        ),
        knex.raw(
          '(SELECT count(*)::integer FROM submission sub WHERE sub.series_id = s.series_id AND sub.record_end_date IS NULL) AS submission_count'
        )
      )
      .join('contributor as c', 'c.contributor_id', 's.contributor_id');

    this._applySeriesListFilters(query, filters);

    query
      .orderBy(pagination.sort ?? 'name', pagination.order ?? 'asc')
      .orderBy('s.series_id', 'asc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);

    const response = await this.connection.knex(query, SeriesWithCounts);

    return response.rows;
  }

  /**
   * Get the number of active series matching the filters of a series list.
   *
   * @param {SeriesListFilters} filters - The parent whose subseries are counted (null for roots) and an optional keyword.
   * @return {Promise<number>} The number of matching series.
   * @memberof SeriesRepository
   */
  async getSeriesCount(filters: SeriesListFilters): Promise<number> {
    const knex = getKnex();

    const query = knex('series as s').select(knex.raw('count(*)::integer as count'));

    this._applySeriesListFilters(query, filters);

    const response = await this.connection.knex(query, CountResult);

    return response.rows[0].count;
  }

  /**
   * Restrict a query over `series as s` to the active series a series list shows, so the page and its count
   * cannot disagree.
   *
   * @param {Knex.QueryBuilder} query - A query whose series table is aliased `s`.
   * @param {SeriesListFilters} filters - The parent whose subseries are listed (null for roots) and an optional keyword.
   * @return {void}
   * @private
   * @memberof SeriesRepository
   */
  private _applySeriesListFilters(query: Knex.QueryBuilder, filters: SeriesListFilters): void {
    query.whereNull('s.record_end_date');

    if (filters.parentSeriesId === null) {
      query.whereNull('s.parent_series_id');
    } else {
      query.where('s.parent_series_id', filters.parentSeriesId);
    }

    if (filters.keyword) {
      query.whereILike('s.name', `%${filters.keyword}%`);
    }
  }

  /**
   * Get one page of the active submissions filed directly in a series, each with the number of its active uploads.
   * Submissions filed in a subseries are not included.
   *
   * @param {number} seriesId - The series whose submissions are listed.
   * @param {ApiPaginationOptions} pagination - Page, page size and a sort column restricted by the endpoint.
   * @return {Promise<SubmissionWithUploadCount[]>} The page of submissions, newest first unless a sort is given.
   * @memberof SeriesRepository
   */
  async getSeriesSubmissionList(
    seriesId: number,
    pagination: ApiPaginationOptions
  ): Promise<SubmissionWithUploadCount[]> {
    const knex = getKnex();

    // Every sortable field is a selected output column, which Postgres prefers over same-named input columns.
    const query = knex('submission as sub')
      .select(
        'sub.submission_id',
        'sub.name',
        'sub.submitted_timestamp',
        knex.raw(
          '(SELECT count(*)::integer FROM submission_upload su WHERE su.submission_id = sub.submission_id AND su.record_end_date IS NULL) AS upload_count'
        )
      )
      .where('sub.series_id', seriesId)
      .whereNull('sub.record_end_date')
      .orderBy(pagination.sort ?? 'submitted_timestamp', pagination.order ?? 'desc')
      .orderBy('sub.submission_id', 'desc')
      .limit(pagination.limit)
      .offset((pagination.page - 1) * pagination.limit);

    const response = await this.connection.knex(query, SubmissionWithUploadCount);

    return response.rows;
  }

  /**
   * Get the number of active submissions filed directly in a series.
   *
   * @param {number} seriesId - The series whose submissions are counted.
   * @return {Promise<number>} The number of submissions.
   * @memberof SeriesRepository
   */
  async getSeriesSubmissionCount(seriesId: number): Promise<number> {
    const knex = getKnex();

    const query = knex('submission as sub')
      .select(knex.raw('count(*)::integer as count'))
      .where('sub.series_id', seriesId)
      .whereNull('sub.record_end_date');

    const response = await this.connection.knex(query, CountResult);

    return response.rows[0].count;
  }

  /**
   * Get the active submissions that can be added to an active series: those of the series' contributor that are
   * not already filed in it and whose id and name, written `<id> <name>`, contain the keyword. Each carries the series
   * it is filed in now and that series' path. A submission whose id equals the keyword comes first, then by name. An
   * empty keyword matches every submission.
   *
   * @param {number} seriesId - The series submissions would be added to.
   * @param {string} keyword - Text that `<id> <name>` must contain, ignoring case.
   * @return {Promise<SubmissionWithSeriesPath[]>} At most `MAX_ASSIGNABLE_SUBMISSION_RESULTS` submissions.
   * @memberof SeriesRepository
   */
  async getAssignableSubmissions(seriesId: number, keyword: string): Promise<SubmissionWithSeriesPath[]> {
    const sqlStatement = SQL`
      SELECT
        sub.submission_id,
        sub.name,
        sub.series_id,
        sp.path AS series_path
      FROM
        series target
      JOIN
        submission sub ON sub.contributor_id = target.contributor_id
      JOIN LATERAL `
      .append(buildSeriesPathSubquery('sub.series_id'))
      .append(
        SQL` sp ON true
      WHERE
        target.series_id = ${seriesId}
        AND target.record_end_date IS NULL
        AND sub.record_end_date IS NULL
        AND sub.series_id IS DISTINCT FROM target.series_id
        AND (sub.submission_id::text || ' ' || sub.name) ILIKE '%' || ${keyword} || '%'
      ORDER BY
        (sub.submission_id::text = ${keyword}) DESC,
        lower(sub.name),
        sub.submission_id
      LIMIT ${MAX_ASSIGNABLE_SUBMISSION_RESULTS};
    `
      );

    const response = await this.connection.sql(sqlStatement, SubmissionWithSeriesPath);

    return response.rows;
  }

  /**
   * Get the active series of a contributor whose path contains a keyword, in path order.
   *
   * The keyword is matched, ignoring case, against the names of the path joined by `SERIES_PATH_SEPARATOR`, so a series
   * is found by an ancestor's name as well as its own. An empty keyword matches every series. Rows are ordered by the
   * lower-cased names of the path, so a series comes directly before its subseries.
   *
   * @param {number} contributorId - The contributor whose series are searched.
   * @param {string} keyword - Text the series path must contain.
   * @return {Promise<MatchedSeries[]>} At most `MAX_SERIES_SEARCH_RESULTS` series, each with its path.
   * @memberof SeriesRepository
   */
  async getMatchedSeries(contributorId: number, keyword: string): Promise<MatchedSeries[]> {
    const sqlStatement = SQL`
      SELECT
        s.series_id,
        s.name,
        sp.path
      FROM series s
      JOIN LATERAL `.append(buildSeriesPathSubquery('s.series_id')).append(SQL` sp ON true
      WHERE s.contributor_id = ${contributorId}
        AND s.record_end_date IS NULL
        AND sp.path_text ILIKE '%' || ${keyword} || '%'
      ORDER BY sp.path_names, s.series_id
      LIMIT ${MAX_SERIES_SEARCH_RESULTS};
    `);

    const response = await this.connection.sql(sqlStatement, MatchedSeries);

    return response.rows;
  }

  /**
   * Find an active submission with the series it is filed in and that series' path, the root first.
   *
   * The series id and the path are null for a submission filed in no series. Ancestors are listed whatever their end
   * date.
   *
   * @param {number} submissionId - The submission to find.
   * @return {Promise<SubmissionWithSeriesPath | undefined>} The submission, or undefined when it does not exist or has
   * ended.
   * @memberof SeriesRepository
   */
  async findSubmissionWithSeriesPath(submissionId: number): Promise<SubmissionWithSeriesPath | undefined> {
    // The path subquery is raw, zero-placeholder SQL and must be appended as text.
    const sqlStatement = SQL`
      SELECT
        sub.submission_id,
        sub.name,
        sub.series_id,
        sp.path AS series_path
      FROM submission sub
      JOIN LATERAL `.append(buildSeriesPathSubquery('sub.series_id')).append(SQL` sp ON true
      WHERE sub.submission_id = ${submissionId}
        AND sub.record_end_date IS NULL;
    `);

    const response = await this.connection.sql(sqlStatement, SubmissionWithSeriesPath);

    return response.rows[0];
  }
}
