/**
 * Tile sources published by Martin.
 *
 * A token is minted against exactly one source and the gateway rejects it for any other, so these
 * values are part of the authorization contract rather than cosmetic labels. Each must match the
 * source id Martin publishes (see the `functions` block in `infrastructure/martin/values.yaml` and
 * the equivalent `martin-config` entry in `compose.yml`) and appear in the gateway's
 * `MARTIN_ALLOWED_SOURCES` allowlist.
 */
export enum MARTIN_SOURCE {
  /** Authorized search-result tiles: `biohub.martin_search`. */
  SEARCH = 'search',
  /** One submission feature's spatial properties: `biohub.martin_feature`. */
  FEATURE = 'feature',
  /** Every active feature's spatial properties for one submission upload: `biohub.martin_upload`. */
  UPLOAD = 'upload'
}

/** Layer name `biohub.martin_feature` encodes into its tiles. */
export const MARTIN_FEATURE_SOURCE_LAYER = 'geometries';

/** Zoom range the `feature` source is published at. Keep in sync with the Martin function source config. */
export const MARTIN_FEATURE_MIN_ZOOM = 0;
export const MARTIN_FEATURE_MAX_ZOOM = 15;

/** Layer name `biohub.martin_upload` encodes into its tiles. */
export const MARTIN_UPLOAD_SOURCE_LAYER = 'geometries';

/** Zoom range the `upload` source is published at. Keep in sync with the Martin function source config. */
export const MARTIN_UPLOAD_MIN_ZOOM = 0;
export const MARTIN_UPLOAD_MAX_ZOOM = 15;

/**
 * Least time, in seconds, a search context's feature set must still be able to serve tiles for a mint to reuse it
 * as it is; with less left, the mint rebuilds it.
 *
 * The search token's lifetime is capped at the set's remaining life, and the map client refreshes its token 60
 * seconds before expiry (`MARTIN_REFRESH_LEAD_SECONDS` in `app/src/constants/martin.ts`). This must exceed that lead,
 * so every refresh lands on a set with life left and tiles are not refused between refreshes.
 */
export const MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS = 120;
