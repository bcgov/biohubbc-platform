import { expect } from 'chai';

/**
 * Await a promise that must reject, and return what it rejected with.
 *
 * @param {Promise<unknown>} promise - The promise expected to reject.
 * @return {Promise<unknown>} The rejection.
 */
export async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  return expect.fail('Expected the promise to reject');
}
