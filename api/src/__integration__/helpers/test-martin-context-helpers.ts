/**
 * Shared helpers for integration tests of search tile contexts and the feature sets the mint builds for them.
 *
 * All functions accept an IDBConnection so they run inside the caller's transaction.
 */
import SQL from 'sql-template-strings';
import { z } from 'zod';
import { IDBConnection } from '../../database/db';

/**
 * Read the feature set age limit, `biohub.martin_feature_ids_max_age()`, in whole seconds.
 *
 * @param {IDBConnection} connection
 * @return {*}  {Promise<number>}
 */
export async function getFeatureIdsMaxAgeSeconds(connection: IDBConnection): Promise<number> {
  const result = await connection.sql(
    SQL`SELECT extract(epoch FROM biohub.martin_feature_ids_max_age())::integer AS seconds;`,
    z.object({ seconds: z.number() })
  );

  return result.rows[0].seconds;
}

/**
 * Move a context's feature set build time back, so it reads as that many seconds old.
 *
 * @param {IDBConnection} connection
 * @param {string} martinContextId
 * @param {number} ageSeconds
 * @return {*}  {Promise<void>}
 */
export async function ageFeatureSet(
  connection: IDBConnection,
  martinContextId: string,
  ageSeconds: number
): Promise<void> {
  await connection.sql(SQL`
    UPDATE martin_context
    SET feature_ids_built_at = now() - make_interval(secs => ${ageSeconds})
    WHERE martin_context_id = ${martinContextId};
  `);
}
