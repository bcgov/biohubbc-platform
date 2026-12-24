import { describe, expect, it } from 'vitest';
import {
  buildAdminSeriesPath,
  buildFeatureSearchString,
  buildPortalSeriesPath,
  buildSearchReturnPath,
  buildSeriesPath,
  buildSubmissionPropertyValuePathResolvers,
  buildSubmissionCodePath,
  buildSubmissionFeaturePath,
  buildSubmissionTaxonPath,
  getSearchFeatureTypeRouteConfig,
  parseRouteId
} from './routes';

describe('getSearchFeatureTypeRouteConfig', () => {
  const featureTypes = [
    {
      feature_type: {
        name: 'survey',
        display_name: 'Survey'
      }
    }
  ];

  it('normalizes route casing before matching feature type metadata', () => {
    expect(getSearchFeatureTypeRouteConfig(' SURVEY ', featureTypes)).toEqual({
      featureTypeName: 'survey',
      title: 'Surveys'
    });
  });
});

describe('buildSubmissionTaxonPath', () => {
  it('builds the taxon path under the given submission route base', () => {
    expect(buildSubmissionTaxonPath('/submission', 18, 180543)).toBe('/submission/18/taxon/180543');
    expect(buildSubmissionTaxonPath('/portal/submission', 18, 180543, '?view=table')).toBe(
      '/portal/submission/18/taxon/180543?view=table'
    );
  });
});

describe('parseRouteId', () => {
  it('parses a positive integer route parameter', () => {
    expect(parseRouteId('18')).toBe(18);
    expect(parseRouteId('1')).toBe(1);
  });

  it('returns null for parameters that do not identify a record', () => {
    expect(parseRouteId(undefined)).toBeNull();
    expect(parseRouteId('')).toBeNull();
    expect(parseRouteId('abc')).toBeNull();
    expect(parseRouteId('0')).toBeNull();
    expect(parseRouteId('-1')).toBeNull();
    expect(parseRouteId('1.5')).toBeNull();
    expect(parseRouteId('12abc')).toBeNull();
  });

  it('accepts ids up to the largest integer key the database can hold', () => {
    expect(parseRouteId('2147483647')).toBe(2147483647);
    expect(parseRouteId('2147483648')).toBeNull();
  });
});

describe('buildSubmissionCodePath', () => {
  it('builds the code path under the given submission route base', () => {
    expect(buildSubmissionCodePath('/submission', 18, 'sign', 'track')).toBe('/submission/18/code/sign/track');
    expect(buildSubmissionCodePath('/portal/submission', 18, 'sign', 'track', '?view=table')).toBe(
      '/portal/submission/18/code/sign/track?view=table'
    );
  });

  it('URL-encodes contributor-supplied keys', () => {
    expect(buildSubmissionCodePath('/submission', 18, 'site select/strategy', 'random walk')).toBe(
      '/submission/18/code/site%20select%2Fstrategy/random%20walk'
    );
  });
});

describe('buildSubmissionFeaturePath', () => {
  it('builds the feature detail path under the given submission route base', () => {
    expect(buildSubmissionFeaturePath('/submission', 18, 3339)).toBe('/submission/18/feature/3339');
    expect(buildSubmissionFeaturePath('/portal/submission', 18, 3339, '?view=table')).toBe(
      '/portal/submission/18/feature/3339?view=table'
    );
  });
});

describe('buildSubmissionPropertyValuePathResolvers', () => {
  it('builds path resolvers that bind the route base and query string', () => {
    const pathResolvers = buildSubmissionPropertyValuePathResolvers('/portal/submission', '?view=table');

    expect(pathResolvers.getSubmissionTaxonPath(18, 180543)).toBe('/portal/submission/18/taxon/180543?view=table');
    expect(pathResolvers.getSubmissionCodePath(18, 'sign', 'track')).toBe(
      '/portal/submission/18/code/sign/track?view=table'
    );
    expect(pathResolvers.getSubmissionFeaturePath(18, 3339)).toBe('/portal/submission/18/feature/3339?view=table');
  });
});

describe('search return path', () => {
  it('restores the feature type and query of the originating search', () => {
    const search = buildFeatureSearchString('?expr=Ab-C_d&sort=create_date&cursor=XyZ', 'survey');

    expect(search).toBe('?expr=Ab-C_d&sort=create_date&cursor=XyZ&feature_type=survey');
    expect(buildSearchReturnPath(search)).toBe('/search/survey?expr=Ab-C_d&sort=create_date&cursor=XyZ');
  });

  it('replaces a stale feature type with the one being searched', () => {
    expect(buildFeatureSearchString('?feature_type=dataset', 'survey')).toBe('?feature_type=survey');
  });

  it('falls back to the search root without an originating feature type', () => {
    expect(buildSearchReturnPath('')).toBe('/search/');
    expect(buildSearchReturnPath('?expr=AbC')).toBe('/search/?expr=AbC');
  });

  it('keeps a hand-edited feature type within one path segment', () => {
    expect(buildSearchReturnPath('?feature_type=a%2Fb%3Fc')).toBe('/search/a%2Fb%3Fc');
  });
});

describe('buildAdminSeriesPath', () => {
  it("builds the path of a series' administrative page", () => {
    expect(buildAdminSeriesPath(7)).toBe('/admin/series/7');
  });
});

describe('buildPortalSeriesPath', () => {
  it("builds the path of a series' Portal page", () => {
    expect(buildPortalSeriesPath(7)).toBe('/portal/series/7');
  });
});

describe('buildSeriesPath', () => {
  it("builds the path of a series' public page", () => {
    expect(buildSeriesPath(18)).toBe('/series/18');
  });
});
