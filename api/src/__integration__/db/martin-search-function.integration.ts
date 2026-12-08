import type { SearchFeatureSecurityContext } from '../../models/search';
// Integration test for the authorized tile function — verifies that biohub.martin_search only ever
// encodes geometry the tile context is permitted to see, against the real database.
//
// This is the ticket's security boundary: the gateway authenticates, this SQL decides visibility.
// The suite therefore exercises the whole authorization matrix (anonymous, member-of-a-granted-team,
// unrelated member), the fail-safe paths, the serve-time guarantees (securing a feature or revoking
// a membership takes effect without re-minting), and — because the persisted expression is evaluated
// by a second implementation — a per-operator parity matrix proving the SQL evaluator and the
// TypeScript search evaluator agree on the same fixtures.
//
// A secured feature is granted by the union of the bitmaps (security_scope.feature_ids) of the scopes
// the caller's live teams hold, the same union the search reads through buildCallerGrantsQuery. The
// fixtures therefore grant access by writing bitmaps, and the union itself has a parity check.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted. martin_search is
// SECURITY DEFINER, but it executes inside the caller's transaction, so uncommitted fixtures are
// visible to it.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { VectorTile } from '@mapbox/vector-tile';
import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import Protobuf from 'pbf';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import { defaultPoolConfig, getAPIUserDBConnection, getKnex, IDBConnection, initDBPool } from '../../database/db';
import { ExpressionTree } from '../../models/expression-tree';
import { buildExpressionTreeFeatureIdsSubquery } from '../../repositories/expression-evaluation';
import { buildCallerGrantsQuery } from '../../repositories/sql-fragments';
import { ExpressionTreeNormalizationService } from '../../services/expression-tree-normalization-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { SearchFeatureService } from '../../services/search-feature-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { createAssignedFeatureProperty } from '../helpers/test-feature-property-helpers';
import { addTeamMember, createTeam, secureFeature } from '../helpers/test-rbac-helpers';
import { createTestFeature, createTestFeaturesInBulk, createTestSubmission } from '../helpers/test-submission-helpers';

/** Feature type used for the fixtures. Any type with a geometry property would do. */
const FEATURE_TYPE = 'species_observation';

/** A feature type other than FEATURE_TYPE, for evidence reached through the closure. */
const EVIDENCE_FEATURE_TYPE = 'survey';

/** A point in BC, and a tile that contains it. */
const TEST_LNG = -123.36;
const TEST_LAT = 48.43;

/** A zoom below the cluster threshold, so the tile carries the clusters layer. */
const CLUSTER_ZOOM = 8;

/** Identifiers of a feature property, as an expression predicate has to name both. */
interface PropertyIds {
  feature_property_id: number;
  blueprint_feature_type_property_id: number;
}

/**
 * Sort feature ids ascending, without changing the input.
 *
 * @param {number[]} ids - The ids to sort.
 * @return {number[]} A sorted copy.
 */
const sortAscending = (ids: number[]): number[] => [...ids].sort((a, b) => a - b);

/**
 * Create a signed-in user who belongs to no team.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @return {Promise<number>} The new user's system_user_id.
 */
const createUser = async (connection: IDBConnection): Promise<number> => {
  const guid = `tile-test-${randomUUID()}`;
  const result = await connection.sql(
    SQL`
      INSERT INTO "system_user" (user_identity_source_id, user_identifier, user_guid, record_effective_date, create_user)
      SELECT user_identity_source_id, ${guid}, ${guid}, now(), ${connection.systemUserId()}
      FROM user_identity_source
      WHERE record_end_date IS NULL
      LIMIT 1
      RETURNING system_user_id;
    `,
    z.object({ system_user_id: z.number() })
  );

  return result.rows[0].system_user_id;
};

/**
 * Create a security scope whose bitmap holds exactly the given ids, with a wildcard URN.
 *
 * The tile check reads only the stored bitmap, so the ids are whatever the test needs the scope to grant.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number[] | null} featureIds - The ids the bitmap holds, or null for a bitmap that was never built.
 * @return {Promise<string>} The new scope's id.
 */
const createScopeWithFeatureIds = async (connection: IDBConnection, featureIds: number[] | null): Promise<string> => {
  const scope = await connection.sql(
    SQL`
      INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id, feature_ids)
      VALUES (
        ${`tile-test-${randomUUID()}`},
        '*',
        '*',
        '*',
        CASE WHEN ${featureIds}::integer[] IS NULL THEN NULL ELSE rb_build(${featureIds}::integer[]) END
      )
      RETURNING security_scope_id;
    `,
    z.object({ security_scope_id: z.string() })
  );

  return scope.rows[0].security_scope_id;
};

/**
 * Create a security scope that grants one feature: its URN names the feature, and its bitmap holds the feature and
 * its closure descendants, as the bitmap build does for a scope whose URN names that feature.
 *
 * No team holds the scope; {@link holdScopes} gives it to a user.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number} featureId - The feature the scope grants.
 * @return {Promise<string>} The new scope's id.
 */
const createScopeGrantingFeature = async (connection: IDBConnection, featureId: number): Promise<string> => {
  const scope = await connection.sql(
    SQL`
      INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id, feature_ids)
      SELECT
        ${`tile-test-${randomUUID()}`},
        sf.submission_id::text,
        ft.name,
        sf.submission_feature_id::text,
        (
          SELECT rb_build_agg(c.source_submission_feature_id)
          FROM submission_feature_closure c
          WHERE c.target_submission_feature_id = sf.submission_feature_id
            AND c.is_ancestor = true
        )
      FROM submission_feature sf
      JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
      WHERE sf.submission_feature_id = ${featureId}
      RETURNING security_scope_id;
    `,
    z.object({ security_scope_id: z.string() })
  );

  return scope.rows[0].security_scope_id;
};

/**
 * Put a user on a new team that holds the given scopes.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {string[]} scopeIds - The scopes the team holds.
 * @param {number} systemUserId - The user to add to the team.
 * @return {Promise<string>} The new team's id.
 */
const holdScopes = async (connection: IDBConnection, scopeIds: string[], systemUserId: number): Promise<string> => {
  const teamId = await createTeam(connection, `tile-test-team-${randomUUID()}`);

  await addTeamMember(connection, teamId, systemUserId);
  await connection.sql(SQL`
    INSERT INTO team_security_scope (team_id, security_scope_id)
    SELECT ${teamId}, scope_id
    FROM unnest(${scopeIds}::uuid[]) AS scope_id;
  `);

  return teamId;
};

/**
 * Grant a user live access to a secured feature: create a scope whose bitmap grants it, and put the user on a team
 * holding that scope. Returns the ids needed to revoke pieces of the chain.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number} featureId - The feature to grant.
 * @param {number} systemUserId - The user to grant it to.
 * @return {Promise<{ scopeId: string; teamId: string }>} The scope and the team holding it.
 */
const grantFeatureToUser = async (
  connection: IDBConnection,
  featureId: number,
  systemUserId: number
): Promise<{ scopeId: string; teamId: string }> => {
  const scopeId = await createScopeGrantingFeature(connection, featureId);
  const teamId = await holdScopes(connection, [scopeId], systemUserId);

  return { scopeId, teamId };
};

/**
 * Take one id out of a scope's bitmap, leaving the scope, its team and the team's members as they are.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {string} scopeId - The scope to edit.
 * @param {number} featureId - The id to remove.
 * @return {Promise<void>}
 */
const removeFromBitmap = async (connection: IDBConnection, scopeId: string, featureId: number): Promise<void> => {
  await connection.sql(SQL`
    UPDATE security_scope
    SET feature_ids = rb_remove(feature_ids, ${featureId}::integer)
    WHERE security_scope_id = ${scopeId};
  `);
};

/**
 * Write a closure row from one feature to another.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number} sourceId - The source feature.
 * @param {number} targetId - The target feature.
 * @param {boolean} isAncestor - Whether the target is a parent-tree ancestor of the source.
 * @return {Promise<void>}
 */
const addClosureRow = async (
  connection: IDBConnection,
  sourceId: number,
  targetId: number,
  isAncestor: boolean
): Promise<void> => {
  await connection.sql(SQL`
    INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
    VALUES (${sourceId}, ${targetId}, ${isAncestor})
    ON CONFLICT DO NOTHING;
  `);
};

/**
 * Create an EVIDENCE_FEATURE_TYPE feature carrying a number value, referenced by the candidate through a
 * feature-reference closure row (is_ancestor = false). Security does not cascade across that row, so securing the
 * evidence leaves the candidate unsecured, while both evaluators still reach the evidence from the candidate.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number} candidateId - The feature that references the evidence.
 * @param {PropertyIds} property - A number property assigned to EVIDENCE_FEATURE_TYPE.
 * @param {number} value - The evidence's value.
 * @return {Promise<number>} The evidence feature's id.
 */
const createReferencedEvidence = async (
  connection: IDBConnection,
  candidateId: number,
  property: PropertyIds,
  value: number
): Promise<number> => {
  const submissionId = await createTestSubmission(connection);
  const evidenceId = await createTestFeature(connection, submissionId, EVIDENCE_FEATURE_TYPE, { name: 'evidence' });

  await addClosureRow(connection, evidenceId, evidenceId, true);
  await addClosureRow(connection, candidateId, evidenceId, false);
  await connection.sql(SQL`
    INSERT INTO submission_feature_property_number (submission_feature_id, blueprint_feature_type_property_id, value)
    VALUES (${evidenceId}, ${property.blueprint_feature_type_property_id}, ${value});
  `);

  return evidenceId;
};

/**
 * Create a number property assigned to EVIDENCE_FEATURE_TYPE only.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @return {Promise<PropertyIds>} The property and its assignment.
 */
const createEvidenceNumberProperty = async (connection: IDBConnection): Promise<PropertyIds> => {
  const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'number', [
    EVIDENCE_FEATURE_TYPE
  ]);

  return {
    feature_property_id: featurePropertyId,
    blueprint_feature_type_property_id: assignments[EVIDENCE_FEATURE_TYPE]
  };
};

/**
 * The ids of every feature a tile context can see in the tile containing the test point, sorted ascending.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {string} martinContextId - The tile context.
 * @param {number} [zoom=12] - The tile's zoom.
 * @return {Promise<number[]>} The visible feature ids.
 */
const visibleFeatureIds = async (connection: IDBConnection, martinContextId: string, zoom = 12): Promise<number[]> => {
  const result = await connection.sql(
    SQL`
      WITH ctx AS (
        SELECT * FROM martin_context WHERE martin_context_id = ${martinContextId}
      ),
      t AS (
        SELECT
          ${zoom}::integer AS z,
          floor((${TEST_LNG}::double precision + 180.0) / 360.0 * (2 ^ ${zoom}))::integer AS x,
          floor(
            (1.0 - ln(tan(radians(${TEST_LAT}::double precision)) + 1.0 / cos(radians(${TEST_LAT}::double precision))) / pi())
            / 2.0 * (2 ^ ${zoom})
          )::integer AS y
      )
      SELECT DISTINCT v.submission_feature_id
      FROM ctx, t,
      LATERAL biohub.martin_search_visible_geometries(
        ctx.feature_type_id,
        biohub.martin_caller_feature_ids(ctx.system_user_id),
        ctx.expression_id,
        ctx.submission_ids,
        public.ST_Transform(public.ST_TileEnvelope(t.z, t.x, t.y), 4326)
      ) v
      ORDER BY v.submission_feature_id;
    `,
    z.object({ submission_feature_id: z.number() })
  );

  return result.rows.map((row) => row.submission_feature_id);
};

/**
 * The caller's bitmap union as the tiles compute it (`biohub.martin_caller_feature_ids`), sorted ascending.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number | null} systemUserId - The caller, or null for anonymous.
 * @return {Promise<number[] | null>} The ids the union holds, or null when the union is NULL.
 */
const readTileCallerFeatureIds = async (
  connection: IDBConnection,
  systemUserId: number | null
): Promise<number[] | null> => {
  const result = await connection.sql(
    SQL`SELECT rb_to_array(biohub.martin_caller_feature_ids(${systemUserId}::integer)) AS ids;`,
    z.object({ ids: z.array(z.number()).nullable() })
  );
  const ids = result.rows[0].ids;

  return ids === null ? null : sortAscending(ids);
};

/**
 * The caller's bitmap union as the search computes it: `buildCallerGrantsQuery` declared as the `caller_grants`
 * CTE, exactly as the search repositories declare it. Sorted ascending.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number | null} systemUserId - The caller, or null for anonymous.
 * @return {Promise<number[] | null>} The ids the union holds, or null when the union is NULL.
 */
const readSearchCallerFeatureIds = async (
  connection: IDBConnection,
  systemUserId: number | null
): Promise<number[] | null> => {
  const knex = getKnex();
  const query = knex
    .queryBuilder()
    .withMaterialized('caller_grants', buildCallerGrantsQuery(knex, systemUserId))
    .select(knex.raw('rb_to_array(caller_grants.feature_ids) AS ids'))
    .from('caller_grants');
  const result = await connection.knex(query, z.object({ ids: z.array(z.number()).nullable() }));
  const ids = result.rows[0].ids;

  return ids === null ? null : sortAscending(ids);
};

/**
 * Total of every cluster's count in a rendered tile.
 *
 * @param {Buffer} tile - An MVT carrying the clusters layer.
 * @return {number} The sum of `location_count` over the clusters.
 */
const sumClusterCounts = (tile: Buffer): number => {
  const layer = new VectorTile(new Protobuf(tile)).layers.clusters;
  let total = 0;

  for (let index = 0; index < layer.length; index++) {
    total += Number(layer.feature(index).properties.location_count);
  }

  return total;
};

/**
 * Ask the tile access check directly whether a caller may see a feature, with the caller resolved to their bitmap
 * union.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number} featureId - The feature to check.
 * @param {number | null} systemUserId - The caller, or null for anonymous.
 * @return {Promise<boolean>} The result of `biohub.martin_feature_accessible`.
 */
const isFeatureAccessible = async (
  connection: IDBConnection,
  featureId: number,
  systemUserId: number | null
): Promise<boolean> => {
  const result = await connection.sql(
    SQL`
      SELECT biohub.martin_feature_accessible(
        ${featureId}::integer,
        biohub.martin_caller_feature_ids(${systemUserId}::integer)
      ) AS accessible;
    `,
    z.object({ accessible: z.boolean() })
  );

  return result.rows[0].accessible;
};

/**
 * Assert the tiles and the search compute the same bitmap union for a caller, and that it is the expected one.
 *
 * @param {IDBConnection} connection - The test's connection.
 * @param {number | null} systemUserId - The caller, or null for anonymous.
 * @param {number[] | null} expected - The ids the union holds, sorted ascending, or null for a NULL union.
 * @return {Promise<void>}
 */
const expectCallerUnionParity = async (
  connection: IDBConnection,
  systemUserId: number | null,
  expected: number[] | null
): Promise<void> => {
  const fromTiles = await readTileCallerFeatureIds(connection, systemUserId);
  const fromSearch = await readSearchCallerFeatureIds(connection, systemUserId);

  if (expected === null) {
    expect(fromTiles, 'tile union').to.be.null;
    expect(fromSearch, 'search union').to.be.null;
    return;
  }

  expect(fromTiles, 'tile union').to.deep.equal(expected);
  expect(fromSearch, 'search union').to.deep.equal(expected);
};

describe('Tile search function (integration)', function () {
  this.timeout(60000);

  let connection: IDBConnection;
  let featureTypeId: number;
  let geometryProperty: PropertyIds;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();

    const featureType = await connection.sql(
      SQL`SELECT feature_type_id FROM feature_type WHERE name = ${FEATURE_TYPE};`,
      z.object({ feature_type_id: z.number() })
    );
    featureTypeId = featureType.rows[0].feature_type_id;

    const spatial = await resolvePropertyByType('spatial');

    if (!spatial) {
      expect.fail(`no spatial property seeded for ${FEATURE_TYPE}`);
    }

    geometryProperty = spatial;
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
  });

  /**
   * Resolve a property of the feature type under test by its property-type name.
   *
   * Looked up rather than hardcoded: the ids come from reference seed data and are not stable
   * across environments. Returns null when the type has no such property, so a test can skip.
   */
  const resolvePropertyByType = async (typeName: string): Promise<PropertyIds | null> => {
    const result = await connection.sql(
      SQL`
        SELECT fp.feature_property_id, bftp.blueprint_feature_type_property_id
        FROM blueprint b
        JOIN blueprint_feature_type bft
          ON bft.blueprint_id = b.blueprint_id
          AND bft.record_end_date IS NULL
        JOIN blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_id = bft.blueprint_feature_type_id
          AND bftp.record_end_date IS NULL
        JOIN feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
          AND fp.record_end_date IS NULL
        JOIN feature_property_type fpt
          ON fpt.feature_property_type_id = fp.feature_property_type_id
        WHERE b.is_default = true
          AND b.record_end_date IS NULL
          AND bft.feature_type_id = ${featureTypeId}
          AND fpt.name = ${typeName}
        ORDER BY fp.feature_property_id
        LIMIT 1;
      `,
      z.object({ feature_property_id: z.number(), blueprint_feature_type_property_id: z.number() })
    );

    return result.rows[0] ?? null;
  };

  /**
   * Add a point geometry to an existing feature. A feature holds each of its spatial properties as
   * its own geometry row, so this can be called more than once for the same feature.
   */
  const addPointToFeature = async (featureId: number, lng: number, lat: number): Promise<void> => {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_geometry (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (
        ${featureId},
        ${geometryProperty.blueprint_feature_type_property_id},
        public.ST_SetSRID(public.ST_MakePoint(${lng}, ${lat}), 4326)
      );
    `);
  };

  /**
   * Create a feature carrying a point geometry, and its closure self-loop so it is not fail-closed.
   */
  const createFeatureWithPoint = async (lng: number, lat: number, withSelfLoop = true): Promise<number> => {
    const submissionId = await createTestSubmission(connection);
    const featureId = await createTestFeature(connection, submissionId, FEATURE_TYPE, { name: 'tile test' });

    await addPointToFeature(featureId, lng, lat);

    if (withSelfLoop) {
      await connection.sql(SQL`
        INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
        VALUES (${featureId}, ${featureId}, true)
        ON CONFLICT DO NOTHING;
      `);
    }

    return featureId;
  };

  /**
   * Create a tile context row directly, so the SQL can be exercised without the mint endpoint.
   */
  const createContext = async (options: {
    systemUserId?: number | null;
    expressionId?: string | null;
    expiresInSeconds?: number;
    submissionIds?: number[];
  }): Promise<string> => {
    const result = await connection.sql(
      SQL`
        INSERT INTO martin_context (
          context_hash, expression_id, feature_type_id, system_user_id, submission_ids, record_end_date, create_user
        ) VALUES (
          'integration-test',
          ${options.expressionId ?? null},
          ${featureTypeId},
          ${options.systemUserId ?? null},
          ${options.submissionIds ?? null},
          now() + make_interval(secs => ${options.expiresInSeconds ?? 1800}),
          ${connection.systemUserId()}
        )
        RETURNING martin_context_id;
      `,
      z.object({ martin_context_id: z.string() })
    );

    return result.rows[0].martin_context_id;
  };

  /**
   * Ask the tile function for the tile containing the test point, and return the raw bytes.
   */
  const renderTileBytes = async (martinContextId: string | null, zoom = 12): Promise<Buffer | null> => {
    const params = martinContextId === null ? '{}' : JSON.stringify({ context: martinContextId });

    const result = await connection.sql(
      SQL`
        WITH t AS (
          SELECT
            ${zoom}::integer AS z,
            floor((${TEST_LNG}::double precision + 180.0) / 360.0 * (2 ^ ${zoom}))::integer AS x,
            floor(
              (1.0 - ln(tan(radians(${TEST_LAT}::double precision)) + 1.0 / cos(radians(${TEST_LAT}::double precision))) / pi())
              / 2.0 * (2 ^ ${zoom})
            )::integer AS y
        )
        SELECT biohub.martin_search(t.z, t.x, t.y, ${params}::json) AS tile FROM t;
      `,
      z.object({ tile: z.any() })
    );

    return result.rows[0].tile ?? null;
  };

  /**
   * Ask the tile function for the tile containing the test point, and report its size.
   */
  const renderTile = async (martinContextId: string | null, zoom = 12): Promise<number | null> => {
    const tile = await renderTileBytes(martinContextId, zoom);

    return tile ? tile.length : null;
  };

  /**
   * Decode an MVT into its layers: each feature as its MVT feature id plus decoded properties.
   */
  const decodeTile = (
    tile: Buffer
  ): Record<string, { id: number | undefined; properties: Record<string, unknown> }[]> => {
    const vectorTile = new VectorTile(new Protobuf(tile));
    const layers: Record<string, { id: number | undefined; properties: Record<string, unknown> }[]> = {};

    for (const [name, layer] of Object.entries(vectorTile.layers)) {
      layers[name] = [];

      for (let index = 0; index < layer.length; index++) {
        const feature = layer.feature(index);
        layers[name].push({ id: feature.id, properties: feature.properties });
      }
    }

    return layers;
  };

  /**
   * Ask the resolver directly whether a context can see a specific feature, with the context's caller resolved to
   * their bitmap union as martin_search resolves it.
   *
   * @param {string} martinContextId - The tile context.
   * @param {number} featureId - The feature to look for.
   * @param {number} [zoom=12] - The tile's zoom.
   * @return {Promise<boolean>} Whether the tile containing the test point shows the feature.
   */
  const canSee = async (martinContextId: string, featureId: number, zoom = 12): Promise<boolean> => {
    const result = await connection.sql(
      SQL`
        WITH ctx AS (
          SELECT * FROM martin_context WHERE martin_context_id = ${martinContextId}
        ),
        t AS (
          SELECT
            ${zoom}::integer AS z,
            floor((${TEST_LNG}::double precision + 180.0) / 360.0 * (2 ^ ${zoom}))::integer AS x,
            floor(
              (1.0 - ln(tan(radians(${TEST_LAT}::double precision)) + 1.0 / cos(radians(${TEST_LAT}::double precision))) / pi())
              / 2.0 * (2 ^ ${zoom})
            )::integer AS y
        )
        SELECT count(*)::integer AS visible
        FROM ctx, t,
        LATERAL biohub.martin_search_visible_geometries(
          ctx.feature_type_id,
          biohub.martin_caller_feature_ids(ctx.system_user_id),
          ctx.expression_id,
          ctx.submission_ids,
          public.ST_Transform(public.ST_TileEnvelope(t.z, t.x, t.y), 4326)
        ) v
        WHERE v.submission_feature_id = ${featureId};
      `,
      z.object({ visible: z.number() })
    );

    return result.rows[0].visible > 0;
  };

  /** Insert a typed number property value on a feature. */
  const setNumberValue = async (featureId: number, property: PropertyIds, value: number): Promise<void> => {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_number (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
    `);
  };

  const predicate = (property: PropertyIds, operator: string, value?: unknown): ExpressionTree['clauses'][0] => ({
    type: 'predicate',
    feature_property_id: property.feature_property_id,
    blueprint_feature_type_property_id: property.blueprint_feature_type_property_id,
    operator: operator as never,
    value
  });

  const tree = (operator: 'AND' | 'OR', clauses: ExpressionTree['clauses']): ExpressionTree => ({
    type: 'expression',
    operator,
    clauses
  });

  /**
   * Persist an expression matching only features whose sentinel number property equals `value`, and
   * create a context evaluating it. Isolates a test's fixtures from whatever else the database holds.
   */
  const createSentinelContext = async (sentinelValue: number): Promise<string> => {
    const numberProperty = await resolvePropertyByType('number');

    if (!numberProperty) {
      expect.fail('the sentinel-context tests need a number property on the feature type');
    }

    const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree(
      tree('AND', [predicate(numberProperty, 'Equals', sentinelValue)])
    );

    return createContext({ expressionId: expression_id });
  };

  /**
   * Assert the SQL evaluator and the TypeScript search evaluator agree on which of the given
   * features match the expression for a caller — and that the outcome is the expected one.
   *
   * This is the divergence guard: the map's per-tile evaluation and the table view's set-based
   * evaluation are separate implementations of the same semantics, and every operator family goes
   * through here so a drift in either fails loudly. The SQL evaluator receives the caller's bitmap
   * union from biohub.martin_caller_feature_ids, as martin_search passes it; the TypeScript evaluator
   * declares caller_grants from buildCallerGrantsQuery itself.
   *
   * @param {ExpressionTree} expressionTree - The expression to evaluate.
   * @param {number[]} featureIds - The candidates to evaluate it on.
   * @param {number[]} expectedMatches - The candidates both evaluators must match.
   * @param {number | null} [systemUserId=null] - The caller, or null for anonymous.
   * @return {Promise<void>}
   */
  const expectParity = async (
    expressionTree: ExpressionTree,
    featureIds: number[],
    expectedMatches: number[],
    systemUserId: number | null = null
  ): Promise<void> => {
    const expressionTreeNormalizationService = new ExpressionTreeNormalizationService(connection);
    const normalized = await expressionTreeNormalizationService.normalize(expressionTree);

    // The TypeScript evaluator, exactly as the search endpoint composes it.
    const subquery = buildExpressionTreeFeatureIdsSubquery(FEATURE_TYPE, normalized, systemUserId).whereIn(
      'submission_feature_id',
      featureIds
    );
    const tsResult = await connection.knex(subquery, z.object({ submission_feature_id: z.number() }));
    const tsMatches = sortAscending(tsResult.rows.map((row) => row.submission_feature_id));

    // The SQL evaluator, via the persisted expression.
    const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree(expressionTree);
    const callerFeatureIds =
      systemUserId === null
        ? SQL`NULL::public.roaringbitmap`
        : SQL`biohub.martin_caller_feature_ids(${systemUserId}::integer)`;

    const pgMatches: number[] = [];

    for (const featureId of featureIds) {
      const result = await connection.sql(
        SQL`SELECT biohub.martin_expression_matches(${expression_id}, ${featureId}, ${featureTypeId}, `
          .append(callerFeatureIds)
          .append(SQL`) AS matches;`),
        z.object({ matches: z.boolean() })
      );

      if (result.rows[0].matches) {
        pgMatches.push(featureId);
      }
    }

    const expected = sortAscending(expectedMatches);

    expect(sortAscending(pgMatches), 'SQL evaluator result').to.deep.equal(expected);
    expect(tsMatches, 'TypeScript evaluator result').to.deep.equal(expected);
  };

  describe('submission scope', () => {
    const search = async (submissionIds: number[], expression?: ExpressionTree, systemUserId: number | null = null) => {
      const service = new SearchFeatureService(connection);
      const securityContext: SearchFeatureSecurityContext =
        systemUserId == null ? { type: 'anonymous' } : { type: 'user', systemUserId };
      const result = await service.searchFeaturesByExpressionTreeWithMetadata(
        FEATURE_TYPE,
        expression ?? null,
        undefined,
        securityContext,
        { submissionIds }
      );
      const count = await service.countSearchFeaturesByExpressionTree(
        FEATURE_TYPE,
        expression ?? null,
        securityContext,
        {
          submissionIds
        }
      );
      return { ...result, count };
    };

    const submissionOf = async (featureId: number): Promise<number> => {
      const result = await connection.sql(SQL`
        SELECT submission_id FROM submission_feature WHERE submission_feature_id = ${featureId};
      `);
      return result.rows[0].submission_id;
    };

    it('keeps rows, counts, secured indicators and tiles within the submission scope', async () => {
      const included = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const outside = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const hiddenOutside = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, hiddenOutside);
      const submissionIds = [await submissionOf(included)];
      const result = await search(submissionIds);
      const limited = await new SearchFeatureService(connection).searchFeaturesByExpressionTreeWithMetadata(
        FEATURE_TYPE,
        null,
        { limit: 1, sort: 'create_date', order: 'desc' },
        { type: 'anonymous' },
        { submissionIds }
      );
      expect(limited.features.map((feature) => feature.submission_feature_id)).to.eql([included]);
      expect(result.features.map((feature) => feature.submission_feature_id)).to.eql([included]);
      expect(result.count).to.equal(1);
      expect(result.properties.map((property) => property.feature_property_id)).to.include(
        geometryProperty.feature_property_id
      );
      expect(result.has_inaccessible_secured_features).to.equal(false);
      const context = await createContext({ submissionIds });
      expect(await canSee(context, included)).to.equal(true);
      expect(await canSee(context, outside)).to.equal(false);
      expect(await canSee(context, hiddenOutside)).to.equal(false);
      const tile = await renderTileBytes(context);
      expect(tile).to.not.equal(null);
      expect(Object.values(decodeTile(tile!)).flat()).to.have.length(1);
    });

    it('combines multiple submissions with expressions and live authorization', async () => {
      const first = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const secured = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const outside = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const nonMatching = await createTestFeature(connection, await submissionOf(first), FEATURE_TYPE, {
        name: 'non-matching'
      });
      await addPointToFeature(nonMatching, TEST_LNG, TEST_LAT);
      await connection.sql(SQL`
        INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
        VALUES (${nonMatching}, ${nonMatching}, true);
      `);
      const numberProperty = await resolvePropertyByType('number');
      expect(numberProperty, 'seeded number property').to.not.equal(null);
      for (const feature of [first, secured, outside]) {
        await setNumberValue(feature, numberProperty!, 17);
      }
      await setNumberValue(nonMatching, numberProperty!, 99);
      await secureFeature(connection, secured);
      const systemUserId = connection.systemUserId();
      await grantFeatureToUser(connection, secured, systemUserId);
      const submissionIds = [await submissionOf(first), await submissionOf(secured)];
      const expression = tree('AND', [predicate(numberProperty!, 'Equals', 17)]);
      const normalized = await new ExpressionTreeNormalizationService(connection).normalize(expression);
      const { expression_id } = await new ExpressionTreeService(connection).writeNormalizedExpressionTree(normalized);
      for (const caller of [null, systemUserId]) {
        const result = await search(submissionIds, expression, caller);
        expect(result.features.map((feature) => feature.submission_feature_id)).to.have.members(
          caller === null ? [first] : [first, secured]
        );
        expect(result.count).to.equal(caller === null ? 1 : 2);
        expect(result.has_inaccessible_secured_features).to.equal(caller === null);
        const context = await createContext({ submissionIds, systemUserId: caller, expressionId: expression_id });
        expect(await canSee(context, first)).to.equal(true);
        expect(await canSee(context, secured)).to.equal(caller !== null);
        expect(await canSee(context, outside)).to.equal(false);
        expect(await canSee(context, nonMatching)).to.equal(false);
        const tile = await renderTileBytes(context);
        expect(tile).to.not.equal(null);
        expect(Object.values(decodeTile(tile!)).flat()).to.have.length(caller === null ? 1 : 2);
      }
    });

    it('excludes superseded features from submission-scoped and unscoped tiles', async () => {
      const superseded = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const submissionId = await submissionOf(superseded);
      const successor = await createTestFeature(connection, submissionId, FEATURE_TYPE, { name: 'successor' });
      await addPointToFeature(successor, TEST_LNG, TEST_LAT);
      // Approval ends and links the predecessor; the closure rebuild then holds only the current successor.
      await connection.sql(SQL`
        UPDATE submission_feature
        SET record_end_date = now(), successor_submission_feature_id = ${successor}
        WHERE submission_feature_id = ${superseded};
      `);
      await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);

      for (const context of [await createContext({ submissionIds: [submissionId] }), await createContext({})]) {
        expect(await canSee(context, superseded)).to.equal(false);
        expect(await canSee(context, successor)).to.equal(true);
      }
    });

    it('returns no scoped results when the submission closure is missing', async () => {
      const feature = await createFeatureWithPoint(TEST_LNG, TEST_LAT, false);
      const submissionIds = [await submissionOf(feature)];
      const result = await search(submissionIds);
      expect(result.features).to.eql([]);
      expect(result.count).to.equal(0);
      // Property definitions are type metadata, independent of the scoped results.
      expect(result.properties).not.to.be.empty;
      expect(result.has_inaccessible_secured_features).to.equal(false);
      const context = await createContext({ submissionIds });
      expect(await canSee(context, feature)).to.equal(false);
      expect(await renderTile(context)).to.satisfy((size: number | null) => size === null || size === 0);
    });
  });

  describe('context resolution', () => {
    it('returns nothing when the context id is missing', async () => {
      expect(await renderTile(null)).to.be.null;
    });

    it('returns nothing when the context id is not a uuid', async () => {
      const result = await connection.sql(
        SQL`SELECT biohub.martin_search(12, 1, 1, '{"context":"not-a-uuid"}'::json) AS tile;`,
        z.object({ tile: z.any() })
      );

      expect(result.rows[0].tile).to.be.null;
    });

    it('returns nothing for an unknown context id', async () => {
      expect(await renderTile('99999999-9999-9999-9999-999999999999')).to.be.null;
    });

    it('returns nothing once the context has expired', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await createContext({ expiresInSeconds: -60 });

      expect(await renderTile(contextId)).to.be.null;
    });
  });

  describe('anonymous access', () => {
    it('includes an unsecured feature', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await createContext({});

      expect(await canSee(contextId, featureId)).to.be.true;
      expect(await renderTile(contextId)).to.be.greaterThan(0);
    });

    it('excludes a secured feature', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);
      const contextId = await createContext({});

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('excludes a feature whose closure is missing (fails closed)', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT, false);
      const contextId = await createContext({});

      expect(await canSee(contextId, featureId)).to.be.false;
    });
  });

  describe('live user access', () => {
    it('includes a secured feature for a member of a team holding a scope whose bitmap grants it', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);

      const systemUserId = connection.systemUserId();
      await grantFeatureToUser(connection, featureId, systemUserId);

      const contextId = await createContext({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.true;
    });

    it('excludes a secured feature for a user with no relevant membership', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);
      // The scope's bitmap grants the feature, but no team of this user's holds the scope.
      await createScopeGrantingFeature(connection, featureId);

      const contextId = await createContext({ systemUserId: connection.systemUserId() });

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('drops a secured feature as soon as the membership is revoked, without re-minting', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);

      const systemUserId = connection.systemUserId();
      const { teamId } = await grantFeatureToUser(connection, featureId, systemUserId);

      const contextId = await createContext({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.true;

      // The context is untouched: only the membership changes. Under a mint-time snapshot this
      // would keep serving until the context expired; live evaluation drops it immediately.
      await connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${teamId} AND system_user_id = ${systemUserId};
      `);

      expect(await canSee(contextId, featureId)).to.be.false;
    });
  });

  describe('scope bitmaps', () => {
    it('follows the bitmap: taking the id out of a held scope hides the feature, with the team unchanged', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);
      const systemUserId = await createUser(connection);
      const { scopeId } = await grantFeatureToUser(connection, featureId, systemUserId);
      const contextId = await createContext({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.true;

      await removeFromBitmap(connection, scopeId, featureId);

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('grants nothing through a held scope whose bitmap is NULL', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);
      const systemUserId = await createUser(connection);
      const { scopeId } = await grantFeatureToUser(connection, featureId, systemUserId);
      const contextId = await createContext({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.true;

      await connection.sql(SQL`
        UPDATE security_scope SET feature_ids = NULL WHERE security_scope_id = ${scopeId};
      `);

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('grants nothing for a bitmap id whose feature has no closure self-loop', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT, false);
      await secureFeature(connection, featureId);
      const systemUserId = await createUser(connection);
      await holdScopes(connection, [await createScopeWithFeatureIds(connection, [featureId])], systemUserId);
      const contextId = await createContext({ systemUserId });

      expect(await isFeatureAccessible(connection, featureId, systemUserId)).to.be.false;
      expect(await canSee(contextId, featureId)).to.be.false;

      // The same bitmap grants the feature once its self-loop exists.
      await addClosureRow(connection, featureId, featureId, true);

      expect(await isFeatureAccessible(connection, featureId, systemUserId)).to.be.true;
      expect(await canSee(contextId, featureId)).to.be.true;
    });

    it('drops a secured feature as soon as the team is ended, without re-minting', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);
      const systemUserId = await createUser(connection);
      const { teamId } = await grantFeatureToUser(connection, featureId, systemUserId);
      const contextId = await createContext({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.true;

      await connection.sql(SQL`
        UPDATE team SET record_end_date = now() WHERE team_id = ${teamId};
      `);

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it("drops a secured feature as soon as the team's link to the scope is removed, without re-minting", async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);
      const systemUserId = await createUser(connection);
      const { scopeId, teamId } = await grantFeatureToUser(connection, featureId, systemUserId);
      const contextId = await createContext({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.true;

      await connection.sql(SQL`
        DELETE FROM team_security_scope WHERE team_id = ${teamId} AND security_scope_id = ${scopeId};
      `);

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('shows exactly the granted and unsecured features to callers holding 1,000, 3 and no scopes', async function () {
      this.timeout(120000);

      const MANY_SCOPES = 1000;
      const FEW_SCOPES = 3;
      const UNGRANTED = 20;
      const UNSECURED = 20;

      const submissionId = await createTestSubmission(connection);
      const allIds = sortAscending(
        await createTestFeaturesInBulk(connection, submissionId, FEATURE_TYPE, MANY_SCOPES + UNGRANTED + UNSECURED)
      );
      const grantedIds = allIds.slice(0, MANY_SCOPES);
      const ungrantedIds = allIds.slice(MANY_SCOPES, MANY_SCOPES + UNGRANTED);
      const unsecuredIds = allIds.slice(MANY_SCOPES + UNGRANTED);

      // Every feature sits on the test point, so one tile and one cluster cell hold them all.
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_geometry (submission_feature_id, blueprint_feature_type_property_id, value)
        SELECT
          feature.id,
          ${geometryProperty.blueprint_feature_type_property_id},
          public.ST_SetSRID(public.ST_MakePoint(${TEST_LNG}::double precision, ${TEST_LAT}::double precision), 4326)
        FROM unnest(${allIds}::integer[]) AS feature(id);
      `);
      await connection.sql(SQL`
        INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
        SELECT feature.id, feature.id, true
        FROM unnest(${allIds}::integer[]) AS feature(id);
      `);
      await connection.sql(SQL`
        INSERT INTO submission_feature_security (submission_feature_id, security_rule_id, create_user)
        SELECT feature.id, 1, ${connection.systemUserId()}
        FROM unnest(${[...grantedIds, ...ungrantedIds]}::integer[]) AS feature(id);
      `);

      // One scope per granted feature, its URN naming that feature and its bitmap holding it.
      const scopes = await connection.sql(
        SQL`
          INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id, feature_ids)
          SELECT
            ${`tile-test-${randomUUID()}-`}::text || feature.id::text,
            ${String(submissionId)},
            ${FEATURE_TYPE},
            feature.id::text,
            rb_build(ARRAY[feature.id])
          FROM unnest(${grantedIds}::integer[]) AS feature(id)
          RETURNING security_scope_id, urn_feature_id;
        `,
        z.object({ security_scope_id: z.string(), urn_feature_id: z.string() })
      );
      const fewGrantedIds = grantedIds.slice(0, FEW_SCOPES);

      const manyScopesUser = await createUser(connection);
      const manyScopesTeam = await holdScopes(
        connection,
        scopes.rows.map((row) => row.security_scope_id),
        manyScopesUser
      );
      const fewScopesUser = await createUser(connection);
      await holdScopes(
        connection,
        scopes.rows
          .filter((row) => fewGrantedIds.includes(Number(row.urn_feature_id)))
          .map((row) => row.security_scope_id),
        fewScopesUser
      );
      const noScopesUser = await createUser(connection);

      const heldScopes = await connection.sql(
        SQL`SELECT count(*)::integer AS count FROM team_security_scope WHERE team_id = ${manyScopesTeam};`,
        z.object({ count: z.number() })
      );
      expect(heldScopes.rows[0].count, 'fixture: one team holds 1,000 scopes').to.equal(MANY_SCOPES);

      const callers: { name: string; systemUserId: number | null; expected: number[] }[] = [
        {
          name: '1,000 scopes',
          systemUserId: manyScopesUser,
          expected: sortAscending([...grantedIds, ...unsecuredIds])
        },
        { name: '3 scopes', systemUserId: fewScopesUser, expected: sortAscending([...fewGrantedIds, ...unsecuredIds]) },
        { name: 'no scopes', systemUserId: noScopesUser, expected: unsecuredIds },
        { name: 'anonymous', systemUserId: null, expected: unsecuredIds }
      ];

      for (const caller of callers) {
        const contextId = await createContext({ systemUserId: caller.systemUserId, submissionIds: [submissionId] });

        expect(await visibleFeatureIds(connection, contextId), `${caller.name}: visible features`).to.deep.equal(
          caller.expected
        );

        const clustered = await renderTileBytes(contextId, CLUSTER_ZOOM);

        expect(clustered, `${caller.name}: cluster tile`).to.not.be.null;
        expect(sumClusterCounts(clustered as Buffer), `${caller.name}: clustered count`).to.equal(
          caller.expected.length
        );
      }
    });
  });

  describe('caller bitmap union', () => {
    it('is NULL for an anonymous caller', async () => {
      await expectCallerUnionParity(connection, null, null);
    });

    it('is NULL for a user in no team', async () => {
      await expectCallerUnionParity(connection, await createUser(connection), null);
    });

    it('is NULL for a user whose only team is ended', async () => {
      const systemUserId = await createUser(connection);
      const teamId = await holdScopes(connection, [await createScopeWithFeatureIds(connection, [201])], systemUserId);
      await connection.sql(SQL`UPDATE team SET record_end_date = now() WHERE team_id = ${teamId};`);

      await expectCallerUnionParity(connection, systemUserId, null);
    });

    it('is NULL for a user whose only membership is ended', async () => {
      const systemUserId = await createUser(connection);
      const teamId = await holdScopes(connection, [await createScopeWithFeatureIds(connection, [301])], systemUserId);
      await connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${teamId} AND system_user_id = ${systemUserId};
      `);

      await expectCallerUnionParity(connection, systemUserId, null);
    });

    it('is the union of every scope held across two teams, skipping a NULL bitmap', async () => {
      const systemUserId = await createUser(connection);
      // The union reads only the stored bitmaps, so the ids need not name features.
      const first = await createScopeWithFeatureIds(connection, [401, 402]);
      const shared = await createScopeWithFeatureIds(connection, [403]);
      const third = await createScopeWithFeatureIds(connection, [402, 404]);
      const unbuilt = await createScopeWithFeatureIds(connection, null);

      await holdScopes(connection, [first, shared], systemUserId);
      await holdScopes(connection, [shared, third, unbuilt], systemUserId);

      await expectCallerUnionParity(connection, systemUserId, [401, 402, 403, 404]);
    });
  });

  describe('serve-time evaluation', () => {
    it('drops a feature from tiles as soon as it is secured, without re-minting', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await createContext({});

      expect(await canSee(contextId, featureId)).to.be.true;

      // The context is untouched: only the feature's security changes.
      await secureFeature(connection, featureId);

      expect(await canSee(contextId, featureId)).to.be.false;
    });
  });

  describe('expression evaluation', () => {
    const setStringValue = async (featureId: number, property: PropertyIds, value: string): Promise<void> => {
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
      `);
    };

    const setParagraphValue = async (featureId: number, property: PropertyIds, value: string): Promise<void> => {
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_paragraph (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
      `);
    };

    const setTimestampValue = async (featureId: number, property: PropertyIds, isoDate: string): Promise<void> => {
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_timestamp (
          submission_feature_id, blueprint_feature_type_property_id, date_value, time_value
        )
        VALUES (
          ${featureId}, ${property.blueprint_feature_type_property_id}, ${isoDate}::date, '00:00:00'::time
        );
      `);
    };

    const setBooleanValue = async (featureId: number, property: PropertyIds, value: boolean): Promise<void> => {
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_boolean (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
      `);
    };

    it('applies a persisted expression to tiles, and a NULL expression browses all', async function () {
      const numberProperty = await resolvePropertyByType('number');

      if (!numberProperty) {
        this.skip();
      }

      const matching = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const other = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT + 0.0005);

      await setNumberValue(matching, numberProperty, 50);
      await setNumberValue(other, numberProperty, 5);

      const search = tree('AND', [predicate(numberProperty, 'GreaterThanOrEqual', 10)]);
      const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree(search);

      const filtered = await createContext({ expressionId: expression_id });
      const browseAll = await createContext({});

      expect(await canSee(filtered, matching)).to.be.true;
      expect(await canSee(filtered, other)).to.be.false;

      expect(await canSee(browseAll, matching)).to.be.true;
      expect(await canSee(browseAll, other)).to.be.true;
    });

    it('discards secured evidence before evaluating, exactly as the search does', async function () {
      const numberProperty = await resolvePropertyByType('number');

      if (!numberProperty) {
        this.skip();
      }

      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await setNumberValue(featureId, numberProperty, 50);
      await secureFeature(connection, featureId);

      // The feature's own property row is its evidence; secured evidence must not match for an
      // anonymous caller even before the anchor-level filter is considered.
      await expectParity(tree('AND', [predicate(numberProperty, 'GreaterThanOrEqual', 10)]), [featureId], []);
    });

    it('counts secured evidence of another type only when its id is in the caller bitmap', async () => {
      const evidenceProperty = await createEvidenceNumberProperty(connection);
      const candidateId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const evidenceId = await createReferencedEvidence(connection, candidateId, evidenceProperty, 42);
      await secureFeature(connection, evidenceId);

      const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree(
        tree('AND', [predicate(evidenceProperty, 'Equals', 42)])
      );

      const grantedUser = await createUser(connection);
      const { scopeId } = await grantFeatureToUser(connection, evidenceId, grantedUser);
      // This user's bitmap holds the candidate, but not the evidence.
      const otherUser = await createUser(connection);
      await holdScopes(connection, [await createScopeWithFeatureIds(connection, [candidateId])], otherUser);

      const granted = await createContext({ systemUserId: grantedUser, expressionId: expression_id });
      const ungranted = await createContext({ systemUserId: otherUser, expressionId: expression_id });
      const anonymous = await createContext({ expressionId: expression_id });

      expect(await canSee(await createContext({}), candidateId), 'fixture: the candidate is unsecured').to.be.true;
      expect(await canSee(granted, candidateId)).to.be.true;
      expect(await canSee(ungranted, candidateId)).to.be.false;
      expect(await canSee(anonymous, candidateId)).to.be.false;

      await removeFromBitmap(connection, scopeId, evidenceId);

      expect(await canSee(granted, candidateId)).to.be.false;
    });

    it('agrees with the search evaluator for a signed-in caller', async function () {
      const numberProperty = await resolvePropertyByType('number');

      if (!numberProperty) {
        this.skip();
      }

      const evidenceProperty = await createEvidenceNumberProperty(connection);

      // Same-type evidence: each candidate's own value.
      const grantedSecured = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const deniedSecured = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT);
      const unsecured = await createFeatureWithPoint(TEST_LNG, TEST_LAT + 0.0005);

      for (const featureId of [grantedSecured, deniedSecured, unsecured]) {
        await setNumberValue(featureId, numberProperty, 50);
      }

      await secureFeature(connection, grantedSecured);
      await secureFeature(connection, deniedSecured);

      // Cross-type evidence: a secured feature of another type, reached from an unsecured candidate.
      const grantedReference = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT + 0.0005);
      const deniedReference = await createFeatureWithPoint(TEST_LNG - 0.0005, TEST_LAT);
      const grantedEvidence = await createReferencedEvidence(connection, grantedReference, evidenceProperty, 42);
      const deniedEvidence = await createReferencedEvidence(connection, deniedReference, evidenceProperty, 42);

      await secureFeature(connection, grantedEvidence);
      await secureFeature(connection, deniedEvidence);

      const systemUserId = await createUser(connection);
      await holdScopes(
        connection,
        [await createScopeWithFeatureIds(connection, [grantedSecured, grantedEvidence])],
        systemUserId
      );

      const sameType = tree('AND', [predicate(numberProperty, 'GreaterThanOrEqual', 10)]);
      const crossType = tree('AND', [predicate(evidenceProperty, 'Equals', 42)]);
      const sameTypeCandidates = [grantedSecured, deniedSecured, unsecured];
      const crossTypeCandidates = [grantedReference, deniedReference];

      await expectParity(sameType, sameTypeCandidates, [grantedSecured, unsecured], systemUserId);
      await expectParity(crossType, crossTypeCandidates, [grantedReference], systemUserId);
      await expectParity(sameType, sameTypeCandidates, [unsecured]);
      await expectParity(crossType, crossTypeCandidates, []);
    });

    describe('operator parity with the search evaluator', () => {
      it('number operators', async function () {
        const numberProperty = await resolvePropertyByType('number');

        if (!numberProperty) {
          this.skip();
        }

        const low = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
        const high = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT);
        const bare = await createFeatureWithPoint(TEST_LNG, TEST_LAT + 0.0005);

        await setNumberValue(low, numberProperty, 5);
        await setNumberValue(high, numberProperty, 50);

        const all = [low, high, bare];

        await expectParity(tree('AND', [predicate(numberProperty, 'Equals', 50)]), all, [high]);
        await expectParity(tree('AND', [predicate(numberProperty, 'GreaterThan', 10)]), all, [high]);
        await expectParity(tree('AND', [predicate(numberProperty, 'LessThanOrEqual', 5)]), all, [low]);
        // Feature-level NotEquals: carries the property, with no row equal to the value. The bare
        // feature has no row at all, so it must not match either.
        await expectParity(tree('AND', [predicate(numberProperty, 'NotEquals', 50)]), all, [low]);
        await expectParity(tree('AND', [predicate(numberProperty, 'Exists')]), all, [low, high]);
      });

      it('string operators', async function () {
        const stringProperty = await resolvePropertyByType('string');

        if (!stringProperty) {
          this.skip();
        }

        const caribou = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
        const moose = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT);

        await setStringValue(caribou, stringProperty, 'Woodland Caribou');
        await setStringValue(moose, stringProperty, 'Moose');

        const all = [caribou, moose];

        await expectParity(tree('AND', [predicate(stringProperty, 'Equals', 'Moose')]), all, [moose]);
        await expectParity(tree('AND', [predicate(stringProperty, 'Contains', 'caribou')]), all, [caribou]);
        await expectParity(tree('AND', [predicate(stringProperty, 'StartsWith', 'wood')]), all, [caribou]);
        await expectParity(tree('AND', [predicate(stringProperty, 'EndsWith', 'bou')]), all, [caribou]);
        await expectParity(tree('AND', [predicate(stringProperty, 'NotEquals', 'Moose')]), all, [caribou]);
      });

      it('paragraph operators', async () => {
        const { featurePropertyId, assignments } = await createAssignedFeatureProperty(connection, 'paragraph', [
          FEATURE_TYPE
        ]);
        const paragraphProperty: PropertyIds = {
          feature_property_id: featurePropertyId,
          blueprint_feature_type_property_id: assignments[FEATURE_TYPE]
        };

        // The caribou notes exceed the 250-character string limit; the moose notes stay within the predicate value
        // limit so equality can target them.
        const caribouNotes = `Woodland Caribou ${'tracked along the ridge. '.repeat(15)}near the lake`;
        const mooseNotes = 'Moose browsing in the willow flats at dusk';

        const caribou = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
        const moose = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT);
        const bare = await createFeatureWithPoint(TEST_LNG, TEST_LAT + 0.0005);

        await setParagraphValue(caribou, paragraphProperty, caribouNotes);
        await setParagraphValue(moose, paragraphProperty, mooseNotes);

        const all = [caribou, moose, bare];

        await expectParity(tree('AND', [predicate(paragraphProperty, 'Equals', mooseNotes)]), all, [moose]);
        await expectParity(tree('AND', [predicate(paragraphProperty, 'Contains', 'ridge')]), all, [caribou]);
        await expectParity(tree('AND', [predicate(paragraphProperty, 'StartsWith', 'wood')]), all, [caribou]);
        await expectParity(tree('AND', [predicate(paragraphProperty, 'EndsWith', 'dusk')]), all, [moose]);
        await expectParity(tree('AND', [predicate(paragraphProperty, 'NotEquals', mooseNotes)]), all, [caribou]);
        await expectParity(tree('AND', [predicate(paragraphProperty, 'Exists')]), all, [caribou, moose]);
      });

      it('timestamp operators', async function () {
        const datetimeProperty = await resolvePropertyByType('datetime');

        if (!datetimeProperty) {
          this.skip();
        }

        const early = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
        const late = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT);

        await setTimestampValue(early, datetimeProperty, '2020-01-15');
        await setTimestampValue(late, datetimeProperty, '2024-06-30');

        const all = [early, late];

        // The API-level tree carries datetime values as scalar strings; the validator splits them.
        await expectParity(tree('AND', [predicate(datetimeProperty, 'OnDate', '2020-01-15')]), all, [early]);
        await expectParity(tree('AND', [predicate(datetimeProperty, 'Before', '2022-01-01')]), all, [early]);
        await expectParity(tree('AND', [predicate(datetimeProperty, 'After', '2022-01-01')]), all, [late]);
      });

      it('boolean operators', async function () {
        const booleanProperty = await resolvePropertyByType('boolean');

        if (!booleanProperty) {
          this.skip();
        }

        const yes = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
        const no = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT);

        await setBooleanValue(yes, booleanProperty, true);
        await setBooleanValue(no, booleanProperty, false);

        const all = [yes, no];

        await expectParity(tree('AND', [predicate(booleanProperty, 'Equals', true)]), all, [yes]);
      });

      it('geometry operators', async function () {
        const near = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
        const far = await createFeatureWithPoint(TEST_LNG + 5, TEST_LAT + 3);

        const aroundTestPoint = {
          type: 'Polygon',
          coordinates: [
            [
              [TEST_LNG - 0.01, TEST_LAT - 0.01],
              [TEST_LNG + 0.01, TEST_LAT - 0.01],
              [TEST_LNG + 0.01, TEST_LAT + 0.01],
              [TEST_LNG - 0.01, TEST_LAT + 0.01],
              [TEST_LNG - 0.01, TEST_LAT - 0.01]
            ]
          ]
        };

        const all = [near, far];

        await expectParity(tree('AND', [predicate(geometryProperty, 'Intersects', aroundTestPoint)]), all, [near]);
        await expectParity(tree('AND', [predicate(geometryProperty, 'Within', aroundTestPoint)]), all, [near]);
      });

      it('logical composition', async function () {
        const numberProperty = await resolvePropertyByType('number');
        const stringProperty = await resolvePropertyByType('string');

        if (!numberProperty || !stringProperty) {
          this.skip();
        }

        const both = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
        const onlyNumber = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT);
        const neither = await createFeatureWithPoint(TEST_LNG, TEST_LAT + 0.0005);

        await setNumberValue(both, numberProperty, 50);
        await setStringValue(both, stringProperty, 'Caribou');
        await setNumberValue(onlyNumber, numberProperty, 50);
        await setStringValue(onlyNumber, stringProperty, 'Moose');

        const all = [both, onlyNumber, neither];

        await expectParity(
          tree('AND', [predicate(numberProperty, 'GreaterThan', 10), predicate(stringProperty, 'Contains', 'caribou')]),
          all,
          [both]
        );

        await expectParity(
          tree('OR', [predicate(numberProperty, 'GreaterThan', 10), predicate(stringProperty, 'Contains', 'caribou')]),
          all,
          [both, onlyNumber]
        );

        // Nested: number > 10 AND (caribou OR moose).
        await expectParity(
          {
            type: 'expression',
            operator: 'AND',
            clauses: [
              predicate(numberProperty, 'GreaterThan', 10),
              tree('OR', [
                predicate(stringProperty, 'Contains', 'caribou'),
                predicate(stringProperty, 'Contains', 'moose')
              ])
            ]
          },
          all,
          [both, onlyNumber]
        );
      });
    });
  });

  describe('geometry handling', () => {
    it('still renders geometry just outside the tile, so strokes are not clipped at the edge', async () => {
      // ST_AsMVTGeom draws into a buffer beyond the tile, so a feature sitting just outside the
      // exact bounds still contributes to what this tile shows. Selecting candidates on the exact
      // envelope would drop it before rendering and clip geometry at every tile seam. Asserted
      // through martin_search itself, since that is where the candidate envelope is expanded.
      const zoom = 12;
      const contextId = await createContext({});

      const bounds = await connection.sql(
        SQL`
          SELECT
            public.ST_XMin(env) AS min_x,
            public.ST_XMax(env) AS max_x,
            public.ST_YMin(env) AS min_y,
            public.ST_YMax(env) AS max_y
          FROM (
            SELECT public.ST_Transform(
              public.ST_TileEnvelope(
                ${zoom},
                floor((${TEST_LNG}::double precision + 180.0) / 360.0 * (2 ^ ${zoom}))::integer,
                floor(
                  (1.0 - ln(tan(radians(${TEST_LAT}::double precision)) + 1.0 / cos(radians(${TEST_LAT}::double precision))) / pi())
                  / 2.0 * (2 ^ ${zoom})
                )::integer
              ),
              4326
            ) AS env
          ) e;
        `,
        z.object({ min_x: z.number(), max_x: z.number(), min_y: z.number(), max_y: z.number() })
      );

      const { min_x, max_x, min_y, max_y } = bounds.rows[0];
      const before = (await renderTile(contextId, zoom)) ?? 0;

      // A short way past the western edge: outside the tile, inside the 64/4096 render buffer.
      await createFeatureWithPoint(min_x - (max_x - min_x) * 0.005, (min_y + max_y) / 2);

      const after = (await renderTile(contextId, zoom)) ?? 0;

      expect(after, 'a feature in the buffer margin should still reach the tile').to.be.greaterThan(before);
    });

    it('excludes geometry outside the requested tile', async () => {
      // Far from the test point, so it falls in a different tile at z12.
      const featureId = await createFeatureWithPoint(TEST_LNG + 5, TEST_LAT + 3);
      const contextId = await createContext({});

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('encodes points, lines, polygons and multi-geometries', async () => {
      const submissionId = await createTestSubmission(connection);

      // WKT, so each geometry type is passed as a bound parameter rather than interpolated SQL.
      const wktGeometries = [
        `POINT(${TEST_LNG} ${TEST_LAT})`,
        `LINESTRING(${TEST_LNG} ${TEST_LAT}, ${TEST_LNG + 0.001} ${TEST_LAT + 0.001})`,
        `POLYGON((${TEST_LNG} ${TEST_LAT}, ${TEST_LNG + 0.001} ${TEST_LAT}, ${TEST_LNG + 0.001} ${
          TEST_LAT + 0.001
        }, ${TEST_LNG} ${TEST_LAT}))`,
        `MULTIPOINT((${TEST_LNG} ${TEST_LAT}), (${TEST_LNG + 0.0005} ${TEST_LAT + 0.0005}))`,
        `MULTILINESTRING((${TEST_LNG} ${TEST_LAT}, ${TEST_LNG + 0.001} ${TEST_LAT + 0.001}))`,
        `MULTIPOLYGON(((${TEST_LNG} ${TEST_LAT}, ${TEST_LNG + 0.001} ${TEST_LAT}, ${TEST_LNG + 0.001} ${
          TEST_LAT + 0.001
        }, ${TEST_LNG} ${TEST_LAT})))`
      ];

      for (const wkt of wktGeometries) {
        const featureId = await createTestFeature(connection, submissionId, FEATURE_TYPE, { name: 'geom' });

        await connection.sql(SQL`
          INSERT INTO submission_feature_property_geometry (submission_feature_id, blueprint_feature_type_property_id, value)
          VALUES (
            ${featureId},
            ${geometryProperty.blueprint_feature_type_property_id},
            public.ST_SetSRID(public.ST_GeomFromText(${wkt}), 4326)
          );
        `);

        await connection.sql(SQL`
          INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
          VALUES (${featureId}, ${featureId}, true) ON CONFLICT DO NOTHING;
        `);
      }

      const contextId = await createContext({});

      // Every geometry type survives clipping and MVT encoding.
      expect(await renderTile(contextId)).to.be.greaterThan(0);
    });

    it('encodes every part of a geometry collection that mixes points, lines and polygons', async () => {
      const submissionId = await createTestSubmission(connection);
      const contextId = await createContext({});
      // Geometry types of the tile's features (1 point, 2 line, 3 polygon). Other fixtures may share the tile, so
      // the collection's parts are what the tile gains when it is added.
      const featureTypes = async (): Promise<number[]> => {
        const tile = await renderTileBytes(contextId);
        if (!tile) {
          return [];
        }

        const layer = new VectorTile(new Protobuf(tile)).layers.features;
        const types: number[] = [];

        for (let index = 0; index < (layer?.length ?? 0); index++) {
          types.push(layer.feature(index).type);
        }

        return types;
      };
      const before = await featureTypes();

      const featureId = await createTestFeature(connection, submissionId, FEATURE_TYPE, { name: 'mixed' });
      const mixedWkt = `GEOMETRYCOLLECTION(POINT(${TEST_LNG} ${TEST_LAT}), LINESTRING(${TEST_LNG} ${TEST_LAT}, ${
        TEST_LNG + 0.001
      } ${TEST_LAT + 0.001}), POLYGON((${TEST_LNG} ${TEST_LAT}, ${TEST_LNG + 0.001} ${TEST_LAT}, ${TEST_LNG + 0.001} ${
        TEST_LAT + 0.001
      }, ${TEST_LNG} ${TEST_LAT})))`;
      await connection.sql(SQL`
        INSERT INTO submission_feature_property_geometry (submission_feature_id, blueprint_feature_type_property_id, value)
        VALUES (
          ${featureId},
          ${geometryProperty.blueprint_feature_type_property_id},
          public.ST_SetSRID(public.ST_GeomFromText(${mixedWkt}), 4326)
        );
      `);
      await connection.sql(SQL`
        INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
        VALUES (${featureId}, ${featureId}, true) ON CONFLICT DO NOTHING;
      `);

      const added = await featureTypes();
      for (const type of before) {
        added.splice(added.indexOf(type), 1);
      }

      // The collection's point, line and polygon each become their own tile feature.
      expect(added.sort((a, b) => a - b)).to.eql([1, 2, 3]);
    });

    it('returns an empty tile where nothing matches', async () => {
      const contextId = await createContext({});

      // Mid ocean at high zoom.
      const result = await connection.sql(
        SQL`SELECT biohub.martin_search(12, 0, 0, ${JSON.stringify({ context: contextId })}::json) AS tile;`,
        z.object({ tile: z.any() })
      );

      expect(result.rows[0].tile).to.be.null;
    });
  });

  describe('zoom behaviour', () => {
    /** A longitude offset landing in the same CLUSTER_ZOOM tile as the test point but a different grid cell. */
    const OTHER_CELL_LNG_OFFSET = 0.4;

    it('emits aggregate counts below the cluster threshold and raw features at or above it', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await createContext({});

      const clustered = await renderTile(contextId, CLUSTER_ZOOM);
      const raw = await renderTile(contextId, 12);

      expect(clustered).to.be.greaterThan(0);
      expect(raw).to.be.greaterThan(0);
    });

    it('counts every geometry of a feature separately', async () => {
      // A feature records each spatial property as its own geometry row, and every row is drawn
      // individually at high zoom. Clustering counts the same things, so a second geometry on an
      // existing feature adds one to the totals rather than merely moving that feature's point.
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await createContext({});

      const before = await renderTileBytes(contextId, CLUSTER_ZOOM);

      expect(before).to.not.be.null;

      await addPointToFeature(featureId, TEST_LNG + OTHER_CELL_LNG_OFFSET, TEST_LAT);

      const after = await renderTileBytes(contextId, CLUSTER_ZOOM);

      expect(after).to.not.be.null;
      // A delta rather than an absolute, so seeded features sharing the tile cannot affect it.
      expect(sumClusterCounts(after as Buffer) - sumClusterCounts(before as Buffer)).to.equal(1);
    });
  });

  describe('tile contract', () => {
    it('encodes individual results as geometry only: no identifiers, no attributes, no MVT id', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await createContext({});

      const tile = await renderTileBytes(contextId, 12);
      expect(tile).to.not.be.null;

      const layers = decodeTile(tile as Buffer);
      expect(Object.keys(layers)).to.deep.equal(['features']);
      expect(layers.features.length).to.be.greaterThan(0);

      for (const encoded of layers.features) {
        // The shape itself is the entire payload; anything about the result stays behind the API.
        expect(encoded.properties).to.deep.equal({});
        expect(encoded.id, 'features carry no MVT feature id').to.be.undefined;
      }
    });

    it('encodes a cluster as its count and nothing else', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await createFeatureWithPoint(TEST_LNG + 0.001, TEST_LAT + 0.001);
      const contextId = await createContext({});

      const tile = await renderTileBytes(contextId, 6);
      expect(tile).to.not.be.null;

      const layers = decodeTile(tile as Buffer);
      expect(Object.keys(layers)).to.deep.equal(['clusters']);
      expect(layers.clusters.length).to.be.greaterThan(0);

      for (const cluster of layers.clusters) {
        expect(cluster.properties.location_count).to.be.a('number');
        expect(cluster.properties.location_count).to.be.greaterThan(0);
        // The count is the only attribute: an aggregate, never an identity.
        expect(Object.keys(cluster.properties)).to.deep.equal(['location_count']);
        expect(cluster.id, 'clusters carry no MVT feature id').to.be.undefined;
      }

      const total = layers.clusters.reduce((sum, cluster) => sum + Number(cluster.properties.location_count), 0);
      expect(total).to.be.at.least(2);
    });
  });

  describe('cluster grid', () => {
    /** Render an explicit tile, rather than the one containing the test point. */
    const renderTileAt = async (
      martinContextId: string,
      zoom: number,
      x: number,
      y: number
    ): Promise<Buffer | null> => {
      const result = await connection.sql(
        SQL`
          SELECT biohub.martin_search(${zoom}, ${x}, ${y}, ${JSON.stringify({
          context: martinContextId
        })}::json) AS tile;
        `,
        z.object({ tile: z.instanceof(Buffer).nullable() })
      );

      return result.rows[0].tile;
    };

    /** Decode the clusters layer including each cluster's tile-coordinate position. */
    const decodeClusterPoints = (tile: Buffer): { x: number; y: number; count: number }[] => {
      const vectorTile = new VectorTile(new Protobuf(tile));
      const layer = vectorTile.layers.clusters;
      const clusters: { x: number; y: number; count: number }[] = [];

      for (let index = 0; index < layer.length; index++) {
        const feature = layer.feature(index);
        const [point] = feature.loadGeometry()[0];
        clusters.push({ x: point.x, y: point.y, count: Number(feature.properties.location_count) });
      }

      return clusters;
    };

    it('never splits a cluster across a tile seam', async function () {
      // Two adjacent tiles at a cluster zoom, and features hugging their shared edge. With a
      // min-corner snap origin, a grid NODE lands exactly ON the seam, so the points nearest the
      // edge break away from their cell-mates into an edge cluster - drawn from both sides with
      // split counts. Centre-origin snapping makes cell EDGES land on the seam instead: every
      // point groups with its whole world cell, owned by exactly one tile.
      const zoom = 6;
      const leftX = Math.floor(((TEST_LNG + 180) / 360) * 2 ** zoom);
      const tileY = Math.floor(
        ((1 - Math.log(Math.tan((TEST_LAT * Math.PI) / 180) + 1 / Math.cos((TEST_LAT * Math.PI) / 180)) / Math.PI) /
          2) *
          2 ** zoom
      );
      // Longitude of the seam between leftX and leftX + 1, and of one grid cell (an eighth of a tile).
      const seamLng = ((leftX + 1) / 2 ** zoom) * 360 - 180;
      const cellLng = 360 / 2 ** zoom / 8;

      // Three points spread across the LAST world cell on the left side of the seam. Under the
      // broken min-corner grid the two nearest the seam snap to the seam node while the third
      // snaps a cell inward, splitting one cell into two clusters.
      const leftFeatureIds = [
        await createFeatureWithPoint(seamLng - cellLng * 0.05, TEST_LAT),
        await createFeatureWithPoint(seamLng - cellLng * 0.4, TEST_LAT),
        await createFeatureWithPoint(seamLng - cellLng * 0.95, TEST_LAT)
      ];
      const rightFeatureId = await createFeatureWithPoint(seamLng + cellLng * 0.1, TEST_LAT);

      // The exact-count assertions below need the tile to hold ONLY these fixtures, so the context
      // evaluates a sentinel expression matching them alone rather than browsing the whole type.
      const sentinel = 903001;
      const numberProperty = await resolvePropertyByType('number');

      if (!numberProperty) {
        this.skip();
        return;
      }

      for (const featureId of [...leftFeatureIds, rightFeatureId]) {
        await setNumberValue(featureId, numberProperty, sentinel);
      }

      const contextId = await createSentinelContext(sentinel);

      const [leftTile, rightTile] = await Promise.all([
        renderTileAt(contextId, zoom, leftX, tileY),
        renderTileAt(contextId, zoom, leftX + 1, tileY)
      ]);

      expect(leftTile, 'both seam tiles should render clusters').to.not.be.null;
      expect(rightTile, 'both seam tiles should render clusters').to.not.be.null;

      const leftClusters = decodeClusterPoints(leftTile as Buffer);
      const rightClusters = decodeClusterPoints(rightTile as Buffer);

      // One cell, one cluster: all three left-side points share a world cell, so they must emerge
      // as a single bubble carrying the full count rather than an edge bubble plus a remainder.
      expect(leftClusters).to.have.length(1);
      expect(leftClusters[0].count).to.equal(leftFeatureIds.length);
      expect(rightClusters).to.have.length(1);
      expect(rightClusters[0].count).to.equal(1);

      for (const cluster of [...leftClusters, ...rightClusters]) {
        // And every emitted cluster sits strictly inside its own tile - never on the shared edge,
        // never duplicated into the neighbour's buffer margin.
        expect(cluster.x, 'cluster x must be strictly inside the tile').to.be.greaterThan(0).and.lessThan(4096);
        expect(cluster.y, 'cluster y must be strictly inside the tile').to.be.greaterThan(0).and.lessThan(4096);
      }
    });
  });

  describe('query plan', () => {
    it('uses the spatial index rather than scanning the geometry table', async () => {
      const plan = await connection.sql(
        SQL`
          EXPLAIN (COSTS OFF)
          SELECT * FROM biohub.martin_search_visible_geometries(
            ${featureTypeId}, NULL::public.roaringbitmap, NULL, NULL,
            public.ST_Transform(public.ST_TileEnvelope(12, 654, 1400), 4326)
          );
        `,
        z.object({ 'QUERY PLAN': z.string() })
      );

      const planText = plan.rows.map((row) => row['QUERY PLAN']).join('\n');

      expect(planText).to.contain('submission_feature_property_geometry_idx3');
      expect(planText).to.not.contain('Seq Scan on submission_feature_property_geometry');
    });
  });
});
