import { expect } from 'chai';
import { describe } from 'mocha';
import { ApiConflictError, ApiExecuteSQLError } from '../errors/api-error';
import { asyncErrorWrapper } from './db-utils';

/**
 * Run a wrapped function that rejects with the given error, and return what the wrapper throws.
 *
 * @param {unknown} error The error the wrapped function rejects with.
 * @return {*}  {Promise<unknown>}
 */
const wrappedError = async (error: unknown): Promise<unknown> => {
  try {
    await asyncErrorWrapper(async () => {
      throw error;
    })();
  } catch (thrown) {
    return thrown;
  }

  return undefined;
};

describe('db-utils', () => {
  describe('asyncErrorWrapper', () => {
    it('reports a lock not granted within lock_timeout (55P03) as a conflict the caller can retry', async () => {
      const thrown = await wrappedError(
        Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
      );

      expect(thrown).to.be.instanceOf(ApiConflictError);
      expect((thrown as ApiConflictError).message).to.equal(
        'Another change to the same data is in progress. Try again in a moment.'
      );
    });

    it('reports a deadlock (40P01) as a conflict the caller can retry', async () => {
      const thrown = await wrappedError(Object.assign(new Error('deadlock detected'), { code: '40P01' }));

      expect(thrown).to.be.instanceOf(ApiConflictError);
    });

    it('reports an update based on an outdated revision as a conflict that says to reload', async () => {
      // Verifies: the audit trigger's refusal reaches the caller as a conflict, not a server error

      // Step 1: Fail a statement with the error the audit trigger raises
      const thrown = await wrappedError(Object.assign(new Error('CONCURRENCY_EXCEPTION'), { code: 'P0001' }));

      // Step 2: Assert it is a conflict with a message the user can act on
      expect(thrown).to.be.instanceOf(ApiConflictError);
      expect((thrown as ApiConflictError).message).to.equal(
        'This record has changed since it was loaded. Reload it and try again.'
      );
    });

    it('reports any other database error as a failed statement', async () => {
      const thrown = await wrappedError(Object.assign(new Error('duplicate key value'), { code: '23505' }));

      expect(thrown).to.be.instanceOf(ApiExecuteSQLError);
      expect((thrown as ApiExecuteSQLError).message).to.equal('Failed to execute SQL');
    });
  });
});
