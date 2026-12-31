import type { Knex } from 'knex';
import { getKnex } from '../database/db';
import { ApiExecuteSQLError, ApiGeneralError, ApiNotFoundError } from '../errors/api-error';
import type { InternalTypedPredicate } from '../models/expression-predicate';
import { CreatePredicatePayload, Predicate, PredicateResolveInput, ReadPredicateNodeRow } from '../models/predicate';
import { BaseRepository } from './base-repository';

/**
 * Query repository for predicate anchor rows, typed payload rows, and predicate read projections.
 */
export class PredicateRepository extends BaseRepository {
  /**
   * Insert predicate anchors by normalized predicate hash.
   *
   * A hash that already has an active row is skipped and not returned. `ON CONFLICT DO NOTHING`
   * against the active-hash unique index makes a writer that races another wait for its commit,
   * rather than aborting the loser's whole transaction with a unique violation. Rows are inserted in
   * hash order, so two writers with overlapping hashes wait in the same order instead of deadlocking.
   *
   * @param {PredicateResolveInput[]} payloads - Predicate attributes including normalized hash.
   * @return {Promise<Predicate[]>} Only the rows this call inserted.
   */
  async insertPredicateAnchors(payloads: PredicateResolveInput[]): Promise<Predicate[]> {
    if (payloads.length === 0) {
      return [];
    }

    const knex = getKnex();
    const query = knex('predicate')
      .insert(payloads.toSorted((a, b) => a.predicate_hash.localeCompare(b.predicate_hash)))
      .onConflict(knex.raw('(predicate_hash) WHERE record_end_date IS NULL'))
      .ignore()
      .returning([
        'predicate_id',
        'feature_property_id',
        'blueprint_feature_type_property_id',
        'feature_property_type_id',
        'predicate_hash'
      ]);

    const response = await this.connection.knex(query, Predicate);
    return response.rows;
  }

  /**
   * Fetch active predicates by normalized hashes.
   *
   * Deduplicates hash inputs before query execution and returns active anchor
   * rows only (`record_end_date IS NULL`).
   *
   * @param {string[]} predicateHashes - Normalized predicate hashes.
   * @return {Promise<Predicate[]>} Matched active predicate rows.
   */
  async getPredicatesByHashes(predicateHashes: string[]): Promise<Predicate[]> {
    if (predicateHashes.length === 0) {
      return [];
    }

    const knex = getKnex();
    const query = knex('predicate')
      .select([
        'predicate_id',
        'feature_property_id',
        'blueprint_feature_type_property_id',
        'feature_property_type_id',
        'predicate_hash'
      ])
      .whereIn('predicate_hash', [...new Set(predicateHashes)])
      .whereNull('record_end_date');

    const response = await this.connection.knex(query, Predicate);
    return response.rows;
  }

  private readonly readPayloadCountExpression = `
    (
      (CASE WHEN ps.predicate_id IS NULL THEN 0 ELSE 1 END) +
      (CASE WHEN pp.predicate_id IS NULL THEN 0 ELSE 1 END) +
      (CASE WHEN pn.predicate_id IS NULL THEN 0 ELSE 1 END) +
      (CASE WHEN pb.predicate_id IS NULL THEN 0 ELSE 1 END) +
      (CASE WHEN pt.predicate_id IS NULL THEN 0 ELSE 1 END) +
      (CASE WHEN px.predicate_id IS NULL THEN 0 ELSE 1 END) +
      (CASE WHEN pg.predicate_id IS NULL THEN 0 ELSE 1 END) +
      (CASE WHEN pc.predicate_id IS NULL THEN 0 ELSE 1 END)
    )
  `;

  private readonly readTypedPredicateExpression = `
    CASE
      WHEN ps.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', ps.operator::text
        ) || CASE
          WHEN ps.operator::text <> 'Exists' THEN jsonb_build_object('value', ps.value)
          ELSE '{}'::jsonb
        END
      WHEN pp.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', pp.operator::text
        ) || CASE
          WHEN pp.operator::text <> 'Exists' THEN jsonb_build_object('value', pp.value)
          ELSE '{}'::jsonb
        END
      WHEN pn.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', pn.operator::text
        ) || CASE
          WHEN pn.operator::text <> 'Exists' THEN jsonb_build_object('value', pn.value)
          ELSE '{}'::jsonb
        END
      WHEN pb.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', pb.operator::text
        ) || CASE
          WHEN pb.operator::text <> 'Exists' THEN jsonb_build_object('value', pb.value)
          ELSE '{}'::jsonb
        END
      WHEN pt.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', pt.operator::text
        ) || CASE
          WHEN pt.operator::text <> 'Exists' AND pt.date_value IS NOT NULL AND pt.time_value IS NOT NULL
            THEN jsonb_build_object('value', pt.date_value::text || 'T' || pt.time_value::text)
          WHEN pt.operator::text <> 'Exists' AND pt.date_value IS NOT NULL
            THEN jsonb_build_object('value', pt.date_value::text)
          WHEN pt.operator::text <> 'Exists' AND pt.time_value IS NOT NULL
            THEN jsonb_build_object('value', pt.time_value::text)
          ELSE '{}'::jsonb
        END
      WHEN px.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', px.operator::text
        ) || CASE
          WHEN px.operator::text <> 'Exists' THEN jsonb_build_object('value', t.itis_tsn)
          ELSE '{}'::jsonb
        END
      WHEN pg.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', pg.operator::text
        ) || CASE
          WHEN pg.operator::text <> 'Exists' THEN jsonb_build_object('value', ST_AsGeoJSON(pg.value)::jsonb)
          ELSE '{}'::jsonb
        END
      WHEN pc.predicate_id IS NOT NULL THEN
        jsonb_build_object(
          'operator', pc.operator::text
        ) || CASE
          WHEN pc.operator::text <> 'Exists' THEN jsonb_build_object('value', pc.contributor_codeset_code_id)
          ELSE '{}'::jsonb
        END
      ELSE NULL
    END
  `;

  /**
   * Build the read query returning a model-shaped predicate node.
   *
   * Query strategy:
   * 1. base subquery reads anchors + typed payload tables and computes:
   *    - `payload_count` (defensive integrity signal),
   *    - `typed_predicate_json` (runtime-shaped typed predicate payload).
   * 2. outer query emits:
   *    - `predicate_id`
   *    - `payload_count`
   *    - `predicate_node` (`ExpressionTreePredicate`-shaped JSON) only when
   *      `payload_count = 1`.
   *
   * This keeps payload-count logic computed once and avoids sparse-row mapper
   * branches in TypeScript.
   * Taxon values are projected back to ITIS TSNs, matching public write inputs.
   * The taxon join stays optional because `Exists` has no taxon reference.
   *
   * @param {string[]} predicateIds - Predicate identifiers to fetch.
   * @return {Knex.QueryBuilder} Knex query builder returning `ReadPredicateNodeRow`-shaped rows.
   */
  private buildReadPredicateQuery(predicateIds: string[]) {
    const knex = getKnex();
    const uniquePredicateIds = [...new Set(predicateIds)];
    const baseReadQuery = knex('predicate as p')
      .select([
        'p.predicate_id',
        'p.feature_property_id',
        'p.blueprint_feature_type_property_id',
        knex.raw(`${this.readPayloadCountExpression} AS payload_count`),
        knex.raw(`${this.readTypedPredicateExpression} AS typed_predicate_json`)
      ])
      .leftJoin('predicate_string as ps', function () {
        this.on('ps.predicate_id', '=', 'p.predicate_id').onNull('ps.record_end_date');
      })
      .leftJoin('predicate_paragraph as pp', function () {
        this.on('pp.predicate_id', '=', 'p.predicate_id').onNull('pp.record_end_date');
      })
      .leftJoin('predicate_number as pn', function () {
        this.on('pn.predicate_id', '=', 'p.predicate_id').onNull('pn.record_end_date');
      })
      .leftJoin('predicate_boolean as pb', function () {
        this.on('pb.predicate_id', '=', 'p.predicate_id').onNull('pb.record_end_date');
      })
      .leftJoin('predicate_timestamp as pt', function () {
        this.on('pt.predicate_id', '=', 'p.predicate_id').onNull('pt.record_end_date');
      })
      .leftJoin('predicate_taxon as px', function () {
        this.on('px.predicate_id', '=', 'p.predicate_id').onNull('px.record_end_date');
      })
      .leftJoin('taxon as t', 't.taxon_id', 'px.taxon_id')
      .leftJoin('predicate_geometry as pg', function () {
        this.on('pg.predicate_id', '=', 'p.predicate_id').onNull('pg.record_end_date');
      })
      .leftJoin('predicate_code as pc', function () {
        this.on('pc.predicate_id', '=', 'p.predicate_id').onNull('pc.record_end_date');
      })
      .whereIn('p.predicate_id', uniquePredicateIds)
      .whereNull('p.record_end_date');

    return knex.from(baseReadQuery.as('base')).select([
      'base.predicate_id',
      'base.payload_count',
      knex.raw(
        `
            CASE
              WHEN base.payload_count = 1 THEN
                jsonb_build_object(
                  'type', 'predicate',
                  'feature_property_id', base.feature_property_id,
                  'blueprint_feature_type_property_id', base.blueprint_feature_type_property_id,
                  'operator', base.typed_predicate_json->>'operator'
                ) || (base.typed_predicate_json - 'operator')
              ELSE NULL
            END AS predicate_node
          `
      )
    ]);
  }

  /**
   * Build a string predicate payload row.
   *
   * `Exists` operators intentionally persist `value = null` to keep payload-row
   * shape consistent with other typed payload tables.
   *
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'string' }>} predicate - Typed string payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildStringPredicateRow(
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'string' }>
  ): Record<string, unknown> {
    const stringValue = predicate.operator === 'Exists' ? null : predicate.value ?? null;

    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      value: stringValue
    };
  }

  /**
   * Build a paragraph predicate payload row.
   *
   * `Exists` operators intentionally persist `value = null` to keep payload-row
   * shape consistent with other typed payload tables.
   *
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'paragraph' }>} predicate - Typed paragraph payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildParagraphPredicateRow(
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'paragraph' }>
  ): Record<string, unknown> {
    const paragraphValue = predicate.operator === 'Exists' ? null : predicate.value ?? null;

    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      value: paragraphValue
    };
  }

  /**
   * Build a number predicate payload row.
   *
   * `Exists` operators intentionally persist `value = null`.
   *
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'number' }>} predicate - Typed number payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildNumberPredicateRow(
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'number' }>
  ): Record<string, unknown> {
    const numberValue = predicate.operator === 'Exists' ? null : predicate.value ?? null;

    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      value: numberValue
    };
  }

  /**
   * Build a boolean predicate payload row.
   *
   * `Exists` operators intentionally persist `value = null`.
   *
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'boolean' }>} predicate - Typed boolean payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildBooleanPredicateRow(
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'boolean' }>
  ): Record<string, unknown> {
    const booleanValue = predicate.operator === 'Exists' ? null : predicate.value ?? null;

    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      value: booleanValue
    };
  }

  /**
   * Build a timestamp predicate payload row.
   *
   * Timestamp payload stores date/time parts separately. For `Exists`, both
   * components are stored as `null`.
   *
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'timestamp' }>} predicate - Typed timestamp payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildTimestampPredicateRow(
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'timestamp' }>
  ): Record<string, unknown> {
    if (predicate.operator !== 'Exists' && predicate.value === undefined) {
      throw new ApiGeneralError('Timestamp predicate value is required', [
        'PredicateRepository->buildTimestampPredicateRow',
        { predicate }
      ]);
    }

    const dateValue = predicate.operator === 'Exists' ? null : predicate.value?.date_value ?? null;
    const timeValue = predicate.operator === 'Exists' ? null : predicate.value?.time_value ?? null;

    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      date_value: dateValue,
      time_value: timeValue
    };
  }

  /**
   * Build a taxon predicate payload row.
   *
   * `Exists` operators intentionally persist `taxon_id = null`.
   *
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'taxon' }>} predicate - Typed taxon payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildTaxonPredicateRow(
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'taxon' }>
  ): Record<string, unknown> {
    if (predicate.operator !== 'Exists' && predicate.value === undefined) {
      throw new ApiGeneralError('Taxon predicate value is required', [
        'PredicateRepository->buildTaxonPredicateRow',
        { predicate }
      ]);
    }

    const taxonId = predicate.operator === 'Exists' ? null : predicate.value;

    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      taxon_id: taxonId
    };
  }

  /**
   * Build a geometry predicate payload row.
   *
   * Geometry payload is persisted using `ST_GeomFromGeoJSON` for non-`Exists`
   * operators and `null` otherwise.
   *
   * @param {Knex} knex - Knex instance used to build queries.
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'geometry' }>} predicate - Typed geometry payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildGeometryPredicateRow(
    knex: Knex,
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'geometry' }>
  ): Record<string, unknown> {
    const geometryValue = predicate.operator === 'Exists' ? null : predicate.value ?? null;
    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      value: geometryValue ? knex.raw('ST_GeomFromGeoJSON(?::json)', [JSON.stringify(geometryValue)]) : null
    };
  }

  /**
   * Build a code predicate payload row.
   *
   * `Exists` operators intentionally persist code id as `null`.
   *
   * @param {string} predicateId - Base predicate identifier.
   * @param {Extract<InternalTypedPredicate, { type: 'code' }>} predicate - Typed code payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildCodePredicateRow(
    predicateId: string,
    predicate: Extract<InternalTypedPredicate, { type: 'code' }>
  ): Record<string, unknown> {
    const contributorCodesetCodeId = predicate.operator === 'Exists' ? null : predicate.value ?? null;

    return {
      predicate_id: predicateId,
      operator: predicate.operator,
      contributor_codeset_code_id: contributorCodesetCodeId
    };
  }

  /**
   * Build the typed payload row for a predicate subtype.
   *
   * @param {Knex} knex - Knex instance used to build queries.
   * @param {string} predicateId - Base predicate identifier.
   * @param {InternalTypedPredicate} predicate - Typed predicate payload.
   * @return {Record<string, unknown>} Payload table row.
   */
  private buildPredicatePayloadRow(
    knex: Knex,
    predicateId: string,
    predicate: InternalTypedPredicate
  ): Record<string, unknown> {
    switch (predicate.type) {
      case 'string':
        return this.buildStringPredicateRow(predicateId, predicate);
      case 'paragraph':
        return this.buildParagraphPredicateRow(predicateId, predicate);
      case 'number':
        return this.buildNumberPredicateRow(predicateId, predicate);
      case 'boolean':
        return this.buildBooleanPredicateRow(predicateId, predicate);
      case 'timestamp':
        return this.buildTimestampPredicateRow(predicateId, predicate);
      case 'taxon':
        return this.buildTaxonPredicateRow(predicateId, predicate);
      case 'geometry':
        return this.buildGeometryPredicateRow(knex, predicateId, predicate);
      case 'code':
        return this.buildCodePredicateRow(predicateId, predicate);
    }
  }

  /**
   * Insert the typed payload rows for predicates of one type.
   *
   * Exactly one typed payload row should exist for each predicate anchor. Every
   * row is built, and so checked, before the insert.
   *
   * @param {InternalTypedPredicate['type']} predicateType - Type of every predicate given.
   * @param {CreatePredicatePayload[]} payloads - Base predicate identifiers with their typed payloads.
   * @return {Promise<void>}
   * @throws {ApiExecuteSQLError} If the insert does not affect exactly one row per payload.
   */
  async insertPredicatePayloads(
    predicateType: InternalTypedPredicate['type'],
    payloads: CreatePredicatePayload[]
  ): Promise<void> {
    if (payloads.length === 0) {
      return;
    }

    const knex = getKnex();
    const rows = payloads.map(({ predicate_id, predicate }) =>
      this.buildPredicatePayloadRow(knex, predicate_id, predicate)
    );

    // Each predicate type is stored in the payload table named for it.
    const response = await this.connection.knex(knex(`predicate_${predicateType}`).insert(rows));

    if (response.rowCount !== rows.length) {
      throw new ApiExecuteSQLError('Failed to write typed predicate payload', [
        'PredicateRepository->insertPredicatePayloads',
        `rowCount was ${response.rowCount}, expected ${rows.length}`,
        { predicateType }
      ]);
    }
  }

  /**
   * Read one predicate id into the expression-tree predicate shape.
   *
   * This is the single-id convenience wrapper around the read query + parse
   * pipeline.
   *
   * @param {string} predicateId - Predicate identifier.
   * @return {Promise<ReadPredicateNodeRow>} Read predicate row.
   * @throws {ApiNotFoundError} If no active predicate row exists for the id.
   */
  async readPredicateNode(predicateId: string): Promise<ReadPredicateNodeRow> {
    const query = this.buildReadPredicateQuery([predicateId]);
    const response = await this.connection.knex(query, ReadPredicateNodeRow);
    const rows = response.rows;

    if (rows.length === 0) {
      throw new ApiNotFoundError('predicate not found', ['PredicateRepository->readPredicateNode', { predicateId }]);
    }

    return rows[0];
  }

  /**
   * Read multiple predicate ids and preserve caller-provided order.
   *
   * Query results are indexed by `predicate_id`, then mapped in the caller's
   * original id order so higher-level tree reconstruction preserves authored
   * clause ordering.
   *
   * @param {string[]} predicateIds - Predicate identifiers.
   * @return {Promise<ReadPredicateNodeRow[]>} Read predicate rows in input order.
   * @throws {ApiNotFoundError} If any requested predicate id is missing.
   */
  async readPredicateNodes(predicateIds: string[]): Promise<ReadPredicateNodeRow[]> {
    if (predicateIds.length === 0) {
      return [];
    }

    const query = this.buildReadPredicateQuery(predicateIds);
    const response = await this.connection.knex(query, ReadPredicateNodeRow);
    const rows = response.rows;
    const seenIds = new Set<string>();

    for (const row of rows) {
      if (seenIds.has(row.predicate_id)) {
        throw new ApiExecuteSQLError('Duplicate predicate read rows detected', [
          'PredicateRepository->readPredicateNodes',
          { predicateId: row.predicate_id }
        ]);
      }
      seenIds.add(row.predicate_id);
    }

    const byId = new Map<string, ReadPredicateNodeRow>(rows.map((row) => [row.predicate_id, row]));

    return predicateIds.map((predicateId) => {
      const row = byId.get(predicateId);
      if (!row) {
        throw new ApiNotFoundError('predicate not found', ['PredicateRepository->readPredicateNodes', { predicateId }]);
      }
      return row;
    });
  }
}
