import { buildAdminSeriesPath, buildPortalSeriesPath } from './routes';
import { buildSeriesBreadcrumbItems, buildSeriesSubmitters, formatSeriesPath } from './series';

describe('formatSeriesPath', () => {
  it('joins the names from the root series down with the series path separator', () => {
    const path = [
      { series_id: 1, name: 'Moose Monitoring' },
      { series_id: 2, name: '2025' }
    ];

    expect(formatSeriesPath(path)).toBe('Moose Monitoring / 2025');
  });

  it('returns the name alone for a root series', () => {
    expect(formatSeriesPath([{ series_id: 1, name: 'Moose Monitoring' }])).toBe('Moose Monitoring');
  });

  it('returns an empty string for an empty path', () => {
    expect(formatSeriesPath([])).toBe('');
  });
});

describe('buildSeriesBreadcrumbItems', () => {
  it('builds one linked crumb per path entry, root series first', () => {
    const path = [
      { series_id: 1, name: 'Moose' },
      { series_id: 2, name: '2025' }
    ];

    expect(buildSeriesBreadcrumbItems(path, buildAdminSeriesPath)).toStrictEqual([
      { key: 'series-1', label: 'Moose', to: '/admin/series/1' },
      { key: 'series-2', label: '2025', to: '/admin/series/2' }
    ]);
  });

  it('builds a crumb without a destination for an entry that is not linked', () => {
    const path = [
      { series_id: 1, name: 'Moose', is_accessible: false },
      { series_id: 2, name: '2025', is_accessible: true }
    ];

    expect(buildSeriesBreadcrumbItems(path, buildPortalSeriesPath, (item) => item.is_accessible)).toStrictEqual([
      { key: 'series-1', label: 'Moose', to: undefined },
      { key: 'series-2', label: '2025', to: '/portal/series/2' }
    ]);
  });

  it('builds an empty list for an empty path', () => {
    expect(buildSeriesBreadcrumbItems([], buildAdminSeriesPath)).toEqual([]);
  });
});

describe('buildSeriesSubmitters', () => {
  const members = [
    { user_guid: 'g1', user_identifier: 'user1', identity_source: 'IDIR', display_name: 'One' },
    { user_guid: 'g2', user_identifier: 'user2', identity_source: 'BCEIDBASIC', display_name: null },
    { user_guid: 'g3', user_identifier: 'user3', identity_source: 'BCEIDBUSINESS', display_name: 'Three' }
  ];

  it('builds a submitter from each picked member, in the order picked', () => {
    expect(buildSeriesSubmitters(['g2', 'g1'], members)).toEqual([
      { guid: 'g2', identifier: 'user2', identitySource: 'BCEIDBASIC' },
      { guid: 'g1', identifier: 'user1', identitySource: 'IDIR' }
    ]);
  });

  it('builds submitters only from guids that are among the members offered', () => {
    expect(buildSeriesSubmitters(['g1', 'gone'], members)).toEqual([
      { guid: 'g1', identifier: 'user1', identitySource: 'IDIR' }
    ]);
  });

  it('builds an empty list when nobody was picked', () => {
    expect(buildSeriesSubmitters([], members)).toEqual([]);
  });
});
