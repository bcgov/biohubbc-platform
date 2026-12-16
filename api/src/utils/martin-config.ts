import { getPositiveWholeNumberEnv } from './env-utils';

/** Default lifetime of a tile token, seconds. */
const DEFAULT_TOKEN_TTL_SECONDS = 900;

/** Default lifetime of a tile context, seconds. */
const DEFAULT_CONTEXT_TTL_SECONDS = 1800;

/** Default maximum live (unexpired) tile contexts. */
const DEFAULT_MAX_LIVE_CONTEXTS = 200;

export interface MartinConfig {
  /** Lifetime of a minted tile token, seconds. */
  tokenTtlSeconds: number;
  /** Lifetime of a tile context, seconds. Always at least the token lifetime. */
  contextTtlSeconds: number;
  /**
   * Maximum live (unexpired) tile contexts. At the cap a new one evicts the context closest to
   * expiry rather than being refused, so the bound costs the least useful session rather than
   * locking every caller out of new searches.
   */
  maxLiveContexts: number;
}

/**
 * Read and validate the tile configuration from the environment.
 *
 * The token and the context are two expiries over one session, and the browser stops re-minting
 * once it holds a token. A context shorter than its token therefore leaves a session holding a
 * credential that still verifies against tiles the database will no longer generate, so the
 * relationship between the two is checked here rather than assumed at each read.
 *
 * @throws {Error} If any value is unusable, or the context lifetime is shorter than the token's.
 * @return {*}  {MartinConfig}
 */
export const getMartinConfig = (): MartinConfig => {
  const tokenTtlSeconds = getPositiveWholeNumberEnv('MARTIN_TOKEN_TTL_SECONDS', DEFAULT_TOKEN_TTL_SECONDS);
  const contextTtlSeconds = getPositiveWholeNumberEnv('MARTIN_CONTEXT_TTL_SECONDS', DEFAULT_CONTEXT_TTL_SECONDS);
  const maxLiveContexts = getPositiveWholeNumberEnv('MARTIN_CONTEXT_MAX_LIVE', DEFAULT_MAX_LIVE_CONTEXTS);

  if (contextTtlSeconds < tokenTtlSeconds) {
    throw new Error(
      `MARTIN_CONTEXT_TTL_SECONDS (${contextTtlSeconds}) must be greater than or equal to MARTIN_TOKEN_TTL_SECONDS (${tokenTtlSeconds})`
    );
  }

  return { tokenTtlSeconds, contextTtlSeconds, maxLiveContexts };
};
