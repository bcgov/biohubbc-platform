import { v4 } from 'uuid';
import { MAX_SERIES_DEPTH } from '../constants/series';
import { IDBConnection } from '../database/db';
import { ApiConflictError, ApiNotFoundError, ApiValidationError } from '../errors/api-error';
import {
  AccessibleSeries,
  AccessibleSeriesFilters,
  AccessibleSeriesWithContents,
  CreateSeries,
  MatchedSeries,
  PublicSeriesWithSubseries,
  SeriesListFilters,
  SeriesPathItem,
  SeriesRecord,
  SeriesWithCounts,
  SeriesWithPath,
  SubmissionWithSeriesPath,
  SubmissionWithUploadCount
} from '../models/series';
import { SubmissionUploadSubmitter } from '../models/submission-upload';
import { ContributorRepository } from '../repositories/contributor-repository';
import { SeriesRepository } from '../repositories/series-repository';
import { makePaginationResponse } from '../utils/pagination';
import { getUnique } from '../utils/unique';
import { ApiPaginationOptions, ApiPaginationResults } from '../zod-schema/pagination';
import { TeamService } from './access-policy/team-service';
import { DBService } from './db-service';
import { UserService } from './user-service';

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
  userService: UserService;
  contributorRepository: ContributorRepository;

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
    this.userService = new UserService(connection);
    this.contributorRepository = new ContributorRepository(connection);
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

  /**
   * Create a series for a contributor and return it with its path. The caller and the named submitters become the
   * members of the series' team. The transaction must be rolled back when this rejects.
   *
   * @param {CreateSeries} series - The contributor, the parent (null for a root series), the name and the description.
   * @param {SubmissionUploadSubmitter[]} submitters - People added to the series' team with the caller.
   * @return {Promise<SeriesWithPath>} The created series.
   * @throws {ApiValidationError} If no active contributor has the id, a submitter's account is inactive, or the series
   * breaks a rule of `insertSeries`.
   * @throws {ApiConflictError} If the parent belongs to another contributor or the name is taken.
   * @memberof SeriesService
   */
  async createSeries(series: CreateSeries, submitters: SubmissionUploadSubmitter[]): Promise<SeriesWithPath> {
    const contributor = await this.contributorRepository.findContributorById(series.contributor_id);

    if (!contributor) {
      throw new ApiValidationError('Contributor not found');
    }

    await this.userService.validateSubmittersActive(submitters);

    const submitterIds = await this.userService.ensureSystemUsers(submitters);
    const record = await this.insertSeries(series, [this.connection.systemUserId(), ...submitterIds]);

    return this.getSeries(record.series_id);
  }

  /**
   * Get one page of the active root series of every contributor, with the total matching the filters.
   *
   * @param {{ keyword?: string }} filters - Optional keyword matched against the series name, ignoring surrounding
   * whitespace. A blank keyword matches every series.
   * @param {ApiPaginationOptions} pagination - Page, page size and sort.
   * @return {Promise<{ series: SeriesWithCounts[]; pagination: ApiPaginationResults }>} The page and its totals.
   * @memberof SeriesService
   */
  async getSeriesList(
    filters: { keyword?: string },
    pagination: ApiPaginationOptions
  ): Promise<{ series: SeriesWithCounts[]; pagination: ApiPaginationResults }> {
    const listFilters: SeriesListFilters = { parentSeriesId: null, keyword: filters.keyword?.trim() || undefined };

    const [series, total] = await Promise.all([
      this.seriesRepository.getSeriesList(listFilters, pagination),
      this.seriesRepository.getSeriesCount(listFilters)
    ]);

    return { series, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Get one page of the active direct subseries of a series, with the total matching the filters.
   *
   * @param {number} seriesId - The series whose subseries are listed.
   * @param {{ keyword?: string }} filters - Optional keyword matched against the series name, ignoring surrounding
   * whitespace. A blank keyword matches every series.
   * @param {ApiPaginationOptions} pagination - Page, page size and sort.
   * @return {Promise<{ series: SeriesWithCounts[]; pagination: ApiPaginationResults }>} The page and its totals.
   * @throws {ApiNotFoundError} If the series does not exist or has ended.
   * @memberof SeriesService
   */
  async getSubseriesList(
    seriesId: number,
    filters: { keyword?: string },
    pagination: ApiPaginationOptions
  ): Promise<{ series: SeriesWithCounts[]; pagination: ApiPaginationResults }> {
    await this.getSeries(seriesId);

    const listFilters: SeriesListFilters = {
      parentSeriesId: seriesId,
      keyword: filters.keyword?.trim() || undefined
    };

    const [series, total] = await Promise.all([
      this.seriesRepository.getSeriesList(listFilters, pagination),
      this.seriesRepository.getSeriesCount(listFilters)
    ]);

    return { series, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Get one page of the active submissions filed directly in a series, with their total.
   *
   * @param {number} seriesId - The series whose submissions are listed.
   * @param {ApiPaginationOptions} pagination - Page, page size and sort.
   * @return {Promise<{ submissions: SubmissionWithUploadCount[]; pagination: ApiPaginationResults }>} The page and
   * its totals.
   * @throws {ApiNotFoundError} If the series does not exist or has ended.
   * @memberof SeriesService
   */
  async getSeriesSubmissionList(
    seriesId: number,
    pagination: ApiPaginationOptions
  ): Promise<{ submissions: SubmissionWithUploadCount[]; pagination: ApiPaginationResults }> {
    await this.getSeries(seriesId);

    const [submissions, total] = await Promise.all([
      this.seriesRepository.getSeriesSubmissionList(seriesId, pagination),
      this.seriesRepository.getSeriesSubmissionCount(seriesId)
    ]);

    return { submissions, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Get the submissions that can be added to a series: active submissions of its contributor that are not already
   * in it and whose id and name, written `<id> <name>`, contain the keyword.
   *
   * @param {number} seriesId - The series submissions would be added to.
   * @param {string} keyword - Text the submission's id and name must contain; surrounding whitespace is ignored.
   * @return {Promise<SubmissionWithSeriesPath[]>} The matching submissions, each with its current series path.
   * @throws {ApiNotFoundError} If the series does not exist or has ended.
   * @memberof SeriesService
   */
  async getAssignableSubmissions(seriesId: number, keyword: string): Promise<SubmissionWithSeriesPath[]> {
    await this.getSeries(seriesId);

    return this.seriesRepository.getAssignableSubmissions(seriesId, keyword.trim());
  }

  /**
   * Get an active series that belongs to the given contributor.
   *
   * @param {number} seriesId - The series to get.
   * @param {number} contributorId - The contributor the series must belong to.
   * @return {Promise<SeriesWithPath>} The series.
   * @throws {ApiNotFoundError} If the series does not exist or has ended.
   * @throws {ApiConflictError} If the series belongs to another contributor.
   * @memberof SeriesService
   */
  async getSeriesOwnedByContributor(seriesId: number, contributorId: number): Promise<SeriesWithPath> {
    const series = await this.getSeries(seriesId);

    if (series.contributor_id !== contributorId) {
      throw new ApiConflictError('Series belongs to another contributor');
    }

    return series;
  }

  /**
   * Get the active series of a contributor whose path contains a keyword, in path order.
   *
   * @param {number} contributorId - The contributor whose series are searched.
   * @param {string} keyword - Text the series path must contain, ignoring case and surrounding whitespace. A blank
   * keyword lists the contributor's first series by path.
   * @return {Promise<MatchedSeries[]>} At most `MAX_SERIES_SEARCH_RESULTS` series, each with its path.
   * @memberof SeriesService
   */
  getMatchedSeries(contributorId: number, keyword: string): Promise<MatchedSeries[]> {
    return this.seriesRepository.getMatchedSeries(contributorId, keyword.trim());
  }

  /**
   * Get an active submission with the series it is filed in and that series' path.
   *
   * @param {number} submissionId - The submission to get.
   * @return {Promise<SubmissionWithSeriesPath>} The submission. Its series id and path are null when it is filed in no
   * series.
   * @throws {ApiNotFoundError} If the submission does not exist or has ended.
   * @memberof SeriesService
   */
  async getSubmissionWithSeriesPath(submissionId: number): Promise<SubmissionWithSeriesPath> {
    const submission = await this.seriesRepository.findSubmissionWithSeriesPath(submissionId);

    if (!submission) {
      throw new ApiNotFoundError('Submission not found');
    }

    return submission;
  }

  /**
   * Get one page of the active series whose own team a user is on, at any level, with the total matching the filters.
   *
   * @param {number} systemUserId - The user whose series are listed.
   * @param {AccessibleSeriesFilters} filters - Optional keyword matched against the series path, ignoring case and
   * surrounding whitespace. A blank keyword matches every series.
   * @param {ApiPaginationOptions} pagination - Page, page size and sort.
   * @return {Promise<{ series: AccessibleSeries[]; pagination: ApiPaginationResults }>} The page and its totals.
   * @memberof SeriesService
   */
  async getAccessibleSeriesList(
    systemUserId: number,
    filters: AccessibleSeriesFilters,
    pagination: ApiPaginationOptions
  ): Promise<{ series: AccessibleSeries[]; pagination: ApiPaginationResults }> {
    const listFilters: AccessibleSeriesFilters = { keyword: filters.keyword?.trim() || undefined };

    const [series, total] = await Promise.all([
      this.seriesRepository.getAccessibleSeriesList(systemUserId, listFilters, pagination),
      this.seriesRepository.getAccessibleSeriesCount(systemUserId, listFilters)
    ]);

    return { series, pagination: makePaginationResponse(total, pagination) };
  }

  /**
   * Get an active series as a user sees it: its path with each entry flagged as one the user can open or not, the
   * direct subseries they can open, and the submissions filed in it that they can open.
   *
   * Being on the series' team opens neither its subseries nor its submissions: each is listed only when the user is on
   * its own team. The user's access to the series itself is decided by the caller.
   *
   * @param {number} seriesId - The series to get.
   * @param {number} systemUserId - The user the series is shown to.
   * @return {Promise<AccessibleSeriesWithContents>} The series, its subseries and its submissions.
   * @throws {ApiNotFoundError} If the series does not exist or has ended.
   * @memberof SeriesService
   */
  async getAccessibleSeries(seriesId: number, systemUserId: number): Promise<AccessibleSeriesWithContents> {
    const series = await this.seriesRepository.findSeriesWithAccessiblePath(seriesId, systemUserId);

    if (!series) {
      throw new ApiNotFoundError('Series not found');
    }

    const [subseries, submissions] = await Promise.all([
      this.seriesRepository.getAccessibleSubseries(seriesId, systemUserId),
      this.seriesRepository.getAccessibleSeriesSubmissions(seriesId, systemUserId)
    ]);

    return { series, subseries, submissions };
  }

  /**
   * Get a public series with its path and its public direct subseries.
   *
   * A series that does not exist, one that has ended and one that is not public all give the same error, so the answer
   * does not reveal that a private series exists.
   *
   * @param {number} seriesId - The series to get.
   * @return {Promise<PublicSeriesWithSubseries>} The series and its public subseries.
   * @throws {ApiNotFoundError} If the series does not exist, has ended or is not public.
   * @memberof SeriesService
   */
  async getPublicSeries(seriesId: number): Promise<PublicSeriesWithSubseries> {
    const series = await this.seriesRepository.findPublicSeries(seriesId);

    if (!series) {
      throw new ApiNotFoundError('Series not found');
    }

    const subseries = await this.seriesRepository.getPublicSubseries(seriesId);

    return { series, subseries };
  }

  /**
   * Find the public series path of the submission a feature belongs to: the series the submission is filed in and its
   * ancestors, the root first.
   *
   * @param {number} submissionFeatureId - The feature whose submission's series path is read.
   * @return {Promise<SeriesPathItem[] | null>} The path, or null when the submission is in no series, its series is not
   * public, or no feature has the id.
   * @memberof SeriesService
   */
  async findPublicSeriesPathBySubmissionFeatureId(submissionFeatureId: number): Promise<SeriesPathItem[] | null> {
    const row = await this.seriesRepository.findPublicSeriesPathBySubmissionFeatureId(submissionFeatureId);

    return row?.series_path ?? null;
  }
}
