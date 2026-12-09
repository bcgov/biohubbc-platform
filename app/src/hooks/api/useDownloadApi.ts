import { AxiosInstance, AxiosRequestConfig } from 'axios';
import {
  CreateDownloadRequest,
  CreateDownloadResponse,
  DownloadDetail,
  DownloadListResponse,
  DownloadVersion,
  DownloadVersionDecisionResponse,
  DownloadVersionFeatureListResponse,
  DownloadVersionListResponse,
  UpdateDownloadVersionDecisionRequest
} from 'interfaces/useDownloadApi.interface';
import { ApiPaginationRequestOptions } from 'types/pagination';

/**
 * Returns API methods for download management.
 *
 * @param {AxiosInstance} axios
 * @return {*} object whose properties are supported api methods.
 */
export const useDownloadApi = (axios: AxiosInstance) => {
  /**
   * Get paginated downloads accessible to the current user.
   *
   * @param {ApiPaginationRequestOptions} [pagination] - Optional pagination params (page, limit, sort, order).
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] - Request cancellation.
   * @return {Promise<DownloadListResponse>}
   */
  const getDownloads = async (
    pagination?: ApiPaginationRequestOptions,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<DownloadListResponse> => {
    const { data } = await axios.get<DownloadListResponse>('/api/download', { params: pagination, ...options });
    return data;
  };

  /**
   * Create a new download job for the supplied search expression.
   *
   * @param {CreateDownloadRequest} payload
   * @return {Promise<CreateDownloadResponse>}
   */
  const createDownload = async (payload: CreateDownloadRequest): Promise<CreateDownloadResponse> => {
    const { data } = await axios.post<CreateDownloadResponse>('/api/download', payload);
    return data;
  };

  /**
   * Create a download of every feature in one submission, named after the submission.
   *
   * @param {number} submissionId - Submission to download.
   * @return {Promise<CreateDownloadResponse>} The new download's id and status URL.
   */
  const createSubmissionDownload = async (submissionId: number): Promise<CreateDownloadResponse> => {
    const { data } = await axios.post<CreateDownloadResponse>(`/api/submission/${submissionId}/download`);
    return data;
  };

  /**
   * Get the detail record for a single download by id. Powers the public
   * download page — status, header name, description, and lifecycle timestamps.
   *
   * @param {string} downloadId
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request options, such as an abort signal.
   * @return {Promise<DownloadDetail>}
   */
  const getDownload = async (
    downloadId: string,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<DownloadDetail> => {
    const { data } = await axios.get<DownloadDetail>(`/api/download/${downloadId}`, options);
    return data;
  };

  /**
   * Get paginated versions for a download.
   *
   * @param {string} downloadId
   * @param {ApiPaginationRequestOptions} [pagination]
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request cancellation.
   * @return {Promise<DownloadVersionListResponse>}
   */
  const listDownloadVersions = async (
    downloadId: string,
    pagination?: ApiPaginationRequestOptions,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<DownloadVersionListResponse> => {
    const { data } = await axios.get<DownloadVersionListResponse>(`/api/download/${downloadId}/version`, {
      params: pagination,
      ...options
    });
    return data;
  };

  /**
   * Get a single version belonging to a download.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {string} downloadVersionId - The download version ID.
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request options, such as an abort signal.
   * @return {Promise<DownloadVersion>} The requested download version.
   */
  const getDownloadVersion = async (
    downloadId: string,
    downloadVersionId: string,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<DownloadVersion> => {
    const { data } = await axios.get<DownloadVersion>(
      `/api/download/${downloadId}/version/${downloadVersionId}`,
      options
    );
    return data;
  };

  /**
   * Lists one page of the features a download version was built with, in ascending
   * `submission_feature_id`. The order is fixed: only `page` and `limit` are sent.
   *
   * Backend returns 409 when the version is not ready, or was built before its feature list was
   * recorded.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {string} downloadVersionId - The download version ID.
   * @param {Pick<ApiPaginationRequestOptions, 'page' | 'limit'>} pagination - The page and page size.
   * @param {Pick<AxiosRequestConfig, 'signal'>} [options] Request cancellation.
   * @return {Promise<DownloadVersionFeatureListResponse>} The page of features and its pagination.
   */
  const listDownloadVersionFeatures = async (
    downloadId: string,
    downloadVersionId: string,
    pagination: Pick<ApiPaginationRequestOptions, 'page' | 'limit'>,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<DownloadVersionFeatureListResponse> => {
    const { data } = await axios.get<DownloadVersionFeatureListResponse>(
      `/api/download/${downloadId}/version/${downloadVersionId}/features`,
      { params: { page: pagination.page, limit: pagination.limit }, ...options }
    );
    return data;
  };

  /**
   * Set the review decision of a download version. System administrators only.
   *
   * @param {string} downloadId - The parent download ID.
   * @param {string} downloadVersionId - The download version ID.
   * @param {UpdateDownloadVersionDecisionRequest} payload - The decision to store.
   * @return {Promise<DownloadVersionDecisionResponse>} The version and the decision it now holds.
   */
  const updateDownloadVersionDecision = async (
    downloadId: string,
    downloadVersionId: string,
    payload: UpdateDownloadVersionDecisionRequest
  ): Promise<DownloadVersionDecisionResponse> => {
    const { data } = await axios.patch<DownloadVersionDecisionResponse>(
      `/api/administrative/download/${downloadId}/version/${downloadVersionId}/decision`,
      payload
    );

    return data;
  };

  return {
    getDownloads,
    createDownload,
    createSubmissionDownload,
    getDownload,
    listDownloadVersions,
    getDownloadVersion,
    listDownloadVersionFeatures,
    updateDownloadVersionDecision
  };
};
