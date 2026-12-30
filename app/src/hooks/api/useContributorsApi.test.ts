import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { IContributorsResponse } from 'interfaces/useContributorsApi.interface';
import { useContributorsApi } from './useContributorsApi';

describe('useContributorsApi', () => {
  let mock: MockAdapter;

  beforeEach(() => {
    mock = new MockAdapter(axios);
  });

  afterEach(() => {
    mock.restore();
  });

  it('listContributors reads one page of contributors with its filters and the cancellation signal', async () => {
    const controller = new AbortController();
    const params = { keyword: 'sim', active_only: true, page: 1, limit: 10, sort: 'client_id', order: 'asc' } as const;
    const response: IContributorsResponse = {
      contributors: [{ contributor_id: 3, client_id: 'SIMS', description: null, record_end_date: null }],
      pagination: { total: 1, current_page: 1, last_page: 1, per_page: 10 }
    };
    mock.onGet('/api/administrative/contributors', { params }).reply(200, response);

    const result = await useContributorsApi(axios).listContributors(
      { keyword: 'sim', active_only: true },
      { page: 1, limit: 10, sort: 'client_id', order: 'asc' },
      { signal: controller.signal }
    );

    expect(result).toEqual(response);
    expect(mock.history.get[0].signal).toBe(controller.signal);
  });
});
