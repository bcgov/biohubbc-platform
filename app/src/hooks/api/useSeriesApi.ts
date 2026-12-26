import { AxiosInstance, AxiosRequestConfig } from 'axios';
import {
  IAssignableSubmissionsResponse,
  ICreateAdminSeries,
  ISeriesDetailResponse,
  ISeriesListParams,
  ISeriesListResponse,
  ISeriesSubmissionListResponse
} from 'interfaces/useSeriesApi.interface';
import { ApiPaginationRequestOptions } from 'types/pagination';

/**
 * Returns the supported series api methods.
 *
 * @param {AxiosInstance} axios Authenticated API client.
 * @return {*} The series api methods.
 */
export const useSeriesApi = (axios: AxiosInstance) => {
  /**
   * Get one page of the root series of every contributor, optionally filtered by a name search.
   *
   * @param {ISeriesListParams} params Name search, page and sort.
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request cancellation.
   * @return {*} {Promise<ISeriesListResponse>} The page of series with server pagination totals.
   */
  const getAdminSeriesList = async (
    params: ISeriesListParams,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<ISeriesListResponse> => {
    const { data } = await axios.get<ISeriesListResponse>('/api/administrative/series', { params, ...options });
    return data;
  };

  /**
   * Create a series for a contributor: a root series, or a subseries of the given parent.
   *
   * @param {ICreateAdminSeries} series The contributor, name, description and parent of the new series.
   * @return {*} {Promise<ISeriesDetailResponse>} The created series.
   */
  const createAdminSeries = async (series: ICreateAdminSeries): Promise<ISeriesDetailResponse> => {
    const { data } = await axios.post<ISeriesDetailResponse>('/api/administrative/series', series);
    return data;
  };

  /**
   * Get one series with its contributor, its depth and its path from the root series down.
   *
   * @param {number} seriesId The series.
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request cancellation.
   * @return {*} {Promise<ISeriesDetailResponse>} The series.
   */
  const getAdminSeries = async (
    seriesId: number,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<ISeriesDetailResponse> => {
    const { data } = await axios.get<ISeriesDetailResponse>(`/api/administrative/series/${seriesId}`, options);
    return data;
  };

  /**
   * Get one page of the series directly under a series, optionally filtered by a name search.
   *
   * @param {number} seriesId The parent series.
   * @param {ISeriesListParams} params Name search, page and sort.
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request cancellation.
   * @return {*} {Promise<ISeriesListResponse>} The page of subseries with server pagination totals.
   */
  const getAdminSubseriesList = async (
    seriesId: number,
    params: ISeriesListParams,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<ISeriesListResponse> => {
    const { data } = await axios.get<ISeriesListResponse>(`/api/administrative/series/${seriesId}/subseries`, {
      params,
      ...options
    });
    return data;
  };

  /**
   * Get one page of the submissions filed directly in a series.
   *
   * @param {number} seriesId The series.
   * @param {ApiPaginationRequestOptions} pagination Page and sort.
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request cancellation.
   * @return {*} {Promise<ISeriesSubmissionListResponse>} The page of submissions with server pagination totals.
   */
  const getAdminSeriesSubmissions = async (
    seriesId: number,
    pagination: ApiPaginationRequestOptions,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<ISeriesSubmissionListResponse> => {
    const { data } = await axios.get<ISeriesSubmissionListResponse>(
      `/api/administrative/series/${seriesId}/submission`,
      { params: pagination, ...options }
    );
    return data;
  };

  /**
   * Search the submissions that can be filed in a series: those of the series' contributor that are not already in it.
   *
   * @param {number} seriesId The series to file a submission in.
   * @param {string} keyword Text a submission's id or name must contain; empty to match every submission.
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request cancellation.
   * @return {*} {Promise<IAssignableSubmissionsResponse>} The first matching submissions, each with its current series.
   */
  const searchAssignableSubmissions = async (
    seriesId: number,
    keyword: string,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<IAssignableSubmissionsResponse> => {
    const { data } = await axios.post<IAssignableSubmissionsResponse>(
      `/api/administrative/series/${seriesId}/submission/search`,
      { keyword },
      options
    );
    return data;
  };

  /**
   * File a submission in a series, moving it out of any other, or take it out of its series.
   *
   * @param {number} submissionId The submission.
   * @param {number | null} seriesId The series to file it in; null to leave it in no series.
   * @param {number} [fromSeriesId] The series the submission was last seen in. When given, a submission that has since
   * been moved to another series is left there and the request fails.
   * @return {*} {Promise<void>} Resolves once the change is saved.
   */
  const updateSubmissionSeries = async (
    submissionId: number,
    seriesId: number | null,
    fromSeriesId?: number
  ): Promise<void> => {
    await axios.put(`/api/administrative/submission/${submissionId}/series`, { seriesId, fromSeriesId });
  };

  return {
    getAdminSeriesList,
    createAdminSeries,
    getAdminSeries,
    getAdminSubseriesList,
    getAdminSeriesSubmissions,
    searchAssignableSubmissions,
    updateSubmissionSeries
  };
};
