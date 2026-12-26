import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import {
  IAssignableSubmissionsResponse,
  ICreateAdminSeries,
  ICreateSeries,
  IPortalSeriesListResponse,
  IPortalSeriesResponse,
  IPublicSeriesResponse,
  ISeriesDetailResponse,
  ISeriesListResponse,
  ISeriesSearchResponse,
  ISeriesSubmissionListResponse,
  ISubmissionWithSeriesPath
} from 'interfaces/useSeriesApi.interface';
import { useSeriesApi } from './useSeriesApi';

describe('useSeriesApi', () => {
  let mock: MockAdapter;

  beforeEach(() => {
    mock = new MockAdapter(axios);
  });

  afterEach(() => {
    mock.restore();
  });

  it('getAdminSeriesList reads one page of root series with the name search', async () => {
    const params = { keyword: 'moo', page: 2, limit: 25, sort: 'contributor_name', order: 'desc' } as const;
    const response: ISeriesListResponse = {
      series: [
        {
          series_id: 7,
          name: 'Moose',
          description: null,
          contributor_id: 3,
          contributor_name: 'SIMS',
          subseries_count: 2,
          submission_count: 5
        }
      ],
      pagination: { total: 26, current_page: 2, last_page: 2, per_page: 25 }
    };
    mock.onGet('/api/administrative/series', { params }).reply(200, response);

    expect(await useSeriesApi(axios).getAdminSeriesList(params)).toEqual(response);
  });

  it('getAdminSeriesList passes the cancellation signal to the request', async () => {
    const controller = new AbortController();
    mock.onGet('/api/administrative/series').reply(200, { series: [], pagination: { total: 0 } });

    await useSeriesApi(axios).getAdminSeriesList({ page: 1, limit: 10 }, { signal: controller.signal });

    expect(mock.history.get[0].signal).toBe(controller.signal);
  });

  it('createAdminSeries posts the new series and returns the created series', async () => {
    const series: ICreateAdminSeries = { contributorId: 3, name: 'Moose', description: null, parentSeriesId: null };
    const response: ISeriesDetailResponse = {
      series: {
        series_id: 7,
        parent_series_id: null,
        contributor_id: 3,
        contributor_name: 'SIMS',
        name: 'Moose',
        description: null,
        depth: 1,
        can_have_subseries: true,
        path: [{ series_id: 7, name: 'Moose' }]
      }
    };
    mock.onPost('/api/administrative/series', series).reply(201, response);

    expect(await useSeriesApi(axios).createAdminSeries(series)).toEqual(response);
  });

  it('getAdminSeries reads one series', async () => {
    const response: ISeriesDetailResponse = {
      series: {
        series_id: 3,
        parent_series_id: 2,
        contributor_id: 4,
        contributor_name: 'SIMS',
        name: '2025',
        description: null,
        depth: 2,
        can_have_subseries: true,
        path: [
          { series_id: 2, name: 'Moose' },
          { series_id: 3, name: '2025' }
        ]
      }
    };
    mock.onGet('/api/administrative/series/3').reply(200, response);

    expect(await useSeriesApi(axios).getAdminSeries(3)).toEqual(response);
  });

  it("getAdminSubseriesList reads one page of a series' subseries with the name search", async () => {
    const params = { keyword: 'cal', page: 2, limit: 25, sort: 'name', order: 'asc' } as const;
    const response: ISeriesListResponse = {
      series: [
        {
          series_id: 9,
          name: 'Calving',
          description: null,
          contributor_id: 4,
          contributor_name: 'SIMS',
          subseries_count: 0,
          submission_count: 1
        }
      ],
      pagination: { total: 26, current_page: 2, last_page: 2, per_page: 25 }
    };
    mock.onGet('/api/administrative/series/3/subseries', { params }).reply(200, response);

    expect(await useSeriesApi(axios).getAdminSubseriesList(3, params)).toEqual(response);
  });

  it("getAdminSeriesSubmissions reads one page of a series' submissions", async () => {
    const params = { page: 1, limit: 10, sort: 'submitted_timestamp', order: 'desc' } as const;
    const response: ISeriesSubmissionListResponse = {
      submissions: [
        { submission_id: 12, name: 'Moose 2025', submitted_timestamp: '2026-10-01T00:00:00.000Z', upload_count: 2 }
      ],
      pagination: { total: 1, current_page: 1, last_page: 1, per_page: 10 }
    };
    mock.onGet('/api/administrative/series/3/submission', { params }).reply(200, response);

    expect(await useSeriesApi(axios).getAdminSeriesSubmissions(3, params)).toEqual(response);
  });

  it('searchAssignableSubmissions posts the keyword', async () => {
    const response: IAssignableSubmissionsResponse = {
      submissions: [
        { submission_id: 12, name: 'Moose 2025', series_id: 8, series_path: [{ series_id: 8, name: 'Wolf Survey' }] }
      ]
    };
    mock.onPost('/api/administrative/series/3/submission/search', { keyword: 'moose' }).reply(200, response);

    expect(await useSeriesApi(axios).searchAssignableSubmissions(3, 'moose')).toEqual(response);
  });

  it('searchSeries posts the contributor and the keyword', async () => {
    const response: ISeriesSearchResponse = {
      series: [
        {
          series_id: 8,
          name: '2025',
          path: [
            { series_id: 7, name: 'Moose Monitoring' },
            { series_id: 8, name: '2025' }
          ]
        }
      ]
    };
    const search = { clientId: 'sims-svc-4464', keyword: 'moose' };
    mock.onPost('/api/series/search', search).reply(200, response);

    expect(await useSeriesApi(axios).searchSeries(search)).toEqual(response);
  });

  it('getAdminSubmissionSeries reads the series of one submission', async () => {
    const response: ISubmissionWithSeriesPath = {
      submission_id: 7,
      name: 'Moose 2025',
      series_id: 8,
      series_path: [{ series_id: 8, name: 'Moose Monitoring' }]
    };
    mock.onGet('/api/administrative/submission/7/series').reply(200, response);

    expect(await useSeriesApi(axios).getAdminSubmissionSeries(7)).toEqual(response);
  });

  it("getSeriesList reads one page of the signed-in user's series with the path search", async () => {
    const params = { keyword: 'moose', page: 2, limit: 10, sort: 'create_date', order: 'desc' } as const;
    const response: IPortalSeriesListResponse = {
      series: [
        {
          series_id: 8,
          name: '2025',
          contributor_name: 'SIMS',
          create_date: '2026-10-01',
          path: [
            { series_id: 7, name: 'Moose Monitoring' },
            { series_id: 8, name: '2025' }
          ]
        }
      ],
      pagination: { total: 11, current_page: 2, last_page: 2, per_page: 10 }
    };
    mock.onGet('/api/series', { params }).reply(200, response);

    expect(await useSeriesApi(axios).getSeriesList(params)).toEqual(response);
  });

  it('getSeries reads one series as its Portal page shows it', async () => {
    const response: IPortalSeriesResponse = {
      series: {
        series_id: 7,
        contributor_id: 3,
        contributor_name: 'SIMS',
        name: 'Moose Monitoring',
        description: null,
        depth: 1,
        can_have_subseries: true,
        path: [{ series_id: 7, name: 'Moose Monitoring', is_accessible: true }]
      },
      subseries: [{ series_id: 8, name: '2025', description: 'Second year' }],
      submissions: [
        { submission_id: 12, name: 'Moose 2025', submitted_timestamp: '2026-10-01T00:00:00.000Z', upload_count: 2 }
      ]
    };
    mock.onGet('/api/series/7').reply(200, response);

    expect(await useSeriesApi(axios).getSeries(7)).toEqual(response);
  });

  it('createSeries posts the contributor, the fields, the parent and the submitters', async () => {
    const series: ICreateSeries = {
      clientId: 'SIMS',
      name: '2025',
      description: null,
      parentSeriesId: 7,
      submitters: [{ guid: 'g1', identifier: 'aperson', identitySource: 'IDIR' }]
    };
    const response: ISeriesDetailResponse = {
      series: {
        series_id: 8,
        parent_series_id: 7,
        contributor_id: 3,
        contributor_name: 'SIMS',
        name: '2025',
        description: null,
        depth: 2,
        can_have_subseries: true,
        path: [
          { series_id: 7, name: 'Moose Monitoring' },
          { series_id: 8, name: '2025' }
        ]
      }
    };
    mock.onPost('/api/series').reply(201, response);

    expect(await useSeriesApi(axios).createSeries(series)).toEqual(response);
    expect(mock.history.post.map((request) => JSON.parse(request.data))).toEqual([series]);
  });

  it('getPublicSeries reads one public series with its public subseries', async () => {
    const response: IPublicSeriesResponse = {
      series: {
        series_id: 11,
        name: '2025',
        description: null,
        path: [
          { series_id: 4, name: 'Moose Monitoring' },
          { series_id: 11, name: '2025' }
        ]
      },
      subseries: [{ series_id: 12, name: 'Spring', description: 'Spring flights' }]
    };
    mock.onGet('/api/series/11/public').reply(200, response);

    expect(await useSeriesApi(axios).getPublicSeries(11)).toEqual(response);
  });

  it('passes the cancellation signal to each read of series data', async () => {
    const { signal } = new AbortController();
    const page = { page: 1, limit: 10 };
    mock.onAny().reply(200, {});
    const api = useSeriesApi(axios);

    await api.getAdminSeries(3, { signal });
    await api.getAdminSubseriesList(3, page, { signal });
    await api.getAdminSeriesSubmissions(3, page, { signal });
    await api.searchAssignableSubmissions(3, '', { signal });
    await api.searchSeries({ keyword: '' }, { signal });
    await api.getAdminSubmissionSeries(7, { signal });
    await api.getSeriesList(page, { signal });
    await api.getSeries(7, { signal });
    await api.getPublicSeries(7, { signal });

    const requests = [...mock.history.get, ...mock.history.post];
    expect(requests).toHaveLength(9);
    expect(requests.every((request) => request.signal === signal)).toBe(true);
  });

  it.each([
    ['the series to file the submission in', 3],
    ['null to take the submission out of its series', null]
  ])('updateSubmissionSeries puts %s', async (_description, seriesId) => {
    mock.onPut('/api/administrative/submission/12/series').reply(204);

    expect(await useSeriesApi(axios).updateSubmissionSeries(12, seriesId)).toBeUndefined();

    expect(mock.history.put.map((request) => JSON.parse(request.data))).toEqual([{ seriesId }]);
  });

  it('updateSubmissionSeries names the series the submission was last seen in when one is given', async () => {
    mock.onPut('/api/administrative/submission/12/series').reply(204);

    expect(await useSeriesApi(axios).updateSubmissionSeries(12, null, 3)).toBeUndefined();

    expect(mock.history.put.map((request) => JSON.parse(request.data))).toEqual([{ seriesId: null, fromSeriesId: 3 }]);
  });
});
