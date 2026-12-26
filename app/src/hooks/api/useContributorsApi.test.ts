import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import {
  IContributorsResponse,
  IContributorSubmittersResponse,
  IMyContributorsResponse
} from 'interfaces/useContributorsApi.interface';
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

  it('listMyContributors reads the contributors the signed-in user is a member of', async () => {
    const { signal } = new AbortController();
    const response: IMyContributorsResponse = { contributors: [{ contributor_id: 3, client_id: 'SIMS' }] };
    mock.onGet('/api/contributor').reply(200, response);

    expect(await useContributorsApi(axios).listMyContributors({ signal })).toEqual(response);
    expect(mock.history.get[0].signal).toBe(signal);
  });

  it('listContributorSubmitters reads the members of the contributor it names', async () => {
    const { signal } = new AbortController();
    const response: IContributorSubmittersResponse = {
      submitters: [
        { user_guid: 'g1', user_identifier: 'aperson', identity_source: 'IDIR', display_name: 'Alpha Person' }
      ]
    };
    mock.onGet('/api/contributor/submitter', { params: { clientId: 'SIMS' } }).reply(200, response);

    expect(await useContributorsApi(axios).listContributorSubmitters('SIMS', { signal })).toEqual(response);
    expect(mock.history.get[0].signal).toBe(signal);
  });
});
