import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import {
  CreateDownloadRequest,
  CreateDownloadResponse,
  DownloadDetail,
  DownloadListResponse,
  DownloadVersion,
  DownloadVersionFeatureListResponse,
  DownloadVersionListResponse
} from 'interfaces/useDownloadApi.interface';
import { useDownloadApi } from './useDownloadApi';

describe('useDownloadApi', () => {
  let mock: MockAdapter;

  beforeEach(() => {
    mock = new MockAdapter(axios);
  });

  afterEach(() => {
    mock.restore();
  });

  describe('getDownloads', () => {
    it('should send GET to /api/download and return response', async () => {
      const mockResponse: DownloadListResponse = {
        downloads: [
          {
            download_id: 'abc-123',
            download_version_id: 'ver-abc-123',
            download_status: 'ready',
            name: 'Example download',
            description: 'Example download description',
            create_date: '2026-03-01T00:00:00Z',
            started_at: '2026-03-01T00:01:00Z',
            completed_at: '2026-03-01T00:02:00Z',
            downloaded_at: null,
            exports: []
          }
        ],
        pagination: { total: 1, current_page: 1, last_page: 1 }
      };

      mock.onGet('/api/download').reply(200, mockResponse);

      const result = await useDownloadApi(axios).getDownloads();

      expect(result).toEqual(mockResponse);
      expect(mock.history.get[0].url).toBe('/api/download');
    });

    it('should pass pagination params as query string', async () => {
      const mockResponse: DownloadListResponse = {
        downloads: [],
        pagination: { total: 0, current_page: 2, last_page: 3 }
      };

      mock.onGet('/api/download').reply(200, mockResponse);

      await useDownloadApi(axios).getDownloads({ page: 2, limit: 10 });

      expect(mock.history.get[0].params).toEqual({ page: 2, limit: 10 });
    });
  });

  describe('createSubmissionDownload', () => {
    it('POSTs to the submission download resource with no body and returns the response', async () => {
      const mockResponse: CreateDownloadResponse = {
        download_id: 'download-1',
        download_url: 'http://localhost/api/download/download-1'
      };
      mock.onPost('/api/submission/14/download').reply(201, mockResponse);

      const result = await useDownloadApi(axios).createSubmissionDownload(14);

      expect(result).toEqual(mockResponse);
      expect(mock.history.post[0].url).toBe('/api/submission/14/download');
      expect(mock.history.post[0].data).toBeUndefined();
    });
  });

  describe('createDownload', () => {
    it('should POST payload to /api/download and return response', async () => {
      const mockRequest: CreateDownloadRequest = {
        name: 'Moose download',
        description: 'Moose observations in the Skeena',
        expression: {
          type: 'expression',
          operator: 'AND',
          clauses: [
            {
              type: 'predicate',
              feature_property_id: 1,
              blueprint_feature_type_property_id: null,
              operator: 'Equals',
              value: 'moose'
            }
          ]
        }
      };
      const mockResponse: CreateDownloadResponse = {
        download_id: '550e8400-e29b-41d4-a716-446655440099',
        download_url: 'https://localhost/api/download/550e8400-e29b-41d4-a716-446655440099'
      };

      mock.onPost('/api/download').reply(201, mockResponse);

      const result = await useDownloadApi(axios).createDownload(mockRequest);

      expect(result).toEqual(mockResponse);
      expect(mock.history.post[0].url).toBe('/api/download');
      expect(JSON.parse(mock.history.post[0].data)).toEqual(mockRequest);
    });

    it('should propagate rejection on server error', async () => {
      const mockRequest: CreateDownloadRequest = {
        name: 'All surveys',
        expression: null
      };

      mock.onPost('/api/download').reply(400, { message: 'Validation failed' });

      await expect(useDownloadApi(axios).createDownload(mockRequest)).rejects.toThrow();
    });
  });

  describe('getDownload', () => {
    it('should send GET to /api/download/<id> and return response', async () => {
      const downloadId = '550e8400-e29b-41d4-a716-446655440099';
      const mockResponse: DownloadDetail = {
        download_id: downloadId,
        download_version_id: 'ver-abc-123',
        status: 'ready',
        name: 'Moose download',
        description: 'Moose observations in the Skeena',
        started_at: '2026-03-01T00:01:00Z',
        completed_at: '2026-03-01T00:02:00Z',
        downloaded_at: null
      };

      mock.onGet(`/api/download/${downloadId}`).reply(200, mockResponse);

      const result = await useDownloadApi(axios).getDownload(downloadId);

      expect(result).toEqual(mockResponse);
      expect(mock.history.get[0].url).toBe(`/api/download/${downloadId}`);
    });

    it('should propagate rejection on 404', async () => {
      const downloadId = '550e8400-e29b-41d4-a716-446655440099';

      mock.onGet(`/api/download/${downloadId}`).reply(404, { message: 'Not found' });

      await expect(useDownloadApi(axios).getDownload(downloadId)).rejects.toThrow();
    });
  });

  describe('listDownloadVersions', () => {
    it('should send GET to /api/download/<id>/version and return response', async () => {
      const downloadId = '550e8400-e29b-41d4-a716-446655440099';
      const mockResponse: DownloadVersionListResponse = {
        versions: [
          {
            download_version_id: 'ver-abc-123',
            download_id: downloadId,
            status: 'ready',
            decision: 'approved',
            feature_count: 42,
            started_at: '2026-03-01T00:01:00Z',
            completed_at: '2026-03-01T00:02:00Z',
            materialized_at: '2026-03-01T00:02:00Z',
            error_message: null,
            create_date: '2026-03-01T00:00:00Z'
          }
        ],
        pagination: { total: 1, current_page: 1, last_page: 1 }
      };

      mock.onGet(`/api/download/${downloadId}/version`).reply(200, mockResponse);

      const result = await useDownloadApi(axios).listDownloadVersions(downloadId, { page: 1, limit: 10 });

      expect(result).toEqual(mockResponse);
      expect(mock.history.get[0].url).toBe(`/api/download/${downloadId}/version`);
      expect(mock.history.get[0].params).toEqual({ page: 1, limit: 10 });
    });
  });

  describe('getDownloadVersion', () => {
    it('should send GET to the nested version resource and return it', async () => {
      const downloadId = '550e8400-e29b-41d4-a716-446655440099';
      const downloadVersionId = '660e8400-e29b-41d4-a716-446655440099';
      const mockResponse: DownloadVersion = {
        download_version_id: downloadVersionId,
        download_id: downloadId,
        status: 'ready',
        decision: 'approved',
        feature_count: 42,
        started_at: null,
        completed_at: null,
        materialized_at: null,
        error_message: null,
        create_date: '2026-03-01T00:00:00Z'
      };

      mock.onGet(`/api/download/${downloadId}/version/${downloadVersionId}`).reply(200, mockResponse);

      const result = await useDownloadApi(axios).getDownloadVersion(downloadId, downloadVersionId);

      expect(result).toEqual(mockResponse);
      expect(mock.history.get[0].url).toBe(`/api/download/${downloadId}/version/${downloadVersionId}`);
    });
  });

  describe('listDownloadVersionFeatures', () => {
    it('should send GET to the version features resource with only page and limit', async () => {
      const downloadId = '550e8400-e29b-41d4-a716-446655440099';
      const downloadVersionId = '660e8400-e29b-41d4-a716-446655440099';
      const mockResponse: DownloadVersionFeatureListResponse = {
        features: [
          {
            submission_feature_id: 7,
            uuid: '770e8400-e29b-41d4-a716-446655440099',
            submission_id: 3,
            feature_type_name: 'observation'
          }
        ],
        pagination: { total: 1, per_page: 10, current_page: 2, last_page: 1 }
      };

      mock.onGet(`/api/download/${downloadId}/version/${downloadVersionId}/features`).reply(200, mockResponse);

      const result = await useDownloadApi(axios).listDownloadVersionFeatures(downloadId, downloadVersionId, {
        page: 2,
        limit: 10
      });

      expect(result).toEqual(mockResponse);
      expect(mock.history.get[0].params).toEqual({ page: 2, limit: 10 });
    });
  });

  describe('updateDownloadVersionDecision', () => {
    it('should send PATCH with only the decision to the administrative decision resource', async () => {
      const downloadId = '550e8400-e29b-41d4-a716-446655440099';
      const downloadVersionId = '660e8400-e29b-41d4-a716-446655440099';
      const mockResponse = { download_version_id: downloadVersionId, decision: 'denied' };

      mock
        .onPatch(`/api/administrative/download/${downloadId}/version/${downloadVersionId}/decision`)
        .reply(200, mockResponse);

      const result = await useDownloadApi(axios).updateDownloadVersionDecision(downloadId, downloadVersionId, {
        decision: 'denied'
      });

      expect(result).toEqual(mockResponse);
      expect(JSON.parse(mock.history.patch[0].data)).toEqual({ decision: 'denied' });
    });
  });
});
