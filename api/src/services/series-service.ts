import { v4 } from 'uuid';
import { MAX_SERIES_DEPTH } from '../constants/series';
import { IDBConnection } from '../database/db';
import { ApiConflictError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import { CreateSeries, SeriesRecord, SeriesWithPath } from '../models/series';
import { SeriesRepository } from '../repositories/series-repository';
import { getUnique } from '../utils/unique';
import { TeamService } from './access-policy/team-service';
import { DBService } from './db-service';

/**
 * Service for series: named groups of submissions that nest up to {@link MAX_SERIES_DEPTH} levels deep.
 *
 * @export
 * @class SeriesService
 * @extends {DBService}
 */
export class SeriesService extends DBService {
  seriesRepository: SeriesRepository;
  teamService: TeamService;

  /**
   * Creates a SeriesService instance.
   *
   * @param {IDBConnection} connection - The active database connection.
   * @memberof SeriesService
   */
  constructor(connection: IDBConnection) {
    super(connection);
    this.seriesRepository = new SeriesRepository(connection);
    this.teamService = new TeamService(connection);
  }

  /**
   * Create a series and the team whose members can see it.
   *
   * The name is trimmed, and a blank description is stored as null. The team and the series are written on the
   * service's connection, so they are committed or rolled back together by the caller. After a conflict on the name
   * the team may already be written: the caller must roll the transaction back.
   *
   * @param {CreateSeries} series - The submitted fields of the series. A null `parent_series_id` creates a root series.
   * @param {number[]} systemUserIds - The system users to put on the series' team.
   * @return {Promise<SeriesRecord>} The created series.
   * @throws {ApiValidationError} If the name is blank, the parent does not exist or has ended, or the parent is at
   * the deepest level.
   * @throws {ApiConflictError} If the parent belongs to another contributor, or an active series at the same level
   * already has the name.
   * @memberof SeriesService
   */
  async insertSeries(series: CreateSeries, systemUserIds: number[]): Promise<SeriesRecord> {
    const name = series.name.trim();

    if (!name) {
      throw new ApiValidationError('Series name is required');
    }

    const description = series.description?.trim() || null;

    if (series.parent_series_id !== null) {
      const parent = await this.findSeries(series.parent_series_id);

      if (!parent) {
        throw new ApiValidationError('Parent series not found');
      }

      if (parent.contributor_id !== series.contributor_id) {
        throw new ApiConflictError('Parent series belongs to another contributor');
      }

      if (!parent.can_have_subseries) {
        throw new ApiValidationError(`A series can be nested at most ${MAX_SERIES_DEPTH} levels deep`);
      }
    }

    // Answers the ordinary duplicate before a team is created for it. The insert below is the check that holds when
    // two requests create the same name at once.
    const existingSeries = await this.seriesRepository.findSeriesByName(
      series.contributor_id,
      series.parent_series_id,
      name
    );

    if (existingSeries) {
      throw new ApiConflictError('A series with this name already exists');
    }

    // Active team names are unique across all teams, so the name carries a random identifier.
    const team = await this.teamService.createTeam({
      name: `Series Team ${v4()}`,
      description: 'Auto-generated team whose members can see a series in the Portal.',
      system_user_ids: getUnique(systemUserIds)
    });

    const record = await this.seriesRepository.insertSeries({
      contributor_id: series.contributor_id,
      parent_series_id: series.parent_series_id,
      name,
      description,
      team_id: team.team_id
    });

    if (!record) {
      throw new ApiConflictError('A series with this name already exists');
    }

    return record;
  }

  /**
   * Find an active series with its path.
   *
   * @param {number} seriesId - The series to find.
   * @return {Promise<SeriesWithPath | undefined>} The series, or undefined when it does not exist or has ended.
   * @memberof SeriesService
   */
  findSeries(seriesId: number): Promise<SeriesWithPath | undefined> {
    return this.seriesRepository.findSeriesWithPath(seriesId);
  }

  /**
   * Get an active series with its path: every series from the root down to this one.
   *
   * @param {number} seriesId - The series to get.
   * @return {Promise<SeriesWithPath>} The series.
   * @throws {ApiNotFoundError} If the series does not exist or has ended.
   * @memberof SeriesService
   */
  async getSeries(seriesId: number): Promise<SeriesWithPath> {
    const series = await this.findSeries(seriesId);

    if (!series) {
      throw new ApiNotFoundError('Series not found');
    }

    return series;
  }
}
