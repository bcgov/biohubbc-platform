import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { ICreateAdminSeries, ISeriesDetailResponse, ISeriesListResponse } from 'interfaces/useSeriesApi.interface';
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
});
