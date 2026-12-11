import { expect } from 'chai';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS } from './martin';

/** Repository root, from `api/src/constants`. */
const REPOSITORY_ROOT = resolve(__dirname, '../../..');

/**
 * Whether the API is running inside a full repository checkout. An image or mount that holds only `api/` (the compose
 * api container) has no sibling packages to read; a checkout has them, so a file missing from one still fails.
 */
const IN_REPOSITORY_CHECKOUT = ['app', 'database', 'infrastructure'].every((directory) =>
  existsSync(resolve(REPOSITORY_ROOT, directory))
);

/** Seconds in each unit a Martin duration can be written in. */
const DURATION_UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600 };

/**
 * Read a file relative to the repository root.
 *
 * @param {string} relativePath
 * @return {*}  {string}
 */
const readRepositoryFile = (relativePath: string): string =>
  readFileSync(resolve(REPOSITORY_ROOT, relativePath), 'utf8');

/**
 * Find the single match of a pattern in a file's text, failing when there is none.
 *
 * @param {string} text
 * @param {RegExp} pattern - Must capture the value as group 1, and the unit as group 2 where it has one.
 * @param {string} description - What the pattern finds, for the failure message.
 * @return {*}  {RegExpMatchArray}
 */
const matchOnce = (text: string, pattern: RegExp, description: string): RegExpMatchArray => {
  const match = pattern.exec(text);

  expect(match, `${description} not found`).to.not.be.null;

  return match as RegExpMatchArray;
};

/**
 * Convert a Martin duration (`"5m"`) to seconds.
 *
 * @param {RegExpMatchArray} match - Group 1 the amount, group 2 the unit.
 * @return {*}  {number}
 */
const durationSeconds = (match: RegExpMatchArray): number => Number(match[1]) * DURATION_UNIT_SECONDS[match[2]];

describe('martin constants', () => {
  describe('feature set age limit', () => {
    // A tile from a feature set is cached for the cache expiry after it was rendered, so the set's age limit must
    // equal that expiry for the documented exposure window (about twice the expiry) to hold.
    let maxAgeSeconds: number;

    before(function () {
      if (!IN_REPOSITORY_CHECKOUT) {
        this.skip();
      }

      maxAgeSeconds = Number(
        matchOnce(
          readRepositoryFile('database/src/procedures/03_martin_search.ts'),
          /export const MARTIN_FEATURE_IDS_MAX_AGE_SECONDS = (\d+);/,
          'MARTIN_FEATURE_IDS_MAX_AGE_SECONDS'
        )[1]
      );
    });

    it('equals the tile cache expiry in the Helm values', () => {
      const cacheExpiry = matchOnce(
        readRepositoryFile('infrastructure/martin/values.yaml'),
        /^\s+cacheExpiry: "(\d+)([smh])"$/m,
        'app.martin.cacheExpiry'
      );

      expect(durationSeconds(cacheExpiry)).to.equal(maxAgeSeconds);
    });

    it('equals the tile cache expiry in the compose Martin config', () => {
      const cacheExpiry = matchOnce(
        readRepositoryFile('compose.yml'),
        /^\s+cache:\n\s+expiry: "(\d+)([smh])"$/m,
        'martin-config cache.expiry'
      );

      expect(durationSeconds(cacheExpiry)).to.equal(maxAgeSeconds);
    });

    it('leaves a reused feature set some life, so the token minted against it is usable', () => {
      expect(MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS).to.be.greaterThan(0).and.lessThan(maxAgeSeconds);
    });

    it("exceeds the map client's refresh lead, so the refresh a search token schedules rebuilds its feature set", () => {
      const refreshLeadSeconds = Number(
        matchOnce(
          readRepositoryFile('app/src/constants/martin.ts'),
          /export const MARTIN_REFRESH_LEAD_SECONDS = (\d+);/,
          'MARTIN_REFRESH_LEAD_SECONDS'
        )[1]
      );

      expect(MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS).to.be.greaterThan(refreshLeadSeconds);
    });
  });
});
