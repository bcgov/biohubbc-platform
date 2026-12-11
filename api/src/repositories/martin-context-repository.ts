import { Knex } from 'knex';
import SQL from 'sql-template-strings';
import { getKnex } from '../database/db';
import { CreateMartinContext, ResolvedMartinContext } from '../models/martin-context';
import { BaseRepository } from './base-repository';

/**
 * Repository for tile context rows: the server-side authorization state behind a map Martin session.
 */
export class MartinContextRepository extends BaseRepository {
  /**
   * Return the live context an identical request reuses, creating one when there is none, and make sure its feature
   * set can serve tiles for at least `minFeatureIdsRemainingSeconds`.
   *
   * Reuse is what makes tile caching effective: every caller with the same identity running the same
   * search shares one context, and therefore one set of cached tiles. Two identical mints arriving
   * together would otherwise both read nothing and both insert, and Martin would then cache one
   * search's tiles twice under two ids.
   *
   * Serialized by an advisory lock keyed on the context hash, held for the rest of the caller's
   * transaction. Keying on the hash is what keeps the wait narrow: a different search, or the same
   * search by a different user, hashes differently and never waits. The two-key form addresses a
   * `martin_context` namespace, so these locks cannot collide with the single-key locks the queue
   * jobs take.
   *
   * The lock is taken as its own statement, deliberately. Under READ COMMITTED a statement's
   * snapshot is taken before the statement runs, so acquiring the lock inside the same statement
   * that reads leaves the reader looking at a snapshot from before the winner committed — it waits,
   * then inserts a duplicate anyway. Locking first means the read below runs on a snapshot taken
   * after the wait, which is what actually makes the loser see the winner's row, and its feature set.
   *
   * A context is only reusable while it still has at least `minRemainingSeconds` of life, which the
   * caller sets to the token lifetime. Handing out a fresh token against a context due to expire
   * sooner would produce a session whose tiles die mid-use. The context's own expiry is never
   * extended, so reuse cannot keep a context alive indefinitely.
   *
   * The feature set (`feature_ids`) is built here, in the database and inside the mint's transaction, from
   * `featureIdsSql`: the tile role cannot write tables, and tiles cannot see the row until the mint commits. It
   * serves tiles until `biohub.martin_feature_ids_max_age()` after `feature_ids_built_at`. A reused context whose set
   * has less than `minFeatureIdsRemainingSeconds` of that left, or none, has it rebuilt on the same row, so the
   * context id the client holds stays valid; a set with more left is reused as it is. `feature_ids_built_at` is the
   * transaction's start time, which is no later than the snapshot the set was read from, so the set never serves
   * longer than the limit.
   *
   * `create_user` comes from the connection's audit context (`api_get_context_user_id()`): the
   * searcher when the request is authenticated, the API service account for anonymous mints.
   *
   * @param {CreateMartinContext} context - Context to insert if none is reusable.
   * @param {string} featureIdsSql - Subquery returning the `submission_feature_id` rows the context may show, in
   *   knex's placeholder form (`?`, as `toSQL().sql` gives it).
   * @param {readonly Knex.Value[]} featureIdsBindings - Bindings of `featureIdsSql`, in placeholder order.
   * @param {number} minRemainingSeconds - Life a context must still have to be reusable.
   * @param {number} ttlSeconds - Lifetime given to a context this call creates.
   * @param {number} minFeatureIdsRemainingSeconds - Life a feature set must still have to be reused without a rebuild.
   * @return {Promise<ResolvedMartinContext>} The reused, rebuilt or inserted context, and which of the three it was.
   * @memberof MartinContextRepository
   */
  async ensureLiveContext(
    context: CreateMartinContext,
    featureIdsSql: string,
    featureIdsBindings: readonly Knex.Value[],
    minRemainingSeconds: number,
    ttlSeconds: number,
    minFeatureIdsRemainingSeconds: number
  ): Promise<ResolvedMartinContext> {
    await this.connection.sql(
      SQL`SELECT pg_advisory_xact_lock(hashtext('martin_context'), hashtext(${context.context_hash}));`
    );

    // Bindings follow the order of the placeholders in the statement below.
    const query = getKnex().raw(
      `
      WITH live_context AS (
        SELECT
          martin_context_id,
          record_end_date,
          feature_ids_built_at,
          -- Whether the feature set can be reused as it is: built, with enough of its age limit left.
          COALESCE(
            feature_ids_built_at + martin_feature_ids_max_age() >= now() + make_interval(secs => ?),
            false
          ) AS feature_ids_reusable
        FROM martin_context
        WHERE context_hash = ?
          AND record_end_date >= now() + make_interval(secs => ?)
        ORDER BY create_date DESC
        LIMIT 1
      ),
      -- Read only by the rebuild or the insert below, and not at all when the live set is reused.
      feature_set AS MATERIALIZED (
        SELECT
          rb_runoptimize(COALESCE(rb_build_agg(ids.submission_feature_id), rb_build('{}'::integer[]))) AS feature_ids
        FROM (${featureIdsSql}) ids
      ),
      reused_context AS (
        SELECT
          martin_context_id,
          floor(extract(epoch FROM (record_end_date - now())))::integer AS expires_in_seconds,
          floor(extract(epoch FROM (feature_ids_built_at + martin_feature_ids_max_age() - now())))::integer
            AS feature_ids_expires_in_seconds,
          false AS inserted,
          false AS rebuilt
        FROM live_context
        WHERE feature_ids_reusable
      ),
      rebuilt_context AS (
        UPDATE martin_context
        SET
          feature_ids = (SELECT feature_ids FROM feature_set),
          feature_ids_built_at = now()
        FROM live_context
        WHERE martin_context.martin_context_id = live_context.martin_context_id
          AND NOT live_context.feature_ids_reusable
        RETURNING
          martin_context.martin_context_id,
          floor(extract(epoch FROM (martin_context.record_end_date - now())))::integer AS expires_in_seconds,
          floor(extract(epoch FROM martin_feature_ids_max_age()))::integer AS feature_ids_expires_in_seconds,
          false AS inserted,
          true AS rebuilt
      ),
      created_context AS (
        INSERT INTO martin_context (
          context_hash,
          expression_id,
          feature_type_id,
          system_user_id,
          submission_ids,
          feature_ids,
          feature_ids_built_at,
          record_end_date,
          create_user
        )
        SELECT
          ?,
          ?,
          ?,
          ?,
          ?::integer[],
          (SELECT feature_ids FROM feature_set),
          now(),
          now() + make_interval(secs => ?),
          api_get_context_user_id()
        WHERE NOT EXISTS (
          SELECT 1
          FROM live_context
        )
        RETURNING
          martin_context_id,
          floor(extract(epoch FROM (record_end_date - now())))::integer AS expires_in_seconds,
          floor(extract(epoch FROM martin_feature_ids_max_age()))::integer AS feature_ids_expires_in_seconds,
          true AS inserted,
          false AS rebuilt
      )
      SELECT * FROM reused_context
      UNION ALL
      SELECT * FROM rebuilt_context
      UNION ALL
      SELECT * FROM created_context;
    `,
      [
        minFeatureIdsRemainingSeconds,
        context.context_hash,
        minRemainingSeconds,
        ...featureIdsBindings,
        context.context_hash,
        context.expression_id,
        context.feature_type_id,
        context.system_user_id,
        context.submission_ids ?? null,
        ttlSeconds
      ]
    );

    const response = await this.connection.knex(query, ResolvedMartinContext);

    return response.rows[0];
  }

  /**
   * Delete expired contexts sharing a hash.
   *
   * Opportunistic cleanup on the mint path, so a repeatedly-run search does not accumulate dead rows
   * between sweeps.
   *
   * @param {string} contextHash
   * @return {Promise<number>} Rows deleted.
   * @memberof MartinContextRepository
   */
  async deleteExpiredContextsByHash(contextHash: string): Promise<number> {
    const response = await this.connection.sql(
      SQL`DELETE FROM martin_context WHERE context_hash = ${contextHash} AND record_end_date <= now();`
    );

    return response.rowCount ?? 0;
  }

  /**
   * Delete every expired context.
   *
   * @return {Promise<number>} Rows deleted.
   * @memberof MartinContextRepository
   */
  async deleteExpiredContexts(): Promise<number> {
    const response = await this.connection.sql(SQL`DELETE FROM martin_context WHERE record_end_date <= now();`);

    return response.rowCount ?? 0;
  }

  /**
   * Enforce the live-context cap by evicting the contexts closest to expiry, never touching
   * `protectedContextId`.
   *
   * Bounds the database growth a caller can force by varying a search per mint (each mint may also
   * persist a new expression, but expressions deduplicate and end-date; context rows are the
   * unbounded part). Reused contexts never reach this: only new inserts do.
   *
   * Evicts rather than refuses. A global refusal is a denial of service handed to anyone willing to
   * spend one request per context: with a cap of N and a context lifetime of T, holding every slot
   * costs N/T requests per minute, and everyone else's new searches fail until the attacker stops.
   * Evicting the row closest to expiry instead means the cost lands on the least useful session, and
   * a caller whose context is evicted re-mints on its next refresh.
   *
   * The protected id is EXCLUDED from the victims rather than trusted to sort last. The new row
   * normally has the farthest expiry, but a TTL lowered between deploys can make it the closest —
   * and a mint that evicted its own context would return a token whose map can never load.
   *
   * ONE statement on purpose: counting and evicting separately leaves a window where two mints both
   * read a count below the cap. Concurrent mints cannot see each other's uncommitted inserts, so
   * simultaneous creations can still overshoot by the number in flight; each later mint sees the
   * surplus and evicts it, so the cap is self-correcting rather than merely approximate.
   *
   * SKIP LOCKED is load-bearing, not a nicety. This runs inside the mint's transaction, which holds
   * its locks until the handler commits. Without it, every concurrent mint at the cap picks the SAME
   * closest-to-expiry row and blocks on its lock for the remainder of the winner's transaction, so
   * mints serialize and the api's connection pool drains under exactly the load this cap exists to
   * survive. Skipping locked rows makes each mint claim a different victim and return immediately.
   * Rows are locked as they are fetched and skipped rows do not count against the LIMIT, so each
   * caller still evicts as many as it needs.
   *
   * The record_end_date index (martin_context_idx2) serves both the liveness filter and the
   * ordering.
   *
   * @param {number} maxLiveContexts - Maximum live contexts to leave in place.
   * @param {string} protectedContextId - The just-created context; never evicted.
   * @return {Promise<number>} Contexts evicted.
   * @memberof MartinContextRepository
   */
  async enforceLiveContextCap(maxLiveContexts: number, protectedContextId: string): Promise<number> {
    const response = await this.connection.sql(SQL`
      WITH live AS (
        SELECT count(*) AS live_count
        FROM martin_context
        WHERE record_end_date > now()
      ),
      victims AS (
        SELECT martin_context_id
        FROM martin_context
        WHERE record_end_date > now()
          AND martin_context_id != ${protectedContextId}
        ORDER BY record_end_date ASC
        LIMIT greatest((SELECT live_count FROM live) - ${maxLiveContexts}, 0)
        -- Counting and locking must be separate scopes: FOR UPDATE is not allowed alongside a
        -- window function, which is why the count is its own CTE rather than a count(*) OVER ().
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM martin_context
      WHERE martin_context_id IN (SELECT martin_context_id FROM victims);
    `);

    return response.rowCount ?? 0;
  }
}
