import { expect } from 'chai';
import { describe } from 'mocha';
import { getAppBaseUrl } from './app-url';

describe('getAppBaseUrl', () => {
  let originalAppHost: string | undefined;

  beforeEach(() => {
    originalAppHost = process.env.APP_HOST;
  });

  afterEach(() => {
    if (originalAppHost === undefined) {
      delete process.env.APP_HOST;
    } else {
      process.env.APP_HOST = originalAppHost;
    }
  });

  it('keeps a full local origin as is', () => {
    process.env.APP_HOST = 'http://localhost:7200';

    expect(getAppBaseUrl()).to.equal('http://localhost:7200');
  });

  it('reads a bare host name as https', () => {
    process.env.APP_HOST = 'dev-biohub-platform.apps.silver.devops.gov.bc.ca';

    expect(getAppBaseUrl()).to.equal('https://dev-biohub-platform.apps.silver.devops.gov.bc.ca');
  });

  it('removes a trailing slash', () => {
    process.env.APP_HOST = 'https://biohub-platform.apps.silver.devops.gov.bc.ca/';

    expect(getAppBaseUrl()).to.equal('https://biohub-platform.apps.silver.devops.gov.bc.ca');
  });

  it('names the variable when it is not set', () => {
    delete process.env.APP_HOST;

    expect(() => getAppBaseUrl()).to.throw(Error, /^APP_HOST must be set to build links to the BioHub frontend$/);
  });

  for (const value of [
    'biohub.example.ca/app',
    'https://biohub.example.ca/?x=1',
    'https://biohub.example.ca/#top',
    'not a host'
  ]) {
    it(`rejects ${value}`, () => {
      process.env.APP_HOST = value;

      expect(() => getAppBaseUrl()).to.throw(
        Error,
        `APP_HOST must be a host name or an origin without a path, received: ${value}`
      );
    });
  }
});
