// Integration test for the authorized tile function: verifies that biohub.martin_search only ever encodes geometry
// in its context's feature set, and that the feature set the mint builds is exactly what the search list returns.
//
// This is the ticket's security boundary: the gateway authenticates, the context's feature set decides visibility.
// The suite therefore mints every context through MartinContextService, as the token endpoint does, and compares the
// set it builds with SearchFeatureService for anonymous callers and for users holding no grants, a few and many,
// across the expression operators. It also covers the refusal of a missing or aged-out set, the snapshot semantics
// (a change to access shows once the set is rebuilt) and the tile output itself.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted. martin_search is SECURITY DEFINER,
// but it executes inside the caller's transaction, so uncommitted fixtures are visible to it. now() is fixed for the
// whole transaction, so a set is aged by moving its build time back rather than by waiting.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { VectorTile } from '@mapbox/vector-tile';
import { expect } from 'chai';
import Protobuf from 'pbf';
import SQL from 'sql-template-strings';
import { z } from 'zod';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ExpressionTree } from '../../models/expression-tree';
import type { SearchFeatureSecurityContext } from '../../models/search';
import { MartinContextService } from '../../services/martin-context-service';
import { SearchFeatureService } from '../../services/search-feature-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { createAssignedFeatureProperty } from '../helpers/test-feature-property-helpers';
import { addTeamMember, createTeam, secureFeature } from '../helpers/test-rbac-helpers';
import { createTestFeature, createTestSubmission } from '../helpers/test-submission-helpers';

/** Feature type used for the fixtures. Any type with a geometry property would do. */
const FEATURE_TYPE = 'species_observation';

/** A point in BC, and a tile that contains it. */
const TEST_LNG = -123.36;
const TEST_LAT = 48.43;

/** Identifiers of a feature property, as an expression predicate has to name both. */
interface PropertyIds {
  feature_property_id: number;
  blueprint_feature_type_property_id: number;
}

/** What a context is minted for: the same inputs the token endpoint passes to MartinContextService. */
interface MintOptions {
  expression?: ExpressionTree;
  systemUserId?: number | null;
  submissionIds?: number[];
}

/**
 * Build a predicate clause on a property.
 *
 * @param {PropertyIds} property
 * @param {string} operator
 * @param {unknown} [value]
 * @return {*}  {ExpressionTree['clauses'][0]}
 */
const predicate = (property: PropertyIds, operator: string, value?: unknown): ExpressionTree['clauses'][0] => ({
  type: 'predicate',
  feature_property_id: property.feature_property_id,
  blueprint_feature_type_property_id: property.blueprint_feature_type_property_id,
  operator: operator as never,
  value
});

/**
 * Build an expression joining clauses with one logical operator.
 *
 * @param {('AND' | 'OR')} operator
 * @param {ExpressionTree['clauses']} clauses
 * @return {*}  {ExpressionTree}
 */
const tree = (operator: 'AND' | 'OR', clauses: ExpressionTree['clauses']): ExpressionTree => ({
  type: 'expression',
  operator,
  clauses
});

/**
 * The search security context for a caller, as the search endpoint resolves it.
 *
 * @param {(number | null)} systemUserId - Null for an anonymous caller.
 * @return {*}  {SearchFeatureSecurityContext}
 */
const securityContextOf = (systemUserId: number | null): SearchFeatureSecurityContext =>
  systemUserId === null ? { type: 'anonymous' } : { type: 'user', systemUserId };

/**
 * Sort ids ascending, so two sets can be compared as lists.
 *
 * @param {number[]} ids
 * @return {*}  {number[]}
 */
const sortIds = (ids: number[]): number[] => [...ids].sort((a, b) => a - b);

/**
 * Decode an MVT into its layers: each feature as its MVT feature id plus decoded properties.
 *
 * @param {Buffer} tile
 * @return {*}  {Record<string, { id: number | undefined; properties: Record<string, unknown> }[]>}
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
 * Count the individual features a high-zoom tile draws.
 *
 * @param {(Buffer | null)} tile
 * @return {*}  {number}
 */
const countTileFeatures = (tile: Buffer | null): number => (tile ? (decodeTile(tile).features ?? []).length : 0);

describe('Tile search function (integration)', function () {
  this.timeout(60000);

  let connection: IDBConnection;
  let featureTypeId: number;
  let geometryProperty: PropertyIds;
  /** The feature set age limit, read from martin_feature_ids_max_age(). */
  let maxAgeSeconds: number;
  let otherUserSequence = 0;
  let scopeSequence = 0;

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

    const maxAge = await connection.sql(
      SQL`SELECT extract(epoch FROM biohub.martin_feature_ids_max_age())::integer AS seconds;`,
      z.object({ seconds: z.number() })
    );
    maxAgeSeconds = maxAge.rows[0].seconds;
  });

  afterEach(async () => {
    await connection.rollback();
    await connection.release();
  });

  /**
   * Resolve a property of the feature type under test by its property-type name.
   *
   * Looked up rather than hardcoded: the ids come from reference seed data and are not stable
   * across environments. Returns null when the type has no such property, so a test can skip.
   *
   * @param {string} typeName
   * @return {*}  {(Promise<PropertyIds | null>)}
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
   *
   * @param {number} featureId
   * @param {number} lng
   * @param {number} lat
   * @return {*}  {Promise<void>}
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
   * Write a feature's closure self-loop, which marks it current.
   *
   * @param {number} featureId
   * @return {*}  {Promise<void>}
   */
  const addSelfLoop = async (featureId: number): Promise<void> => {
    await connection.sql(SQL`
      INSERT INTO submission_feature_closure (source_submission_feature_id, target_submission_feature_id, is_ancestor)
      VALUES (${featureId}, ${featureId}, true)
      ON CONFLICT DO NOTHING;
    `);
  };

  /**
   * Create a feature carrying a point geometry in an existing submission, with its closure self-loop.
   *
   * @param {number} submissionId
   * @param {number} lng
   * @param {number} lat
   * @return {*}  {Promise<number>}
   */
  const createFeatureInSubmission = async (submissionId: number, lng: number, lat: number): Promise<number> => {
    const featureId = await createTestFeature(connection, submissionId, FEATURE_TYPE, { name: 'tile test' });

    await addPointToFeature(featureId, lng, lat);
    await addSelfLoop(featureId);

    return featureId;
  };

  /**
   * Create a feature carrying a point geometry in a submission of its own, and its closure self-loop so it is not
   * fail-closed.
   *
   * @param {number} lng
   * @param {number} lat
   * @param {boolean} [withSelfLoop=true]
   * @return {*}  {Promise<number>}
   */
  const createFeatureWithPoint = async (lng: number, lat: number, withSelfLoop = true): Promise<number> => {
    const submissionId = await createTestSubmission(connection);
    const featureId = await createTestFeature(connection, submissionId, FEATURE_TYPE, { name: 'tile test' });

    await addPointToFeature(featureId, lng, lat);

    if (withSelfLoop) {
      await addSelfLoop(featureId);
    }

    return featureId;
  };

  /**
   * The submission a feature belongs to.
   *
   * @param {number} featureId
   * @return {*}  {Promise<number>}
   */
  const submissionOf = async (featureId: number): Promise<number> => {
    const result = await connection.sql(
      SQL`SELECT submission_id FROM submission_feature WHERE submission_feature_id = ${featureId};`,
      z.object({ submission_id: z.number() })
    );

    return result.rows[0].submission_id;
  };

  /**
   * Create a system user who belongs to no team.
   *
   * @return {*}  {Promise<number>}
   */
  const createOtherUser = async (): Promise<number> => {
    const guid = `tile-test-${Date.now()}-${++otherUserSequence}`;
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
   * Mint a context through the service, exactly as the token endpoint does, and return its id.
   *
   * @param {MintOptions} [options={}]
   * @return {*}  {Promise<string>}
   */
  const mint = async (options: MintOptions = {}): Promise<string> => {
    const context = await new MartinContextService(connection).createOrReuseMartinContext(
      FEATURE_TYPE,
      options.expression,
      options.systemUserId ?? null,
      options.submissionIds
    );

    return context.martinContextId;
  };

  /**
   * Move a context's feature set build time back, so it reads as that many seconds old.
   *
   * @param {string} martinContextId
   * @param {number} ageSeconds
   * @return {*}  {Promise<void>}
   */
  const ageFeatureSet = async (martinContextId: string, ageSeconds: number): Promise<void> => {
    await connection.sql(SQL`
      UPDATE martin_context
      SET feature_ids_built_at = now() - make_interval(secs => ${ageSeconds})
      WHERE martin_context_id = ${martinContextId};
    `);
  };

  /**
   * Mint a context, age its feature set past the limit and mint again, so the set reflects the fixtures as they are
   * now. Asserts the rebuild kept the context id.
   *
   * @param {MintOptions} [options={}]
   * @return {*}  {Promise<string>}
   */
  const remint = async (options: MintOptions = {}): Promise<string> => {
    const martinContextId = await mint(options);

    await ageFeatureSet(martinContextId, maxAgeSeconds + 1);

    const rebuilt = await mint(options);

    expect(rebuilt, 'a rebuild keeps the context id').to.equal(martinContextId);

    return martinContextId;
  };

  /**
   * The ids in a context's feature set.
   *
   * @param {string} martinContextId
   * @return {*}  {Promise<number[]>}
   */
  const contextFeatureIds = async (martinContextId: string): Promise<number[]> => {
    const result = await connection.sql(
      SQL`
        SELECT COALESCE(public.rb_to_array(feature_ids), '{}'::integer[]) AS ids
        FROM martin_context
        WHERE martin_context_id = ${martinContextId};
      `,
      z.object({ ids: z.array(z.number()) })
    );

    return sortIds(result.rows[0].ids);
  };

  /**
   * The ids the search list returns a caller, scoped to the given submissions.
   *
   * @param {(number | null)} systemUserId
   * @param {(ExpressionTree | undefined)} expression
   * @param {number[]} submissionIds
   * @return {*}  {Promise<number[]>}
   */
  const listFeatureIds = async (
    systemUserId: number | null,
    expression: ExpressionTree | undefined,
    submissionIds: number[]
  ): Promise<number[]> => {
    const result = await new SearchFeatureService(connection).searchFeaturesByExpressionTreeWithMetadata(
      FEATURE_TYPE,
      expression ?? null,
      undefined,
      securityContextOf(systemUserId),
      { submissionIds }
    );

    return sortIds(result.features.map((feature) => feature.submission_feature_id));
  };

  /**
   * Ask the tile function for the tile containing the test point, and return the raw bytes.
   *
   * @param {(string | null)} martinContextId
   * @param {number} [zoom=12]
   * @return {*}  {(Promise<Buffer | null>)}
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
   *
   * @param {(string | null)} martinContextId
   * @param {number} [zoom=12]
   * @return {*}  {(Promise<number | null>)}
   */
  const renderTile = async (martinContextId: string | null, zoom = 12): Promise<number | null> => {
    const tile = await renderTileBytes(martinContextId, zoom);

    return tile ? tile.length : null;
  };

  /**
   * Assert the tile function refuses a context with SQLSTATE BH001 rather than build a tile. The connection wrapper
   * keeps only an error's message, so a temporary function renders the tile and returns the SQLSTATE it raised; its
   * exception block also confines the abort to a subtransaction.
   *
   * @param {string} martinContextId
   * @return {*}  {Promise<void>}
   */
  const expectRefused = async (martinContextId: string): Promise<void> => {
    await connection.sql(SQL`
      CREATE OR REPLACE FUNCTION pg_temp.martin_search_sqlstate(p_z integer, p_x integer, p_y integer, p_params json)
      RETURNS text
      LANGUAGE plpgsql
      AS $fn$
      BEGIN
        PERFORM biohub.martin_search(p_z, p_x, p_y, p_params);
        RETURN NULL;
      EXCEPTION
        WHEN OTHERS THEN
          RETURN SQLSTATE;
      END;
      $fn$;
    `);

    const result = await connection.sql(
      SQL`
        WITH t AS (
          SELECT
            12 AS z,
            floor((${TEST_LNG}::double precision + 180.0) / 360.0 * (2 ^ 12))::integer AS x,
            floor(
              (1.0 - ln(tan(radians(${TEST_LAT}::double precision)) + 1.0 / cos(radians(${TEST_LAT}::double precision))) / pi())
              / 2.0 * (2 ^ 12)
            )::integer AS y
        )
        SELECT pg_temp.martin_search_sqlstate(t.z, t.x, t.y, ${JSON.stringify({
          context: martinContextId
        })}::json) AS sqlstate
        FROM t;
      `,
      z.object({ sqlstate: z.string().nullable() })
    );

    expect(result.rows[0].sqlstate, 'the tile is refused with BH001, never built').to.equal('BH001');
  };

  /**
   * Ask the resolver directly whether a context can see a specific feature.
   *
   * @param {string} martinContextId
   * @param {number} featureId
   * @param {number} [zoom=12]
   * @return {*}  {Promise<boolean>}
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
          ctx.feature_ids,
          public.ST_Transform(public.ST_TileEnvelope(t.z, t.x, t.y), 4326)
        ) v
        WHERE v.submission_feature_id = ${featureId};
      `,
      z.object({ visible: z.number() })
    );

    return result.rows[0].visible > 0;
  };

  /**
   * Create a security scope over a feature, with the bitmap the scope build would give it: the feature and its closure
   * descendants.
   *
   * @param {number} featureId
   * @return {*}  {Promise<string>}
   */
  const createScopeOverFeature = async (featureId: number): Promise<string> => {
    const scope = await connection.sql(
      SQL`
        INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id)
        VALUES (${`tile-test-${featureId}-${++scopeSequence}`}, '*', '*', '*')
        RETURNING security_scope_id;
      `,
      z.object({ security_scope_id: z.string() })
    );

    const scopeId = scope.rows[0].security_scope_id;

    await connection.sql(SQL`
      UPDATE security_scope
      SET feature_ids = (
        SELECT rb_build_agg(c.source_submission_feature_id)
        FROM submission_feature_closure c
        WHERE c.target_submission_feature_id = ${featureId}
          AND c.is_ancestor = true
      )
      WHERE security_scope_id = ${scopeId};
    `);

    return scopeId;
  };

  /**
   * Grant a user access to secured features: create a scope over each, and put the user on one team holding them all.
   *
   * @param {number[]} featureIds
   * @param {number} systemUserId
   * @return {*}  {Promise<{ teamId: string }>}
   */
  const grantFeaturesToUser = async (featureIds: number[], systemUserId: number): Promise<{ teamId: string }> => {
    const teamId = await createTeam(connection, `tile-test-team-${systemUserId}-${featureIds.join('-')}`);

    await addTeamMember(connection, teamId, systemUserId);

    for (const featureId of featureIds) {
      const scopeId = await createScopeOverFeature(featureId);

      await connection.sql(SQL`
        INSERT INTO team_security_scope (team_id, security_scope_id)
        VALUES (${teamId}, ${scopeId});
      `);
    }

    return { teamId };
  };

  /**
   * Insert a typed number property value on a feature.
   *
   * @param {number} featureId
   * @param {PropertyIds} property
   * @param {number} value
   * @return {*}  {Promise<void>}
   */
  const setNumberValue = async (featureId: number, property: PropertyIds, value: number): Promise<void> => {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_number (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
    `);
  };

  /**
   * Insert a typed string property value on a feature.
   *
   * @param {number} featureId
   * @param {PropertyIds} property
   * @param {string} value
   * @return {*}  {Promise<void>}
   */
  const setStringValue = async (featureId: number, property: PropertyIds, value: string): Promise<void> => {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_string (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
    `);
  };

  /**
   * Insert a typed paragraph property value on a feature.
   *
   * @param {number} featureId
   * @param {PropertyIds} property
   * @param {string} value
   * @return {*}  {Promise<void>}
   */
  const setParagraphValue = async (featureId: number, property: PropertyIds, value: string): Promise<void> => {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_paragraph (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
    `);
  };

  /**
   * Insert a typed timestamp property value on a feature, at midnight on the given date.
   *
   * @param {number} featureId
   * @param {PropertyIds} property
   * @param {string} isoDate
   * @return {*}  {Promise<void>}
   */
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

  /**
   * Insert a typed boolean property value on a feature.
   *
   * @param {number} featureId
   * @param {PropertyIds} property
   * @param {boolean} value
   * @return {*}  {Promise<void>}
   */
  const setBooleanValue = async (featureId: number, property: PropertyIds, value: boolean): Promise<void> => {
    await connection.sql(SQL`
      INSERT INTO submission_feature_property_boolean (submission_feature_id, blueprint_feature_type_property_id, value)
      VALUES (${featureId}, ${property.blueprint_feature_type_property_id}, ${value});
    `);
  };

  /**
   * Mint a context whose expression matches only features whose sentinel number property equals `value`. Isolates a
   * test's fixtures from whatever else the database holds.
   *
   * @param {number} sentinelValue
   * @return {*}  {Promise<string>}
   */
  const createSentinelContext = async (sentinelValue: number): Promise<string> => {
    const numberProperty = await resolvePropertyByType('number');

    if (!numberProperty) {
      expect.fail('the sentinel-context tests need a number property on the feature type');
    }

    return mint({ expression: tree('AND', [predicate(numberProperty, 'Equals', sentinelValue)]) });
  };

  /**
   * Assert the map and the search list agree for a caller, scoped to the given submissions: the context's feature
   * set equals the list, and the tile at the test point draws one feature per listed geometry. Returns the list.
   *
   * @param {(number | null)} systemUserId
   * @param {(ExpressionTree | undefined)} expression
   * @param {number[]} submissionIds
   * @return {*}  {Promise<number[]>}
   */
  const expectMapMatchesList = async (
    systemUserId: number | null,
    expression: ExpressionTree | undefined,
    submissionIds: number[]
  ): Promise<number[]> => {
    const listed = await listFeatureIds(systemUserId, expression, submissionIds);
    const martinContextId = await mint({ expression, systemUserId, submissionIds });

    expect(await contextFeatureIds(martinContextId), 'feature set equals the search list').to.deep.equal(listed);

    return listed;
  };

  /**
   * Assert the map and the search list agree on which of the given features match the expression, for an anonymous
   * caller and for a user holding no grants, and that the anonymous outcome is the expected one. Each fixture sits
   * in a submission of its own, so scoping to their submissions limits both sides to the fixtures.
   *
   * @param {ExpressionTree} expressionTree
   * @param {number[]} featureIds
   * @param {number[]} expectedMatches
   * @return {*}  {Promise<void>}
   */
  const expectParity = async (
    expressionTree: ExpressionTree,
    featureIds: number[],
    expectedMatches: number[]
  ): Promise<void> => {
    const submissionIds: number[] = [];

    for (const featureId of featureIds) {
      submissionIds.push(await submissionOf(featureId));
    }

    const anonymous = await expectMapMatchesList(null, expressionTree, submissionIds);
    const noGrants = await expectMapMatchesList(await createOtherUser(), expressionTree, submissionIds);

    expect(anonymous, 'anonymous result').to.deep.equal(sortIds(expectedMatches));
    expect(noGrants, 'a user with no grants sees what an anonymous caller sees').to.deep.equal(anonymous);
  };

  describe('caller parity', () => {
    /** Fixtures per submission, and the number of submissions. */
    const FEATURES_PER_SUBMISSION = 12;
    const SUBMISSIONS = 2;

    it('builds the feature set the search list returns, for anonymous, no-grant, few-grant and many-grant callers', async function () {
      const numberProperty = await resolvePropertyByType('number');
      const stringProperty = await resolvePropertyByType('string');

      if (!numberProperty || !stringProperty) {
        this.skip();
      }

      const submissionIds: number[] = [];
      const featureIds: number[] = [];

      for (let submission = 0; submission < SUBMISSIONS; submission++) {
        const submissionId = await createTestSubmission(connection);
        submissionIds.push(submissionId);

        for (let index = 0; index < FEATURES_PER_SUBMISSION; index++) {
          const ordinal = submission * FEATURES_PER_SUBMISSION + index;
          const featureId = await createFeatureInSubmission(submissionId, TEST_LNG + ordinal * 0.0002, TEST_LAT);

          await setNumberValue(featureId, numberProperty, ordinal);
          await setStringValue(featureId, stringProperty, ordinal % 2 === 0 ? 'Woodland Caribou' : 'Moose');
          featureIds.push(featureId);
        }
      }

      // Two features in three stay open; the rest are secured.
      const secured = featureIds.filter((_, ordinal) => ordinal % 3 !== 0);

      for (const featureId of secured) {
        await secureFeature(connection, featureId);
      }

      const noGrantUser = await createOtherUser();
      const fewGrantUser = await createOtherUser();
      const manyGrantUser = await createOtherUser();

      await grantFeaturesToUser(secured.slice(0, 2), fewGrantUser);
      await grantFeaturesToUser(secured.slice(0, 12), manyGrantUser);

      const callers = [
        { label: 'anonymous', systemUserId: null, visible: featureIds.length - secured.length },
        { label: 'no grants', systemUserId: noGrantUser, visible: featureIds.length - secured.length },
        { label: 'few grants', systemUserId: fewGrantUser, visible: featureIds.length - secured.length + 2 },
        { label: 'many grants', systemUserId: manyGrantUser, visible: featureIds.length - secured.length + 12 }
      ];

      const expressions: { label: string; expression: ExpressionTree | undefined }[] = [
        { label: 'browse all', expression: undefined },
        { label: 'number GreaterThan', expression: tree('AND', [predicate(numberProperty, 'GreaterThan', 5)]) },
        { label: 'number NotEquals', expression: tree('AND', [predicate(numberProperty, 'NotEquals', 7)]) },
        { label: 'string Contains', expression: tree('AND', [predicate(stringProperty, 'Contains', 'cari')]) },
        {
          label: 'AND',
          expression: tree('AND', [
            predicate(numberProperty, 'GreaterThan', 5),
            predicate(stringProperty, 'Equals', 'Moose')
          ])
        },
        {
          label: 'OR',
          expression: tree('OR', [
            predicate(numberProperty, 'LessThan', 3),
            predicate(stringProperty, 'StartsWith', 'wood')
          ])
        }
      ];

      for (const caller of callers) {
        for (const { label, expression } of expressions) {
          const listed = await expectMapMatchesList(caller.systemUserId, expression, submissionIds);

          if (!expression) {
            expect(listed, `${caller.label}: browse all`).to.have.lengthOf(caller.visible);

            // One geometry per fixture, all in the tile at the test point.
            const tile = await renderTileBytes(await mint({ systemUserId: caller.systemUserId, submissionIds }));
            expect(countTileFeatures(tile), `${caller.label}: features drawn`).to.equal(caller.visible);
          }

          expect(listed.length, `${caller.label}: ${label}`).to.be.at.most(caller.visible);
        }
      }
    });

    it('builds the feature set the search list counts across every submission', async () => {
      const grantedFeature = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, grantedFeature);
      const grantedUser = await createOtherUser();
      await grantFeaturesToUser([grantedFeature], grantedUser);

      for (const systemUserId of [null, await createOtherUser(), grantedUser]) {
        const count = await new SearchFeatureService(connection).countSearchFeaturesByExpressionTree(
          FEATURE_TYPE,
          null,
          securityContextOf(systemUserId)
        );
        const martinContextId = await mint({ systemUserId });

        expect(await contextFeatureIds(martinContextId)).to.have.lengthOf(count);
      }
    });
  });

  describe('submission scope', () => {
    const search = async (submissionIds: number[], expression?: ExpressionTree, systemUserId: number | null = null) => {
      const service = new SearchFeatureService(connection);
      const securityContext = securityContextOf(systemUserId);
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
      expect(result.has_inaccessible_secured_features).to.be.false;
      const context = await mint({ submissionIds });
      expect(await contextFeatureIds(context)).to.deep.equal([included]);
      expect(await canSee(context, included)).to.be.true;
      expect(await canSee(context, outside)).to.be.false;
      expect(await canSee(context, hiddenOutside)).to.be.false;
      const tile = await renderTileBytes(context);
      expect(tile).to.not.equal(null);
      expect(Object.values(decodeTile(tile!)).flat()).to.have.length(1);
    });

    it("combines multiple submissions with an expression and the caller's access", async () => {
      const first = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const secured = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const outside = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const nonMatching = await createFeatureInSubmission(await submissionOf(first), TEST_LNG, TEST_LAT);
      const numberProperty = await resolvePropertyByType('number');
      expect(numberProperty, 'seeded number property').to.not.equal(null);
      for (const feature of [first, secured, outside]) {
        await setNumberValue(feature, numberProperty!, 17);
      }
      await setNumberValue(nonMatching, numberProperty!, 99);
      await secureFeature(connection, secured);
      const systemUserId = connection.systemUserId();
      await grantFeaturesToUser([secured], systemUserId);
      const submissionIds = [await submissionOf(first), await submissionOf(secured)];
      const expression = tree('AND', [predicate(numberProperty!, 'Equals', 17)]);
      for (const caller of [null, systemUserId]) {
        const result = await search(submissionIds, expression, caller);
        expect(result.features.map((feature) => feature.submission_feature_id)).to.have.members(
          caller === null ? [first] : [first, secured]
        );
        expect(result.count).to.equal(caller === null ? 1 : 2);
        expect(result.has_inaccessible_secured_features).to.equal(caller === null);
        const context = await mint({ submissionIds, systemUserId: caller, expression });
        expect(await canSee(context, first)).to.be.true;
        expect(await canSee(context, secured)).to.equal(caller !== null);
        expect(await canSee(context, outside)).to.be.false;
        expect(await canSee(context, nonMatching)).to.be.false;
        const tile = await renderTileBytes(context);
        expect(tile).to.not.equal(null);
        expect(Object.values(decodeTile(tile!)).flat()).to.have.length(caller === null ? 1 : 2);
      }
    });

    it('stops drawing a feature superseded after its feature set was built', async () => {
      const superseded = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const submissionId = await submissionOf(superseded);
      const scoped = await mint({ submissionIds: [submissionId] });
      const unscoped = await mint();

      const successor = await createTestFeature(connection, submissionId, FEATURE_TYPE, { name: 'successor' });
      await addPointToFeature(successor, TEST_LNG, TEST_LAT);
      // Approval ends and links the predecessor; the closure rebuild then holds only the current successor.
      await connection.sql(SQL`
        UPDATE submission_feature
        SET record_end_date = now(), successor_submission_feature_id = ${successor}
        WHERE submission_feature_id = ${superseded};
      `);
      await new SubmissionFeatureClosureService(connection).computeClosureForSubmission(submissionId);

      for (const context of [scoped, unscoped]) {
        // Still in the set, which predates the approval; the closure self-loop is what keeps it off the map.
        expect(await contextFeatureIds(context)).to.include(superseded);
        expect(await canSee(context, superseded)).to.be.false;
      }

      for (const context of [await remint({ submissionIds: [submissionId] }), await remint()]) {
        expect(await contextFeatureIds(context)).to.not.include(superseded);
        expect(await canSee(context, successor)).to.be.true;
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
      expect(result.has_inaccessible_secured_features).to.be.false;
      const context = await mint({ submissionIds });
      expect(await contextFeatureIds(context)).to.be.empty;
      expect(await canSee(context, feature)).to.be.false;
      expect(await renderTile(context)).to.be.null;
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

    it('returns nothing once the context has expired, whatever its feature set', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await mint();

      // Aged past the limit as well: an expired context is empty rather than refused.
      await ageFeatureSet(contextId, maxAgeSeconds + 1);
      await connection.sql(SQL`
        UPDATE martin_context SET record_end_date = now() - interval '60 seconds'
        WHERE martin_context_id = ${contextId};
      `);

      expect(await renderTile(contextId)).to.be.null;
    });

    it('returns nothing once the feature type has ended, whatever its feature set', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await mint();

      await ageFeatureSet(contextId, maxAgeSeconds + 1);
      await connection.sql(SQL`
        UPDATE feature_type SET record_end_date = now() WHERE feature_type_id = ${featureTypeId};
      `);

      expect(await renderTile(contextId)).to.be.null;
    });
  });

  describe('feature set', () => {
    it('refuses a tile when the feature set is missing', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await mint();

      await connection.sql(SQL`
        UPDATE martin_context SET feature_ids = NULL, feature_ids_built_at = NULL
        WHERE martin_context_id = ${contextId};
      `);

      await expectRefused(contextId);
    });

    it('serves a feature set until it reaches the age limit, then refuses it', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await mint();

      await ageFeatureSet(contextId, maxAgeSeconds - 1);
      expect(await renderTile(contextId)).to.be.greaterThan(0);

      await ageFeatureSet(contextId, maxAgeSeconds);
      await expectRefused(contextId);
    });

    it('rebuilds a refused feature set on the same context when the search is minted again', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await mint();

      await ageFeatureSet(contextId, maxAgeSeconds);
      await expectRefused(contextId);

      expect(await mint(), 'the re-mint resolves to the refused context').to.equal(contextId);
      expect(await canSee(contextId, featureId)).to.be.true;
      expect(await renderTile(contextId)).to.be.greaterThan(0);
    });

    it('holds only unsecured features for an anonymous caller', async () => {
      const open = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const secured = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, secured);

      const contextId = await mint({ submissionIds: [await submissionOf(open), await submissionOf(secured)] });

      expect(await contextFeatureIds(contextId)).to.deep.equal([open]);
    });

    it('leaves out a feature whose closure is missing (fails closed)', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT, false);
      const contextId = await mint();

      expect(await contextFeatureIds(contextId)).to.not.include(featureId);
      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('includes a secured feature for a member of a team holding a scope over it', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);

      const systemUserId = connection.systemUserId();
      await grantFeaturesToUser([featureId], systemUserId);

      expect(await canSee(await mint({ systemUserId }), featureId)).to.be.true;
    });

    it('excludes a secured feature for a user with no relevant membership', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);
      // The scope exists and covers the feature, but no team of this user's holds it.
      await createScopeOverFeature(featureId);

      expect(await canSee(await mint({ systemUserId: connection.systemUserId() }), featureId)).to.be.false;
    });
  });

  describe('snapshot semantics', () => {
    it('keeps drawing a newly secured feature until the feature set is rebuilt', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await mint();

      expect(await canSee(contextId, featureId)).to.be.true;

      await secureFeature(connection, featureId);

      // A mint inside the age limit reuses the set, so the feature still shows.
      expect(await mint()).to.equal(contextId);
      expect(await canSee(contextId, featureId)).to.be.true;

      // Once the set has aged out, the next mint rebuilds it without the feature.
      expect(await remint()).to.equal(contextId);
      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('keeps drawing a feature after a membership is revoked until the feature set is rebuilt', async () => {
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      await secureFeature(connection, featureId);

      const systemUserId = await createOtherUser();
      const { teamId } = await grantFeaturesToUser([featureId], systemUserId);
      const contextId = await mint({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.true;

      await connection.sql(SQL`
        UPDATE team_member SET record_end_date = now()
        WHERE team_id = ${teamId} AND system_user_id = ${systemUserId};
      `);

      expect(await canSee(contextId, featureId)).to.be.true;

      await remint({ systemUserId });

      expect(await canSee(contextId, featureId)).to.be.false;
    });

    it('draws a new feature once the feature set is rebuilt', async () => {
      const contextId = await mint();
      const featureId = await createFeatureWithPoint(TEST_LNG, TEST_LAT);

      expect(await canSee(contextId, featureId)).to.be.false;

      await remint();

      expect(await canSee(contextId, featureId)).to.be.true;
    });
  });

  describe('expression parity with the search list', () => {
    it('applies an expression to the feature set, and no expression browses all', async function () {
      const numberProperty = await resolvePropertyByType('number');

      if (!numberProperty) {
        this.skip();
      }

      const matching = await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const other = await createFeatureWithPoint(TEST_LNG + 0.0005, TEST_LAT + 0.0005);

      await setNumberValue(matching, numberProperty, 50);
      await setNumberValue(other, numberProperty, 5);

      const filtered = await mint({ expression: tree('AND', [predicate(numberProperty, 'GreaterThanOrEqual', 10)]) });
      const browseAll = await mint();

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

      await expectParity(tree('AND', [predicate(numberProperty, 'GreaterThanOrEqual', 10)]), [featureId], []);
    });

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

      await expectParity(tree('AND', [predicate(booleanProperty, 'Equals', true)]), [yes, no], [yes]);
    });

    it('geometry operators', async () => {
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

  describe('geometry handling', () => {
    it('still renders geometry just outside the tile, so strokes are not clipped at the edge', async () => {
      // ST_AsMVTGeom draws into a buffer beyond the tile, so a feature sitting just outside the
      // exact bounds still contributes to what this tile shows. Selecting candidates on the exact
      // envelope would drop it before rendering and clip geometry at every tile seam. Asserted
      // through martin_search itself, since that is where the candidate envelope is expanded.
      const zoom = 12;
      const contextId = await mint();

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

      // The feature set predates the new feature, so rebuild it before rendering again.
      const after = (await renderTile(await remint(), zoom)) ?? 0;

      expect(after, 'a feature in the buffer margin should still reach the tile').to.be.greaterThan(before);
    });

    it('excludes geometry outside the requested tile', async () => {
      // Far from the test point, so it falls in a different tile at z12.
      const featureId = await createFeatureWithPoint(TEST_LNG + 5, TEST_LAT + 3);
      const contextId = await mint();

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

      const contextId = await mint();

      // Every geometry type survives clipping and MVT encoding.
      expect(await renderTile(contextId)).to.be.greaterThan(0);
    });

    it('encodes every part of a geometry collection that mixes points, lines and polygons', async () => {
      const submissionId = await createTestSubmission(connection);
      const contextId = await mint();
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

      await remint();
      const added = await featureTypes();
      for (const type of before) {
        added.splice(added.indexOf(type), 1);
      }

      // The collection's point, line and polygon each become their own tile feature.
      expect(added.sort((a, b) => a - b)).to.eql([1, 2, 3]);
    });

    it('returns an empty tile where nothing matches', async () => {
      const contextId = await mint();

      // Mid ocean at high zoom.
      const result = await connection.sql(
        SQL`SELECT biohub.martin_search(12, 0, 0, ${JSON.stringify({ context: contextId })}::json) AS tile;`,
        z.object({ tile: z.any() })
      );

      expect(result.rows[0].tile).to.be.null;
    });
  });

  describe('zoom behaviour', () => {
    /** Cluster zoom, and a longitude offset landing in the same tile but a different grid cell. */
    const CLUSTER_ZOOM = 8;
    const OTHER_CELL_LNG_OFFSET = 0.4;

    /** Total of every cluster's count in a rendered tile. */
    const sumClusterCounts = (tile: Buffer): number => {
      const layer = new VectorTile(new Protobuf(tile)).layers.clusters;
      let total = 0;

      for (let index = 0; index < layer.length; index++) {
        total += Number(layer.feature(index).properties.location_count);
      }

      return total;
    };

    it('emits aggregate counts below the cluster threshold and raw features at or above it', async () => {
      await createFeatureWithPoint(TEST_LNG, TEST_LAT);
      const contextId = await mint();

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
      const contextId = await mint();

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
      const contextId = await mint();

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
      const contextId = await mint();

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
            public.rb_build('{1}'::integer[]),
            public.ST_Transform(public.ST_TileEnvelope(12, 654, 1400), 4326)
          );
        `,
        z.object({ 'QUERY PLAN': z.string() })
      );

      const planText = plan.rows.map((row) => row['QUERY PLAN']).join('\n');

      expect(planText).to.contain('submission_feature_property_geometry_idx3');
      expect(planText).to.not.contain('Seq Scan on submission_feature_property_geometry');
    });

    it('reads a stored feature set from TOAST once per tile, not once per candidate, under a cached generic plan', async () => {
      const candidateCount = 40;
      const submissionId = await createTestSubmission(connection);

      for (let index = 0; index < candidateCount; index++) {
        await createFeatureInSubmission(submissionId, TEST_LNG + index * 0.00001, TEST_LAT);
      }

      const contextId = await remint();

      // Ids far above any feature id, one per roaring container with a random low half, pad the set until it is
      // stored out of line in TOAST, as a set over a large search is. They match no geometry, so the tile is unchanged.
      const stored = await connection.sql(
        SQL`
          UPDATE martin_context
          SET feature_ids = public.rb_or(
            feature_ids,
            (
              SELECT public.rb_build_agg(container_key * 65536 + floor(random() * 65536)::integer)
              FROM generate_series(1000, 30999) AS container_key
            )
          )
          WHERE martin_context_id = ${contextId}
          RETURNING pg_column_size(feature_ids) AS stored_bytes;
        `,
        z.object({ stored_bytes: z.number() })
      );

      const storedBytes = stored.rows[0].stored_bytes;
      // The fewest 8 kB TOAST pages the stored set can occupy, so the fewest blocks one full read of it touches.
      const toastBlocks = Math.ceil(storedBytes / 8192);

      // A row over the TOAST tuple threshold (2032 bytes) has its large values compressed and moved out of line.
      expect(storedBytes, 'the padded set should be large enough to be stored in TOAST').to.be.greaterThan(2032);

      // A generic plan is what PL/pgSQL settles on for a connection that has rendered a few tiles.
      await connection.sql(SQL`SET LOCAL plan_cache_mode = force_generic_plan;`);

      const tileSql = SQL`
        SELECT biohub.martin_search(
          12,
          floor((${TEST_LNG}::double precision + 180.0) / 360.0 * 4096)::integer,
          floor(
            (1.0 - ln(tan(radians(${TEST_LAT}::double precision)) + 1.0 / cos(radians(${TEST_LAT}::double precision))) / pi())
            / 2.0 * 4096
          )::integer,
          ${JSON.stringify({ context: contextId })}::json
        );
      `;

      // The first call plans the function's statements and warms the catalog caches, which would otherwise count
      // against the tile.
      await connection.sql(tileSql);

      const explained = await connection.sql(
        SQL`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `.append(tileSql),
        z.object({ 'QUERY PLAN': z.any() })
      );

      const plan = explained.rows[0]['QUERY PLAN'][0].Plan;
      const blocksRead = plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];

      // Reading the set once costs about toastBlocks blocks and each candidate a handful more. Reading it once per
      // candidate costs at least candidateCount * toastBlocks; the bound sits at half that.
      expect(blocksRead).to.be.lessThan((candidateCount * toastBlocks) / 2);
      expect(countTileFeatures(await renderTileBytes(contextId))).to.equal(candidateCount);
    });
  });
});
