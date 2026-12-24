import { AxiosInstance, AxiosRequestConfig } from 'axios';
import {
  IContributor,
  IContributorCodeset,
  IContributorCodesetCodesResponse,
  IContributorCodesetsResponse,
  IContributorSystemUserOption,
  IContributorUser,
  IContributorInput,
  IContributorUserInput,
  IContributorFilters,
  IContributorUserFilters,
  IContributorsResponse,
  IContributorSubmittersResponse,
  IContributorUsersResponse,
  IMyContributorsResponse
} from 'interfaces/useContributorsApi.interface';
import { ApiPaginationRequestOptions, ApiPaginationResponseParams } from 'types/pagination';

/**
 * Administrative contributor and relationship API operations, and the reads of a user's own contributors.
 * @param axios - Authenticated API client.
 * @returns Resource operations.
 */
export const useContributorsApi = (axios: AxiosInstance) => {
  /**
   * List contributors.
   * @param filters - Domain filters.
   * @param pagination - Requested page.
   * @param options - Request cancellation.
   * @returns API result.
   */
  const listContributors = async (
    filters: IContributorFilters,
    pagination: ApiPaginationRequestOptions,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<IContributorsResponse> => {
    const { data } = await axios.get(`/api/administrative/contributors`, {
      params: { ...filters, ...pagination },
      ...options
    });
    return data;
  };
  /**
   * Get contributors.
   * @param id - Record identifier.
   * @returns API result.
   */
  const getContributor = async (id: number): Promise<IContributor> => {
    const { data } = await axios.get(`/api/administrative/contributors/${id}`);
    return data;
  };
  /**
   * Create contributors.
   * @param input - New fields.
   * @returns API result.
   */
  const createContributor = async (input: IContributorInput): Promise<IContributor> => {
    const { data } = await axios.post(`/api/administrative/contributors`, input);
    return data;
  };
  /**
   * Update contributors.
   * @param id - Record identifier.
   * @param input - Replacement editable fields.
   * @returns API result.
   */
  const updateContributor = async (id: number, input: IContributorInput): Promise<IContributor> => {
    const { data } = await axios.put(`/api/administrative/contributors/${id}`, input);
    return data;
  };
  /**
   * Delete contributors.
   * @param id - Record identifier.
   * @returns Completion.
   */
  const deleteContributor = async (id: number): Promise<void> => {
    await axios.delete(`/api/administrative/contributors/${id}`);
  };
  /**
   * List contributor-users.
   * @param filters - Domain filters.
   * @param pagination - Requested page.
   * @returns API result.
   */
  const listContributorUsers = async (
    filters: IContributorUserFilters,
    pagination: ApiPaginationRequestOptions
  ): Promise<IContributorUsersResponse> => {
    const { data } = await axios.get(`/api/administrative/contributor-users`, {
      params: { ...filters, ...pagination }
    });
    return data;
  };
  /**
   * Get contributor-users.
   * @param id - Record identifier.
   * @returns API result.
   */
  const getContributorUser = async (id: number): Promise<IContributorUser> => {
    const { data } = await axios.get(`/api/administrative/contributor-users/${id}`);
    return data;
  };
  /**
   * Create contributor-users.
   * @param input - New fields.
   * @returns API result.
   */
  const createContributorUser = async (input: IContributorUserInput): Promise<IContributorUser> => {
    const { data } = await axios.post(`/api/administrative/contributor-users`, input);
    return data;
  };
  /**
   * Delete contributor-users.
   * @param id - Record identifier.
   * @returns Completion.
   */
  const deleteContributorUser = async (id: number): Promise<void> => {
    await axios.delete(`/api/administrative/contributor-users/${id}`);
  };
  /**
   * List all identity sources for contributor user selection.
   * @param keyword - User label search.
   * @param pagination - Requested page.
   * @returns Bounded options and total metadata.
   */
  const listSystemUserOptions = async (
    keyword: string,
    pagination: ApiPaginationRequestOptions
  ): Promise<{ users: IContributorSystemUserOption[]; pagination: ApiPaginationResponseParams }> => {
    const { data } = await axios.get('/api/administrative/contributor-users/available-users', {
      params: { keyword, page: pagination.page, limit: pagination.limit }
    });
    return data;
  };
  /**
   * List a contributor's codesets, including ended codesets.
   * @param contributorId - Contributor that owns the codesets.
   * @param pagination - Requested page.
   * @returns Codesets and pagination metadata.
   */
  const listContributorCodesets = async (
    contributorId: number,
    pagination: ApiPaginationRequestOptions
  ): Promise<IContributorCodesetsResponse> => {
    const { data } = await axios.get(`/api/administrative/contributors/${contributorId}/codesets`, {
      params: pagination
    });
    return data;
  };
  /**
   * Get one of a contributor's codesets, including an ended codeset.
   * @param contributorId - Contributor that owns the codeset.
   * @param contributorCodesetId - Codeset identifier.
   * @returns The codeset.
   */
  const getContributorCodeset = async (
    contributorId: number,
    contributorCodesetId: number
  ): Promise<IContributorCodeset> => {
    const { data } = await axios.get(
      `/api/administrative/contributors/${contributorId}/codesets/${contributorCodesetId}`
    );
    return data;
  };
  /**
   * List the codes of one of a contributor's codesets, including ended codes.
   * @param contributorId - Contributor that owns the codeset.
   * @param contributorCodesetId - Codeset whose codes are listed.
   * @param pagination - Requested page.
   * @returns Codes and pagination metadata.
   */
  const listContributorCodesetCodes = async (
    contributorId: number,
    contributorCodesetId: number,
    pagination: ApiPaginationRequestOptions
  ): Promise<IContributorCodesetCodesResponse> => {
    const { data } = await axios.get(
      `/api/administrative/contributors/${contributorId}/codesets/${contributorCodesetId}/codes`,
      { params: pagination }
    );
    return data;
  };
  /**
   * List the contributors the signed-in user is a member of.
   * @param options - Request cancellation.
   * @returns The contributors, by client id.
   */
  const listMyContributors = async (options?: Pick<AxiosRequestConfig, 'signal'>): Promise<IMyContributorsResponse> => {
    const { data } = await axios.get<IMyContributorsResponse>('/api/contributor', options);
    return data;
  };
  /**
   * List the other members of a contributor who can be named as submitters.
   * @param clientId - Client id of a contributor the signed-in user is a member of.
   * @param options - Request cancellation.
   * @returns The members, by display name.
   */
  const listContributorSubmitters = async (
    clientId: string,
    options?: Pick<AxiosRequestConfig, 'signal'>
  ): Promise<IContributorSubmittersResponse> => {
    const { data } = await axios.get<IContributorSubmittersResponse>('/api/contributor/submitter', {
      params: { clientId },
      ...options
    });
    return data;
  };
  return {
    listSystemUserOptions,
    listContributors,
    getContributor,
    createContributor,
    updateContributor,
    deleteContributor,
    listContributorUsers,
    getContributorUser,
    createContributorUser,
    deleteContributorUser,
    listContributorCodesets,
    getContributorCodeset,
    listContributorCodesetCodes,
    listMyContributors,
    listContributorSubmitters
  };
};
