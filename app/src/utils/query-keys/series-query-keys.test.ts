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
});
