import { seriesQueryKeys } from './series-query-keys';

describe('seriesQueryKeys', () => {
  const params = { keyword: 'moo', page: 2, limit: 25, sort: 'name', order: 'asc' } as const;

  it('nests each administrative list key under the prefixes that name wider sets of series queries', () => {
    expect(seriesQueryKeys.all()).toEqual(['series']);
    expect(seriesQueryKeys.adminLists()).toEqual(['series', 'admin', 'list']);
    expect(seriesQueryKeys.adminListScope(null)).toEqual(['series', 'admin', 'list', { parentSeriesId: null }]);
    expect(seriesQueryKeys.adminList(null, params)).toEqual([
      'series',
      'admin',
      'list',
      { parentSeriesId: null },
      params
    ]);
  });

  it('keys the subseries of a series apart from the root series', () => {
    expect(seriesQueryKeys.adminListScope(7)).toEqual(['series', 'admin', 'list', { parentSeriesId: 7 }]);
    expect(seriesQueryKeys.adminList(7, params)).toEqual(['series', 'admin', 'list', { parentSeriesId: 7 }, params]);
  });

  it('keys the detail and the submissions of a series by the series', () => {
    const pagination = { page: 1, limit: 10, sort: 'name', order: 'asc' } as const;

    expect(seriesQueryKeys.adminDetail(3)).toEqual(['series', 'admin', 'detail', 3]);
    expect(seriesQueryKeys.adminSubmissionsAll(3)).toEqual(['series', 'admin', 'submissions', 3]);
    expect(seriesQueryKeys.adminSubmissions(3, pagination)).toEqual(['series', 'admin', 'submissions', 3, pagination]);
  });

  it('keys a search for submissions to file by the series and the keyword', () => {
    expect(seriesQueryKeys.assignableSubmissions(3, 'moose')).toEqual([
      'series',
      'admin',
      'assignable-submissions',
      3,
      { keyword: 'moose' }
    ]);
  });

  it('keys a search of series to pick by the contributor and the keyword', () => {
    expect(seriesQueryKeys.options('sims', 'moose')).toEqual([
      'series',
      'options',
      { clientId: 'sims', keyword: 'moose' }
    ]);
  });

  it('keys the series of a submission by the submission', () => {
    expect(seriesQueryKeys.submissionSeries(7)).toEqual(['series', 'submission', 7]);
  });

  it("nests each page of the user's series list under the lists prefix, and keys a series' Portal page by the series", () => {
    expect(seriesQueryKeys.userLists()).toEqual(['series', 'user', 'list']);
    expect(seriesQueryKeys.userList(params)).toEqual(['series', 'user', 'list', params]);
    expect(seriesQueryKeys.userDetail(7)).toEqual(['series', 'user', 'detail', 7]);
  });

  it('keys the public page of a series by the series, apart from its Portal and administrative pages', () => {
    expect(seriesQueryKeys.publicDetail(7)).toEqual(['series', 'public', 7]);
  });
});
