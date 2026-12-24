import { formatSeriesPath } from './series';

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
