import { expect } from 'chai';
import { describe } from 'mocha';
import { getPositiveWholeNumberEnv } from './env-utils';

const VARIABLE = 'ENV_UTILS_TEST_POSITIVE_WHOLE_NUMBER';

describe('env-utils', () => {
  describe('getPositiveWholeNumberEnv', () => {
    afterEach(() => {
      delete process.env[VARIABLE];
    });

    it('returns the default when the variable is not set', () => {
      expect(getPositiveWholeNumberEnv(VARIABLE, 42)).to.equal(42);
    });

    it('returns the default when the variable is blank', () => {
      process.env[VARIABLE] = '  ';

      expect(getPositiveWholeNumberEnv(VARIABLE, 42)).to.equal(42);
    });

    it('reads a positive whole number', () => {
      process.env[VARIABLE] = ' 1500 ';

      expect(getPositiveWholeNumberEnv(VARIABLE, 42)).to.equal(1500);
    });

    for (const value of ['abc', '0', '-1', '1.5', '9007199254740993']) {
      it(`rejects ${value} rather than falling back`, () => {
        process.env[VARIABLE] = value;

        expect(() => getPositiveWholeNumberEnv(VARIABLE, 42)).to.throw(
          Error,
          `${VARIABLE} must be a positive whole number, received: ${value}`
        );
      });
    }
  });
});
