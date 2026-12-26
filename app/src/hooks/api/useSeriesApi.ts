import { AxiosInstance, AxiosRequestConfig } from 'axios';
import {
  ICreateAdminSeries,
  ISeriesDetailResponse,
  ISeriesListParams,
  ISeriesListResponse
} from 'interfaces/useSeriesApi.interface';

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

  return { getAdminSeriesList, createAdminSeries };
};
