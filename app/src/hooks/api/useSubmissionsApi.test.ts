import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { SECURITY_APPLIED_STATUS } from 'interfaces/useArtifactApi.interface';
import { IGetSubmissionsForUserResponse, SubmissionSummary } from 'interfaces/useSubmissionsApi.interface';
import useSubmissionsApi from './useSubmissionsApi';

describe('useSubmissionApi', () => {
  let mock: MockAdapter;

  beforeEach(() => {
    mock = new MockAdapter(axios);
  });

  afterEach(() => {
    mock.restore();
  });

  describe('listAdminSubmissionUploads', () => {
    it('sends pagination to the submission-scoped admin endpoint', async () => {
      const response = { uploads: [], pagination: { total: 0, current_page: 2, last_page: 1, per_page: 10 } };
      mock.onGet('api/administrative/submission/17/upload').reply(200, response);
      const pagination = { page: 2, limit: 10, sort: 'create_date', order: 'desc' as const };
      const signal = new AbortController().signal;
      const result = await useSubmissionsApi(axios).listAdminSubmissionUploads(17, pagination, { signal });
      expect(result).toEqual(response);
      expect(mock.history.get[0].params).toEqual(pagination);
      expect(mock.history.get[0].signal).toBe(signal);
    });
  });

  describe('getAdminSubmissionList', () => {
    it('sends the search and pagination to the admin submission list endpoint', async () => {
      const response = { submissions: [], pagination: { total: 0, current_page: 2, last_page: 1, per_page: 10 } };
      mock.onGet('api/administrative/submission').reply(200, response);
      const pagination = { page: 2, limit: 10, sort: 'name', order: 'asc' as const };
      const signal = new AbortController().signal;
      const result = await useSubmissionsApi(axios).getAdminSubmissionList({ search: 'moose' }, pagination, {
        signal
      });
      expect(result).toEqual(response);
      expect(mock.history.get[0].params).toEqual({ search: 'moose', ...pagination });
      expect(mock.history.get[0].signal).toBe(signal);
    });
  });

  describe('getAdminSubmissionUploadList', () => {
    it('sends the search and pagination to the admin list of every upload', async () => {
      const response = { uploads: [], pagination: { total: 0, current_page: 2, last_page: 1, per_page: 10 } };
      mock.onGet('api/administrative/submission/upload').reply(200, response);
      const pagination = { page: 2, limit: 10, sort: 'create_date', order: 'desc' as const };
      const signal = new AbortController().signal;
      const result = await useSubmissionsApi(axios).getAdminSubmissionUploadList({ search: 'moose' }, pagination, {
        signal
      });
      expect(result).toEqual(response);
      expect(mock.history.get[0].params).toEqual({ search: 'moose', ...pagination });
      expect(mock.history.get[0].signal).toBe(signal);
    });
  });

  describe('submission uploads', () => {
    const pagination = { total: 0, current_page: 1, last_page: 1, per_page: 10 };

    it("lists a submission's uploads through the team endpoint", async () => {
      mock.onGet('api/submission/uuid-1/upload').reply(200, { uploads: [], pagination });

      const result = await useSubmissionsApi(axios).listSubmissionUploads('uuid-1', { page: 1, limit: 10 });

      expect(result).toEqual({ uploads: [], pagination });
      expect(mock.history.get[0].params).toEqual({ page: 1, limit: 10 });
    });

    it("reads one of a submission's uploads through the team endpoint", async () => {
      const upload = {
        submission_upload_id: 'upload-1',
        status: 'indexed',
        decision: 'pending',
        create_date: '2026-11-27'
      };
      mock.onGet('api/submission/uuid-1/upload/upload-1').reply(200, upload);

      const result = await useSubmissionsApi(axios).getSubmissionUpload('uuid-1', 'upload-1');

      expect(result).toEqual(upload);
    });

    it("lists an upload's features through the submission's endpoint", async () => {
      mock.onGet('api/submission/7/upload/upload-1/feature').reply(200, { features: [], pagination });

      const result = await useSubmissionsApi(axios).getSubmissionUploadFeatures(
        7,
        'upload-1',
        { feature_type: 'survey' },
        { limit: 10, cursor: 'next-cursor' }
      );

      expect(result).toEqual({ features: [], pagination });
      expect(mock.history.get[0].params).toEqual({ feature_type: 'survey', limit: 10, cursor: 'next-cursor' });
    });

    it("lists an upload's feature types through the submission's endpoint", async () => {
      const response = { feature_types: [{ feature_type_name: 'survey', count: 1 }] };
      mock.onGet('api/submission/7/upload/upload-1/feature-type').reply(200, response);

      expect(await useSubmissionsApi(axios).getSubmissionUploadFeatureTypes(7, 'upload-1')).toEqual(response);
    });
  });

  describe('getSubmissionFeatures', () => {
    it('uses the user-scoped submission-feature endpoint', async () => {
      const mockResponse = {
        features: [],
        pagination: { total: 0, current_page: 1, last_page: 1, per_page: 10 }
      };

      mock.onGet('/api/submission/1/feature').reply(200, mockResponse);

      const result = await useSubmissionsApi(axios).getSubmissionFeatures(
        1,
        { feature_type: 'survey' },
        { limit: 10, cursor: 'next-cursor' }
      );

      expect(result).toEqual(mockResponse);
      expect(mock.history.get[0].params).toEqual({ feature_type: 'survey', limit: 10, cursor: 'next-cursor' });
    });

    it("lists the submission's feature types", async () => {
      const response = { feature_types: [{ feature_type_name: 'survey', count: 1 }] };
      mock.onGet('/api/submission/1/feature-type').reply(200, response);

      expect(await useSubmissionsApi(axios).getSubmissionFeatureTypes(1)).toEqual(response);
    });
  });

  describe('getSubmissionsForUser', () => {
    it('should return submissions for the current user', async () => {
      const mockSubmissions: SubmissionSummary[] = [
        {
          submission_id: 1,
          uuid: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
          publish_timestamp: null,
          submitted_timestamp: '2025-01-15T12:00:00.000Z',
          system_user_id: 42,
          contributor_id: 10,
          name: 'Test submission',
          description: 'A description',
          comment: '',
          create_user: 10,
          update_user: null,
          security: SECURITY_APPLIED_STATUS.PENDING,
          regions: ['Region A']
        }
      ];

      const mockResponse: IGetSubmissionsForUserResponse = {
        submissions: mockSubmissions,
        pagination: {
          total: 1,
          current_page: 1,
          last_page: 1,
          per_page: 10,
          sort: 'submitted_timestamp',
          order: 'desc'
        }
      };

      mock.onGet('api/submission').reply(200, mockResponse);

      const result = await useSubmissionsApi(axios).getSubmissionsForUser();

      expect(result).toEqual(mockResponse);
    });

    it('should return an empty array when the user has no submissions', async () => {
      const mockResponse: IGetSubmissionsForUserResponse = {
        submissions: [],
        pagination: {
          total: 0,
          current_page: 1,
          last_page: 1,
          per_page: 10
        }
      };

      mock.onGet('api/submission').reply(200, mockResponse);

      const result = await useSubmissionsApi(axios).getSubmissionsForUser();

      expect(result).toEqual(mockResponse);
    });
  });
});
