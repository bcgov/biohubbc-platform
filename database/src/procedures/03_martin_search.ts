import { Knex } from 'knex';
import { escapeLiteral } from '../utils/migrations';

const DB_USER_MARTIN = process.env.DB_USER_MARTIN || 'martin';
const DB_USER_API = process.env.DB_USER_API || 'biohub_api';

/**
 * Longest a tile context's feature set may serve tiles after it was built, in seconds.
 *
 * Equal to Martin's tile cache expiry: `app.martin.cacheExpiry` in `infrastructure/martin/values.yaml` and
 * `cache.expiry` in `compose.yml`. `api/src/constants/martin.test.ts` fails when the three differ.
 */
export const MARTIN_FEATURE_IDS_MAX_AGE_SECONDS = 300;

/**
 * Create the authorized search-result vector tile function.
 *
 * The Martin Gateway only authenticates: it proves a request carries a valid token and forwards the opaque context
 * id. What that context may show is the feature set stored on its `martin_context` row (`feature_ids`, a roaring
 * bitmap of `submission_feature_id` values). The API builds that set when it mints the context, in the database and
 * with the evaluator the search list uses (`buildSearchFeatureIdsSubquery` in
 * `api/src/repositories/expression-evaluation.ts`), so the map draws exactly the features the list returns for the
 * same caller, feature type, expression and submissions. A tile reads the set once and tests each geometry row in its
 * envelope against it; no tile evaluates the expression or the access check.
 *
 * The set is a snapshot, so its age is capped at Martin's tile cache expiry (`martin_feature_ids_max_age()`). Past
 * that age, or when the set is missing, `martin_search` raises SQLSTATE `BH001` rather than build a tile, and the
 * client re-mints, which rebuilds the set on the same row. A tile cached just before the set aged out is served for
 * one more cache expiry, so a newly secured feature, or a revoked team membership, can keep showing for up to about
 * twice the cache expiry (10 minutes by default). A newly accepted upload stays hidden until the set is rebuilt.
 *
 * A client cannot widen its own access. The only input it influences is an opaque id, which resolves to a server-side
 * row it does not control.
 *
 * SECURITY DEFINER with a pinned search_path: the tile function is owned by the migration role, which can read the
 * underlying tables, so the `martin` role needs EXECUTE on that function and nothing else — no table privileges at
 * all. The pinned search_path prevents an attacker-controlled path from resolving these table names elsewhere.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function seed(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET search_path = biohub, public;

    -- Functions earlier versions of this file created. CREATE OR REPLACE cannot replace a function under a different
    -- signature, or remove one, so an existing database would otherwise keep them.
    DROP FUNCTION IF EXISTS biohub.martin_search_visible_geometries(uuid, boolean, integer, text, uuid[], public.geometry);
    DROP FUNCTION IF EXISTS biohub.martin_search_visible_geometries(integer, integer, uuid, public.geometry);
    DROP FUNCTION IF EXISTS biohub.martin_search_visible_geometries(integer, integer, uuid, integer[], public.geometry);
    DROP FUNCTION IF EXISTS biohub.martin_expression_matches(uuid, integer, integer, integer);
    DROP FUNCTION IF EXISTS biohub.martin_predicate_matches(uuid, integer, integer, integer);
    DROP FUNCTION IF EXISTS biohub.martin_feature_accessible(integer, integer);
    DROP FUNCTION IF EXISTS biohub.martin_search_visible_geometries(integer, public.roaringbitmap, uuid, integer[], public.geometry);
    DROP FUNCTION IF EXISTS biohub.martin_expression_matches(uuid, integer, integer, public.roaringbitmap);
    DROP FUNCTION IF EXISTS biohub.martin_predicate_matches(uuid, integer, integer, public.roaringbitmap);
    DROP FUNCTION IF EXISTS biohub.martin_feature_accessible(integer, public.roaringbitmap);
    DROP FUNCTION IF EXISTS biohub.martin_caller_feature_ids(integer);
    DROP FUNCTION IF EXISTS biohub.martin_feature_is_secured(integer);

    ----------------------------------------------------------------------------------------
    -- Feature set age limit
    --
    -- The one definition of how long a context's feature set may serve tiles. martin_search refuses an older set,
    -- and the mint's reuse condition (MartinContextRepository.ensureLiveContext) rebuilds one before it gets there.
    ----------------------------------------------------------------------------------------
    CREATE OR REPLACE FUNCTION biohub.martin_feature_ids_max_age()
    RETURNS interval
    LANGUAGE sql
    IMMUTABLE
    PARALLEL SAFE
    AS $fn$
      SELECT make_interval(secs => ${MARTIN_FEATURE_IDS_MAX_AGE_SECONDS});
    $fn$;

    COMMENT ON FUNCTION biohub.martin_feature_ids_max_age() IS
      'Longest a martin_context feature set may serve tiles after it was built. Equal to Martin''s tile cache expiry.';

    ----------------------------------------------------------------------------------------
    -- Visible geometry resolver
    --
    -- The single place candidate visibility is decided. Both zoom branches of martin_search call this, so the raw
    -- feature view and the aggregated view can never diverge in what they expose.
    --
    -- Envelope first: the bounding-box overlap is the condition the GIST index on
    -- submission_feature_property_geometry(value) serves, and it is what keeps a tile from scanning the whole table.
    -- The feature set already encodes the feature type, the submission scope, the expression and the caller's access,
    -- so the only other test is membership.
    --
    -- Not granted to the martin role. It is only ever reached from martin_search, which is SECURITY DEFINER, so it
    -- executes with the definer's privileges there.
    ----------------------------------------------------------------------------------------
    CREATE OR REPLACE FUNCTION biohub.martin_search_visible_geometries(
      p_feature_ids   roaringbitmap,
      p_envelope_4326 public.geometry
    )
    RETURNS TABLE (
      submission_feature_id integer,
      geometry_4326         public.geometry
    )
    LANGUAGE sql
    STABLE
    PARALLEL SAFE
    AS $fn$
      SELECT
        g.submission_feature_id,
        g.value AS geometry_4326
      FROM biohub.submission_feature_property_geometry g
      WHERE g.value && p_envelope_4326
        AND public.rb_contains(p_feature_ids, g.submission_feature_id)
        -- The closure holds only current features: approval deletes a submission's closure in the same transaction
        -- that publishes and supersedes its features, and the rebuild writes self-loops for current features only. A
        -- feature superseded since the set was built is still in the set, and the self-loop is what keeps it off the
        -- map.
        AND EXISTS (
          SELECT 1
          FROM biohub.submission_feature_closure current_feature
          WHERE current_feature.source_submission_feature_id = g.submission_feature_id
            AND current_feature.target_submission_feature_id = g.submission_feature_id
        );
    $fn$;

    COMMENT ON FUNCTION biohub.martin_search_visible_geometries(roaringbitmap, public.geometry) IS
      'Resolves the geometries a tile context may see within a bounding box: envelope-limited candidates whose feature is in the context''s feature set and still current. Called only from biohub.martin_search.';

    ----------------------------------------------------------------------------------------
    -- Tile function (the Martin function source)
    ----------------------------------------------------------------------------------------
    CREATE OR REPLACE FUNCTION biohub.martin_search(z integer, x integer, y integer, query_params json)
    RETURNS bytea
    LANGUAGE plpgsql
    STABLE
    PARALLEL SAFE
    SECURITY DEFINER
    SET search_path = biohub, public, pg_temp
    AS $fn$
    DECLARE
      -- Tunables. Changing either alters tile output for identical inputs, so bump
      -- MARTIN_SOURCE_VERSION on the gateway at the same time to invalidate cached tiles.
      c_cluster_below_zoom constant integer := 9;
      c_grid_cells         constant integer := 8;
      c_extent             constant integer := 4096;
      c_buffer             constant integer := 64;

      v_context_text text;
      v_context_id   uuid;
      v_ctx          record;
      v_feature_ids  roaringbitmap;
      v_env_3857        public.geometry;
      v_candidates_4326 public.geometry;
      v_cell_width   double precision;
      v_cell_height  double precision;
      v_mvt          bytea;
    BEGIN
      -- The gateway strips every client supplied parameter and injects only the context (plus an
      -- inert cache-version parameter), but the function still treats its input as untrusted:
      -- anything unparseable yields an empty tile rather than an error, so a probing client learns
      -- nothing from the difference.
      v_context_text := query_params ->> 'context';

      IF v_context_text IS NULL THEN
        RETURN NULL;
      END IF;

      BEGIN
        v_context_id := v_context_text::uuid;
      EXCEPTION
        WHEN invalid_text_representation THEN
          RETURN NULL;
      END;

      -- Expiry is enforced here, not by the token. An expired context stops generating tiles even
      -- if a valid token for it is still in flight.
      SELECT
        tc.feature_type_id,
        tc.feature_ids,
        tc.feature_ids_built_at
      INTO v_ctx
      FROM biohub.martin_context tc
      WHERE tc.martin_context_id = v_context_id
        AND tc.record_end_date > now();

      IF NOT FOUND THEN
        RETURN NULL;
      END IF;

      -- The search evaluator only returns anchors whose feature type is live; mirror that here so
      -- an end-dated type disappears from the map exactly when it disappears from the table view.
      IF NOT EXISTS (
        SELECT 1 FROM biohub.feature_type ft
        WHERE ft.feature_type_id = v_ctx.feature_type_id
          AND ft.record_end_date IS NULL
      ) THEN
        RETURN NULL;
      END IF;

      -- A missing or aged-out feature set is an error, never an unfiltered or empty tile. Martin answers the
      -- exception with a server error, which it does not cache; the gateway turns it into a 502, and the client
      -- re-mints, which rebuilds the set.
      IF v_ctx.feature_ids IS NULL
        OR v_ctx.feature_ids_built_at <= now() - biohub.martin_feature_ids_max_age() THEN
        RAISE EXCEPTION 'martin context feature set is missing or older than the tile cache expiry'
          USING ERRCODE = 'BH001';
      END IF;

      -- A stored set of any size lives in TOAST, and the record field holds only a pointer to it. Under a cached
      -- generic plan, which PL/pgSQL adopts after a few calls on one connection (and Martin pools its connections),
      -- that pointer reaches rb_contains as a parameter and every candidate row fetches and decompresses the whole
      -- set again. rb_runoptimize returns a new in-memory value, so the set is read from TOAST once per tile.
      v_feature_ids := public.rb_runoptimize(v_ctx.feature_ids);

      v_env_3857 := public.ST_TileEnvelope(z, x, y);

      -- Candidates are selected against a BUFFERED envelope, because ST_AsMVTGeom renders into a
      -- c_buffer margin beyond the tile: geometry lying just outside the exact bounds still
      -- contributes to what this tile draws, so selecting on the exact envelope would drop it
      -- first and clip points and strokes at every tile edge. ST_AsMVTGeom still receives the
      -- EXACT envelope below, so the rendered output is unchanged.
      --
      -- Geometry is stored in WGS84, so the envelope is transformed to match rather than
      -- transforming every candidate geometry, which would make the GIST index unusable.
      v_candidates_4326 := public.ST_Transform(
        public.ST_Expand(v_env_3857, (public.ST_XMax(v_env_3857) - public.ST_XMin(v_env_3857)) * c_buffer / c_extent),
        4326
      );

      IF z < c_cluster_below_zoom THEN
        -- Low zoom: emit per-cell counts instead of raw geometries. This bounds tile size where a
        -- whole province is in view, and avoids handing out a bulk extract of every point.
        v_cell_width  := (public.ST_XMax(v_env_3857) - public.ST_XMin(v_env_3857)) / c_grid_cells;
        v_cell_height := (public.ST_YMax(v_env_3857) - public.ST_YMin(v_env_3857)) / c_grid_cells;

        SELECT public.ST_AsMVT(cluster_rows.*, 'clusters', c_extent, 'geom')
        INTO v_mvt
        FROM (
          SELECT
            public.ST_AsMVTGeom(
              public.ST_Centroid(public.ST_Collect(gridded.point_3857)),
              v_env_3857,
              c_extent,
              c_buffer,
              true
            ) AS geom,
            -- A cluster carries only its size: an aggregate, not an identifier, so a cluster can
            -- never be mistaken for (or resolved to) a single result.
            count(*)::integer AS location_count
          FROM (
            SELECT
              feature_points.point_3857,
              -- Snap to CELL CENTRES, not to the tile's min corner. ST_SnapToGrid rounds to the
              -- nearest grid NODE, so a min-corner origin puts nodes exactly on the tile edges,
              -- where a node is the same world coordinate as the neighbouring tile's - each tile
              -- seeing only the points on its own side. Every seam then renders two overlapping
              -- cluster bubbles with split counts. Centre origins keep every node strictly inside
              -- one tile, and because the tile is exactly c_grid_cells cells wide, the lattice is
              -- GLOBAL for a zoom level: every point belongs to one world cell regardless of
              -- which tile is being rendered.
              public.ST_SnapToGrid(
                feature_points.point_3857,
                public.ST_XMin(v_env_3857) + v_cell_width / 2,
                public.ST_YMin(v_env_3857) + v_cell_height / 2,
                v_cell_width,
                v_cell_height
              ) AS cell_node
            FROM (
              -- One point per geometry row. A submission feature holds each of its spatial
              -- properties as its own row, and this map is of those geometries: a feature recorded
              -- in Vancouver and in Victoria places a point at each. Emitting one point per
              -- geometry row is also what makes the two zoom branches agree - the shapes drawn at
              -- high zoom are exactly the things counted at low zoom - and it keeps the point
              -- independent of which tile is being rendered, because it is derived from a single
              -- geometry rather than from whichever subset of a feature's geometries this tile
              -- happens to see.
              SELECT
                public.ST_Transform(public.ST_Centroid(visible.geometry_4326), 3857) AS point_3857
              FROM biohub.martin_search_visible_geometries(v_feature_ids, v_candidates_4326) visible
            ) feature_points
          ) gridded
          -- Emit only the cells this tile OWNS. A geometry straddling the tile edge is a candidate
          -- for both neighbouring tiles, but its cell node lies in exactly one of them, so exactly
          -- one tile renders its cluster - the other would otherwise paint a second bubble in its
          -- buffer margin.
          WHERE gridded.cell_node && v_env_3857
          GROUP BY gridded.cell_node
        ) cluster_rows
        WHERE cluster_rows.geom IS NOT NULL;
      ELSE
        SELECT public.ST_AsMVT(feature_rows.*, 'features', c_extent, 'geom')
        INTO v_mvt
        FROM (
          -- Geometry only: no feature identifiers or attributes are emitted. Everything the client
          -- needs to render is the shape itself; attribute-level data stays in the API.
          SELECT
            public.ST_AsMVTGeom(
              public.ST_Transform(parts.part_4326, 3857),
              v_env_3857,
              c_extent,
              c_buffer,
              true
            ) AS geom
          FROM biohub.martin_search_visible_geometries(v_feature_ids, v_candidates_4326) visible
          -- A vector tile feature holds one geometry type, and ST_AsMVTGeom keeps only the highest
          -- dimension of a mixed collection, so a point stored beside a polygon would be dropped. Each
          -- geometry is split into its point, line and polygon parts; the search layer emits
          -- geometry only, so the parts simply render side by side.
          CROSS JOIN LATERAL (
            SELECT public.ST_CollectionExtract(visible.geometry_4326, part_type.dimension) AS part_4326
            FROM (VALUES (1), (2), (3)) AS part_type(dimension)
          ) parts
          WHERE NOT public.ST_IsEmpty(parts.part_4326)
        ) feature_rows
        WHERE feature_rows.geom IS NOT NULL;
      END IF;

      -- ST_AsMVT returns a zero length bytea (NOT NULL) when nothing matches. Normalize that to NULL
      -- so Martin serves an unambiguous empty tile (204) rather than a 0 byte body.
      RETURN NULLIF(v_mvt, ''::bytea);
    END
    $fn$;

    -- Martin parses the function comment as TileJSON metadata and logs a warning if it is not valid
    -- JSON, so the description is provided as a TileJSON fragment rather than prose.
    COMMENT ON FUNCTION biohub.martin_search(integer, integer, integer, json) IS
      '{"description": "Authorized search result vector tiles. Resolves an opaque tile context id to the feature set built for it at mint, and draws the geometries of those features."}';

    ----------------------------------------------------------------------------------------
    -- Grants
    ----------------------------------------------------------------------------------------
    DO $grants$
    DECLARE
      v_martin_role text := '${escapeLiteral(DB_USER_MARTIN)}';
      v_api_role    text := '${escapeLiteral(DB_USER_API)}';
    BEGIN
      -- CREATE FUNCTION grants EXECUTE to PUBLIC by default, and pg_restore --no-acl restores that
      -- default at cutover, so the revoke is re-applied on every deploy rather than once.
      REVOKE ALL ON FUNCTION biohub.martin_search(integer, integer, integer, json) FROM PUBLIC;
      REVOKE ALL ON FUNCTION biohub.martin_search_visible_geometries(roaringbitmap, public.geometry) FROM PUBLIC;
      REVOKE ALL ON FUNCTION biohub.martin_feature_ids_max_age() FROM PUBLIC;

      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_martin_role) THEN
        -- The tile function only. The martin role gets no table privileges and cannot call the
        -- resolver directly.
        EXECUTE format('GRANT EXECUTE ON FUNCTION biohub.martin_search(integer, integer, integer, json) TO %I', v_martin_role);
      ELSE
        RAISE WARNING 'Role % does not exist, skipping martin_search grant.', v_martin_role;
      END IF;

      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_api_role) THEN
        -- The mint reads the age limit to decide whether a feature set can be reused, and the integration tests
        -- exercise the tile SQL directly.
        EXECUTE format('GRANT EXECUTE ON FUNCTION biohub.martin_search(integer, integer, integer, json) TO %I', v_api_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION biohub.martin_search_visible_geometries(roaringbitmap, public.geometry) TO %I', v_api_role);
        EXECUTE format('GRANT EXECUTE ON FUNCTION biohub.martin_feature_ids_max_age() TO %I', v_api_role);
      END IF;
    END
    $grants$;
  `);
}
