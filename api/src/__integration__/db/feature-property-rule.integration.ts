// Integration tests for the rules of calculated feature properties, against a real database.
//
// Verifies the table itself, that a property's rules are read and saved as one ordered list, that each supported
// property type stores and returns its value, and that every invalid list is refused without touching the rules
// saved before it.
//
// A refused save is followed by a read on the same connection, without a rollback in between, so a save that had
// already changed the rules when it was refused is seen.
//
// Everything runs in a transaction that is ROLLED BACK after each test, except the simultaneous saves at the end: a
// lock is only observable across sessions, so their properties and Blueprints are COMMITTED and deleted explicitly.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomInt, randomUUID } from 'node:crypto';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiConflictError, ApiNotFoundError, ApiValidationError } from '../../errors/api-error';
import { ensureHTTPError } from '../../errors/http-error';
import { ExpressionTree } from '../../models/expression-tree';
import { FeaturePropertyRuleDetail, FeaturePropertyRuleRequest } from '../../models/feature-property-rule';
import { BlueprintCompositionService } from '../../services/blueprint-composition-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { FeaturePropertyRuleService } from '../../services/feature-property-rule-service';
import { allOf, anyOf, predicate } from '../helpers/test-expression-helpers';
import {
  createAssignedFeatureProperty,
  createTaxon,
  featureTypeIdByName
} from '../helpers/test-feature-property-helpers';

/** Create a property that is not calculated. */
async function createPlainProperty(connection: IDBConnection, propertyType: string): Promise<number> {
  return (await createAssignedFeatureProperty(connection, propertyType, [])).featurePropertyId;
}

/** Create a calculated property. */
async function createCalculatedProperty(connection: IDBConnection, propertyType: string): Promise<number> {
  const featurePropertyId = await createPlainProperty(connection, propertyType);
  const updated = await connection.sql(SQL`
    UPDATE feature_property SET calculated_value = true WHERE feature_property_id = ${featurePropertyId};
  `);
  expect(updated.rowCount, 'calculated property').to.equal(1);
  return featurePropertyId;
}

/** The active rows of a property's rules, in position order, as the table holds them. */
async function getActiveRows(connection: IDBConnection, featurePropertyId: number) {
  const { rows } = await connection.sql(SQL`
    SELECT r.feature_property_rule_id, r.predicate_id, r.expression_id, r.expression_result, r.sort
    FROM feature_property_rule r
    JOIN predicate p ON p.predicate_id = r.predicate_id
    WHERE p.feature_property_id = ${featurePropertyId}
      AND r.record_end_date IS NULL
    ORDER BY r.sort, r.feature_property_rule_id;
  `);
  return rows;
}

/** What a rule says, without its generated id. */
function withoutIds(rules: FeaturePropertyRuleDetail[]) {
  return rules.map(({ sort, value, expression, expression_result }) => ({
    sort,
    value,
    expression,
    expression_result
  }));
}

/** Run a save that must be refused, and return what it threw. */
async function getSaveError(save: Promise<unknown>): Promise<unknown> {
  let thrown: unknown;
  try {
    await save;
  } catch (error) {
    thrown = error;
  }
  expect(thrown, 'the save should be refused').to.not.be.undefined;
  return thrown;
}

function expectBadRequest(error: unknown): void {
  expect(error).to.be.instanceOf(ApiValidationError);
  expect(ensureHTTPError(error).status).to.equal(400);
}

describe('Feature property rules (integration)', function () {
  this.timeout(30000);

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  describe('in one session', () => {
    let connection: IDBConnection;
    let service: FeaturePropertyRuleService;
    // Plain string properties for conditions, in ascending id order.
    let conditionA: number;
    let conditionB: number;
    let conditionC: number;

    beforeEach(async () => {
      connection = getAPIUserDBConnection();
      await connection.open();
      service = new FeaturePropertyRuleService(connection);
      conditionA = await createPlainProperty(connection, 'string');
      conditionB = await createPlainProperty(connection, 'string');
      conditionC = await createPlainProperty(connection, 'string');
    });

    afterEach(async () => {
      await connection.rollback();
      connection.release();
    });

    const when = (value: string): ExpressionTree => allOf(predicate(conditionA, 'Equals', value));

    /** A condition that uses the given property at the top level. */
    const using = (featurePropertyId: number): ExpressionTree => allOf(predicate(featurePropertyId, 'Exists'));

    // Trees are written in the order they are stored in, so a read can be compared with what was saved: nested groups
    // first, then predicates by ascending property id.

    /** A condition that uses the given property only inside a nested group. */
    const usingNested = (featurePropertyId: number): ExpressionTree =>
      allOf(
        anyOf(predicate(conditionB, 'Equals', 'b'), predicate(featurePropertyId, 'Exists')),
        predicate(conditionA, 'Equals', 'a')
      );

    const placements = [
      { level: 'at the top level', build: using },
      { level: 'in a nested group', build: usingNested }
    ];

    /** Save one rule for a property, check that it is there, and return what must survive a refused save. */
    async function saveEarlierRule(
      featurePropertyId: number,
      value: string | number | boolean,
      expression: ExpressionTree = when('earlier')
    ) {
      await service.replaceFeaturePropertyRules(featurePropertyId, [{ value, expression }]);
      const rules = await service.getFeaturePropertyRules(featurePropertyId);
      expect(withoutIds(rules), 'earlier rules').to.eql([{ sort: 1, value, expression, expression_result: true }]);
      const rows = await getActiveRows(connection, featurePropertyId);
      expect(rows, 'earlier rows').to.have.length(1);
      return { featurePropertyId, rules, rows };
    }

    async function expectUnchanged(earlier: Awaited<ReturnType<typeof saveEarlierRule>>): Promise<void> {
      expect(await service.getFeaturePropertyRules(earlier.featurePropertyId)).to.eql(earlier.rules);
      expect(await getActiveRows(connection, earlier.featurePropertyId)).to.eql(earlier.rows);
    }

    /** Run the checks that are deferred to commit now, so a transaction that could not commit fails here. */
    async function runDeferredChecks(): Promise<void> {
      await connection.sql(SQL`SET CONSTRAINTS ALL IMMEDIATE;`);
    }

    /**
     * Retire a property. What was saved before is checked first, as it would have been by its own commit; the checks
     * are then deferred again for what follows.
     */
    async function retireProperty(featurePropertyId: number): Promise<void> {
      await runDeferredChecks();
      await connection.sql(SQL`SET CONSTRAINTS ALL DEFERRED;`);
      const retired = await connection.sql(SQL`
        UPDATE feature_property SET record_end_date = now() WHERE feature_property_id = ${featurePropertyId};
      `);
      expect(retired.rowCount, 'retired property').to.equal(1);
    }

    describe('the table', () => {
      it('has the required columns with their types, nullability and defaults, and no property column', async () => {
        const { rows } = await connection.sql(SQL`
          SELECT column_name, data_type, is_nullable, column_default
          FROM information_schema.columns
          WHERE table_schema = 'biohub' AND table_name = 'feature_property_rule';
        `);
        const columns = new Map(rows.map((row) => [row.column_name, row]));

        expect([...columns.keys()]).to.have.members([
          'feature_property_rule_id',
          'predicate_id',
          'expression_id',
          'expression_result',
          'sort',
          'record_end_date',
          'create_date',
          'create_user',
          'update_date',
          'update_user',
          'revision_count'
        ]);
        expect([...columns.keys()]).to.not.include('feature_property_id');

        expect(columns.get('feature_property_rule_id')).to.include({ data_type: 'uuid', is_nullable: 'NO' });
        expect(columns.get('predicate_id')).to.include({ is_nullable: 'NO' });
        expect(columns.get('expression_id')).to.include({ is_nullable: 'NO' });
        expect(columns.get('expression_result')).to.include({
          data_type: 'boolean',
          is_nullable: 'NO',
          column_default: 'true'
        });
        expect(columns.get('sort')).to.include({ is_nullable: 'NO' });
        expect(columns.get('record_end_date')).to.include({ is_nullable: 'YES' });
      });

      it('has the rule id as its primary key', async () => {
        const { rows } = await connection.sql(SQL`
          SELECT a.attname::text AS column_name
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
          WHERE i.indrelid = 'biohub.feature_property_rule'::regclass AND i.indisprimary;
        `);

        expect(rows).to.eql([{ column_name: 'feature_property_rule_id' }]);
      });

      it('has the audit and journal triggers', async () => {
        const { rows } = await connection.sql(SQL`
          SELECT tgname::text AS trigger_name
          FROM pg_trigger
          WHERE tgrelid = 'biohub.feature_property_rule'::regclass AND NOT tgisinternal;
        `);

        expect(rows.map((row) => row.trigger_name)).to.include.members([
          'audit_feature_property_rule',
          'journal_feature_property_rule'
        ]);
      });

      it('has a comment on the table and on every column', async () => {
        const table = await connection.sql(SQL`
          SELECT obj_description('biohub.feature_property_rule'::regclass, 'pg_class') AS comment;
        `);
        const uncommented = await connection.sql(SQL`
          SELECT attname::text AS column_name
          FROM pg_attribute
          WHERE attrelid = 'biohub.feature_property_rule'::regclass
            AND attnum > 0
            AND NOT attisdropped
            AND coalesce(col_description(attrelid, attnum), '') = '';
        `);

        expect(table.rows[0].comment).to.be.a('string').that.is.not.empty;
        expect(uncommented.rows).to.eql([]);
      });

      it('numbers the active rows of three saved rules 1, 2, 3 in list order', async () => {
        const property = await createCalculatedProperty(connection, 'string');

        await service.replaceFeaturePropertyRules(property, [
          { value: 'zebra', expression: when('1') },
          { value: 'aspen', expression: when('2') },
          { value: 'moose', expression: when('3') }
        ]);

        const { rows } = await connection.sql(SQL`
          SELECT r.sort, ps.value
          FROM feature_property_rule r
          JOIN predicate p ON p.predicate_id = r.predicate_id
          JOIN predicate_string ps ON ps.predicate_id = p.predicate_id
          WHERE p.feature_property_id = ${property} AND r.record_end_date IS NULL
          ORDER BY r.sort;
        `);
        expect(rows).to.eql([
          { sort: 1, value: 'zebra' },
          { sort: 2, value: 'aspen' },
          { sort: 3, value: 'moose' }
        ]);
      });
    });

    describe('reading', () => {
      it('returns the rules in order, each with its value, expression tree and expression result', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const nested = allOf(
          anyOf(predicate(conditionB, 'Equals', 'b'), predicate(conditionC, 'StartsWith', 'c')),
          predicate(conditionA, 'Equals', 'a')
        );

        const saved = await service.replaceFeaturePropertyRules(property, [
          { value: 'zebra', expression: nested },
          { value: 'aspen', expression: when('2'), expressionResult: false },
          { value: 'moose', expression: when('3'), expressionResult: true }
        ]);
        const rules = await service.getFeaturePropertyRules(property);

        expect(withoutIds(rules)).to.eql([
          { sort: 1, value: 'zebra', expression: nested, expression_result: true },
          { sort: 2, value: 'aspen', expression: when('2'), expression_result: false },
          { sort: 3, value: 'moose', expression: when('3'), expression_result: true }
        ]);
        const rows = await getActiveRows(connection, property);
        expect(rules.map((rule) => rule.feature_property_rule_id)).to.eql(
          rows.map((row) => row.feature_property_rule_id)
        );
        expect(saved, 'the save returns what a read returns').to.eql(rules);
      });

      it('returns an empty list for a calculated property without rules', async () => {
        const property = await createCalculatedProperty(connection, 'string');

        expect(await service.getFeaturePropertyRules(property)).to.eql([]);
      });

      it('returns an empty list for a property id that does not exist', async () => {
        expect(await service.getFeaturePropertyRules(2_147_483_647)).to.eql([]);
      });
    });

    describe('saving a whole list', () => {
      it('returns only the last list, in its order, after replacing, reordering and repeating a value', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const ruleA = { value: 'A', expression: when('a') };
        const ruleB = { value: 'B', expression: when('b') };
        const ruleC = { value: 'C', expression: when('c'), expressionResult: false };

        await service.replaceFeaturePropertyRules(property, [ruleA, ruleB, ruleC]);
        expect(withoutIds(await service.getFeaturePropertyRules(property))).to.eql([
          { sort: 1, value: 'A', expression: when('a'), expression_result: true },
          { sort: 2, value: 'B', expression: when('b'), expression_result: true },
          { sort: 3, value: 'C', expression: when('c'), expression_result: false }
        ]);

        await service.replaceFeaturePropertyRules(property, [ruleC, ruleA]);
        expect(withoutIds(await service.getFeaturePropertyRules(property))).to.eql([
          { sort: 1, value: 'C', expression: when('c'), expression_result: false },
          { sort: 2, value: 'A', expression: when('a'), expression_result: true }
        ]);

        await service.replaceFeaturePropertyRules(property, [
          { value: 'same', expression: when('x') },
          { value: 'other', expression: when('y') },
          { value: 'same', expression: when('z') }
        ]);
        expect(withoutIds(await service.getFeaturePropertyRules(property))).to.eql([
          { sort: 1, value: 'same', expression: when('x'), expression_result: true },
          { sort: 2, value: 'other', expression: when('y'), expression_result: true },
          { sort: 3, value: 'same', expression: when('z'), expression_result: true }
        ]);
        expect(await getActiveRows(connection, property)).to.have.length(3);
      });

      it('gives the same rules when the same list is saved twice, and when a list that was read is saved back', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const list: FeaturePropertyRuleRequest[] = [
          { value: 'zebra', expression: when('1'), expressionResult: false },
          { value: 'aspen', expression: when('2') }
        ];
        const expected = [
          { sort: 1, value: 'zebra', expression: when('1'), expression_result: false },
          { sort: 2, value: 'aspen', expression: when('2'), expression_result: true }
        ];

        await service.replaceFeaturePropertyRules(property, list);
        expect(withoutIds(await service.getFeaturePropertyRules(property)), 'first save').to.eql(expected);

        await service.replaceFeaturePropertyRules(property, list);
        const read = await service.getFeaturePropertyRules(property);
        expect(withoutIds(read), 'second save').to.eql(expected);

        await service.replaceFeaturePropertyRules(
          property,
          read.map(({ value, expression, expression_result }) => ({
            value,
            expression,
            expressionResult: expression_result
          }))
        );
        expect(withoutIds(await service.getFeaturePropertyRules(property)), 'saved back').to.eql(expected);
        expect(await getActiveRows(connection, property)).to.have.length(2);
      });

      it('removes every rule when an empty list is saved', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        await saveEarlierRule(property, 'earlier');

        await service.replaceFeaturePropertyRules(property, []);

        expect(await service.getFeaturePropertyRules(property)).to.eql([]);
        expect(await getActiveRows(connection, property)).to.eql([]);
      });
    });

    describe('a value of each type', () => {
      const valueCases: { name: string; propertyType: string; values: (string | number | boolean)[] }[] = [
        { name: 'string', propertyType: 'string', values: ['Historical Site'] },
        { name: 'paragraph', propertyType: 'paragraph', values: ['A longer note. It has two sentences.'] },
        { name: 'decimal and negative number', propertyType: 'number', values: [12.75, -40] },
        { name: 'true and false boolean', propertyType: 'boolean', values: [true, false] },
        { name: '250-character string', propertyType: 'string', values: ['x'.repeat(250)] },
        { name: '250-character paragraph', propertyType: 'paragraph', values: ['x'.repeat(250)] }
      ];

      for (const { name, propertyType, values } of valueCases) {
        it(`reads back a ${name} value as it was set`, async () => {
          const property = await createCalculatedProperty(connection, propertyType);

          await service.replaceFeaturePropertyRules(
            property,
            values.map((value) => ({ value, expression: when('a') }))
          );

          const rules = await service.getFeaturePropertyRules(property);
          expect(rules.map((rule) => rule.value)).to.eql(values);
        });
      }

      it('reads back a taxon set by ITIS TSN, and one set by scientific name, as the TSN', async () => {
        const property = await createCalculatedProperty(connection, 'taxon');
        const suffix = randomUUID().slice(0, 8);
        const tsn = 1_900_000_000 + randomInt(90_000_000);
        await createTaxon(connection, `Ruleus numerus ${suffix}`, null, tsn);
        await createTaxon(connection, `Ruleus nominis ${suffix}`, null, tsn + 1);

        await service.replaceFeaturePropertyRules(property, [
          { value: tsn, expression: when('a') },
          { value: `Ruleus nominis ${suffix}`, expression: when('b') }
        ]);

        const rules = await service.getFeaturePropertyRules(property);
        expect(rules.map((rule) => rule.value)).to.eql([tsn, tsn + 1]);
      });
    });

    describe('refusing a property that cannot have rules', () => {
      it('refuses a list of rules, and an empty list, for a property that is not calculated', async () => {
        const property = await createPlainProperty(connection, 'string');

        expectBadRequest(
          await getSaveError(service.replaceFeaturePropertyRules(property, [{ value: 'elk', expression: when('a') }]))
        );
        expect(await getActiveRows(connection, property)).to.eql([]);

        expectBadRequest(await getSaveError(service.replaceFeaturePropertyRules(property, [])));
        expect(await getActiveRows(connection, property)).to.eql([]);
      });

      const unsupportedTypes = [
        { propertyType: 'datetime', value: '2026-01-31' },
        { propertyType: 'spatial', value: '{"type":"Point","coordinates":[-123.4,48.4]}' },
        { propertyType: 'code', value: 'a-code' }
      ];

      for (const { propertyType, value } of unsupportedTypes) {
        it(`refuses rules for a calculated ${propertyType} property`, async () => {
          const property = await createCalculatedProperty(connection, propertyType);

          expectBadRequest(
            await getSaveError(service.replaceFeaturePropertyRules(property, [{ value, expression: when('a') }]))
          );

          expect(await getActiveRows(connection, property)).to.eql([]);
        });
      }
    });

    describe('refusing a value that does not fit the property type', () => {
      const misfits: {
        name: string;
        propertyType: string;
        valid: string | number | boolean;
        invalid: string | number | boolean;
      }[] = [
        { name: 'a number for a string property', propertyType: 'string', valid: 'elk', invalid: 5 },
        { name: 'a word for a number property', propertyType: 'number', valid: 1, invalid: 'twelve' },
        { name: 'digits as text for a number property', propertyType: 'number', valid: 1, invalid: '12' },
        { name: 'a word for a boolean property', propertyType: 'boolean', valid: true, invalid: 'yes' },
        { name: '"true" as text for a boolean property', propertyType: 'boolean', valid: false, invalid: 'true' },
        {
          name: 'text of 251 characters for a string property',
          propertyType: 'string',
          valid: 'elk',
          invalid: 'x'.repeat(251)
        },
        {
          name: 'text of 251 characters for a paragraph property',
          propertyType: 'paragraph',
          valid: 'elk',
          invalid: 'x'.repeat(251)
        }
      ];

      for (const { name, propertyType, valid, invalid } of misfits) {
        it(`refuses ${name} and keeps the earlier rules`, async () => {
          const property = await createCalculatedProperty(connection, propertyType);
          const earlier = await saveEarlierRule(property, valid);

          // The first rule is valid, so the whole list is refused for its second.
          const error = await getSaveError(
            service.replaceFeaturePropertyRules(property, [
              { value: valid, expression: when('new') },
              { value: invalid, expression: when('new') }
            ])
          );

          expectBadRequest(error);
          await expectUnchanged(earlier);
        });
      }

      const unknownTaxa: { name: string; value: string | number }[] = [
        { name: 'an unknown ITIS TSN', value: 2_147_483_646 },
        { name: 'an unknown scientific name', value: 'Nonexistus acceptanceus' }
      ];

      for (const { name, value } of unknownTaxa) {
        it(`refuses ${name} for a taxon property and keeps the earlier rules`, async () => {
          const property = await createCalculatedProperty(connection, 'taxon');
          const tsn = 1_900_000_000 + randomInt(90_000_000);
          await createTaxon(connection, `Ruleus notus ${randomUUID().slice(0, 8)}`, null, tsn);
          const earlier = await saveEarlierRule(property, tsn);

          const error = await getSaveError(
            service.replaceFeaturePropertyRules(property, [
              { value: tsn, expression: when('new') },
              { value, expression: when('new') }
            ])
          );

          expectBadRequest(error);
          await expectUnchanged(earlier);
        });
      }
    });

    describe('refusing rules that depend on other rules', () => {
      for (const { level, build } of placements) {
        it(`refuses a condition that uses the property itself ${level} and keeps the earlier rules`, async () => {
          const property = await createCalculatedProperty(connection, 'string');
          const earlier = await saveEarlierRule(property, 'earlier');

          const error = await getSaveError(
            service.replaceFeaturePropertyRules(property, [
              { value: 'elk', expression: when('new') },
              { value: 'deer', expression: build(property) }
            ])
          );

          expectBadRequest(error);
          await expectUnchanged(earlier);
        });

        it(`refuses a condition that uses the property itself ${level} when the property has no rules yet`, async () => {
          const property = await createCalculatedProperty(connection, 'string');

          const error = await getSaveError(
            service.replaceFeaturePropertyRules(property, [{ value: 'deer', expression: build(property) }])
          );

          expectBadRequest(error);
          expect(await getActiveRows(connection, property)).to.eql([]);
        });

        it(`refuses a condition that uses a property with rules ${level} and keeps the earlier rules of both`, async () => {
          const property = await createCalculatedProperty(connection, 'string');
          const other = await createCalculatedProperty(connection, 'string');
          const earlier = await saveEarlierRule(property, 'earlier');
          const otherEarlier = await saveEarlierRule(other, 'other');

          const error = await getSaveError(
            service.replaceFeaturePropertyRules(property, [
              { value: 'elk', expression: when('new') },
              { value: 'deer', expression: build(other) }
            ])
          );

          expectBadRequest(error);
          await expectUnchanged(earlier);
          await expectUnchanged(otherEarlier);
        });

        it(`refuses rules for a property that another property's rules use ${level} and keeps the other's rules`, async () => {
          const property = await createCalculatedProperty(connection, 'string');
          const other = await createCalculatedProperty(connection, 'string');
          const otherEarlier = await saveEarlierRule(other, 'other', build(property));

          const error = await getSaveError(
            service.replaceFeaturePropertyRules(property, [{ value: 'elk', expression: when('new') }])
          );

          expectBadRequest(error);
          expect(await service.getFeaturePropertyRules(property)).to.eql([]);
          expect(await getActiveRows(connection, property)).to.eql([]);
          await expectUnchanged(otherEarlier);
        });
      }
    });

    describe('rules that were cleared, or belong to a retired property', () => {
      it('accepts a condition that uses a property whose rules were cleared', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const other = await createCalculatedProperty(connection, 'string');
        await saveEarlierRule(other, 'other');
        await service.replaceFeaturePropertyRules(other, []);

        await service.replaceFeaturePropertyRules(property, [{ value: 'elk', expression: using(other) }]);
        await runDeferredChecks();

        expect(withoutIds(await service.getFeaturePropertyRules(property))).to.eql([
          { sort: 1, value: 'elk', expression: using(other), expression_result: true }
        ]);
      });

      it('accepts rules for a property that only cleared rules of another property used', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const other = await createCalculatedProperty(connection, 'string');
        await saveEarlierRule(other, 'other', using(property));
        await service.replaceFeaturePropertyRules(other, []);

        await service.replaceFeaturePropertyRules(property, [{ value: 'elk', expression: when('new') }]);
        await runDeferredChecks();

        expect(withoutIds(await service.getFeaturePropertyRules(property))).to.eql([
          { sort: 1, value: 'elk', expression: when('new'), expression_result: true }
        ]);
      });

      it('accepts rules for a property that only the rules of a retired property use', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const other = await createCalculatedProperty(connection, 'string');
        await saveEarlierRule(other, 'other', using(property));
        await retireProperty(other);

        await service.replaceFeaturePropertyRules(property, [{ value: 'elk', expression: when('new') }]);
        await runDeferredChecks();

        expect(withoutIds(await service.getFeaturePropertyRules(property))).to.eql([
          { sort: 1, value: 'elk', expression: when('new'), expression_result: true }
        ]);
      });

      it('accepts a stored condition that uses a property with rules that was retired after it was stored', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const other = await createCalculatedProperty(connection, 'string');
        await saveEarlierRule(other, 'other');
        await new ExpressionTreeService(connection).writeExpressionTree(using(other));
        await retireProperty(other);

        await service.replaceFeaturePropertyRules(property, [{ value: 'elk', expression: using(other) }]);
        await runDeferredChecks();

        expect(withoutIds(await service.getFeaturePropertyRules(property))).to.eql([
          { sort: 1, value: 'elk', expression: using(other), expression_result: true }
        ]);
      });

      it('answers not found when saving for a retired property, and keeps its earlier rules', async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const earlier = await saveEarlierRule(property, 'earlier');
        await retireProperty(property);

        const error = await getSaveError(
          service.replaceFeaturePropertyRules(property, [{ value: 'elk', expression: when('new') }])
        );

        expect(error).to.be.instanceOf(ApiNotFoundError);
        expect(ensureHTTPError(error).status).to.equal(404);
        // The table, not a read: what a read returns for a retired property is not specified.
        expect(await getActiveRows(connection, property)).to.eql(earlier.rows);
      });

      it("accepts an empty list for a property without rules that another property's rules use", async () => {
        const property = await createCalculatedProperty(connection, 'string');
        const other = await createCalculatedProperty(connection, 'string');
        const otherEarlier = await saveEarlierRule(other, 'other', using(property));

        await service.replaceFeaturePropertyRules(property, []);

        expect(await service.getFeaturePropertyRules(property)).to.eql([]);
        await expectUnchanged(otherEarlier);
      });
    });

    describe('refusing a condition tied to one Blueprint assignment', () => {
      for (const level of ['at the top level', 'in a nested group']) {
        it(`refuses a condition with a Blueprint assignment ${level} and keeps the earlier rules`, async () => {
          const property = await createCalculatedProperty(connection, 'string');
          const assigned = await createAssignedFeatureProperty(connection, 'string', ['survey']);
          const tied = {
            ...predicate(assigned.featurePropertyId, 'Equals', 'tied'),
            blueprint_feature_type_property_id: assigned.assignments.survey
          };
          const expression =
            level === 'at the top level'
              ? allOf(tied)
              : allOf(anyOf(predicate(conditionB, 'Equals', 'b'), tied), predicate(conditionA, 'Equals', 'a'));
          const earlier = await saveEarlierRule(property, 'earlier');

          const error = await getSaveError(
            service.replaceFeaturePropertyRules(property, [
              { value: 'elk', expression: when('new') },
              { value: 'deer', expression }
            ])
          );

          expectBadRequest(error);
          await expectUnchanged(earlier);
        });
      }
    });
  });

  describe('two saves at the same time', () => {
    let firstConnection: IDBConnection;
    let secondConnection: IDBConnection;
    // The second session's work. It never rejects: its error is kept in the outcome.
    let secondSave: Promise<void> | undefined;
    // Committed fixtures, in ascending id order.
    let condition: number;
    let lowerProperty: number;
    let higherProperty: number;
    let committedPropertyIds: number[];
    let committedBlueprintIds: number[];

    beforeEach(async () => {
      secondSave = undefined;
      committedPropertyIds = [];
      committedBlueprintIds = [];

      await inCommittedSession(async (connection) => {
        condition = await createPlainProperty(connection, 'string');
        lowerProperty = await createCalculatedProperty(connection, 'string');
        higherProperty = await createCalculatedProperty(connection, 'string');
        committedPropertyIds = [condition, lowerProperty, higherProperty];
      });

      firstConnection = getAPIUserDBConnection();
      secondConnection = getAPIUserDBConnection();
      await firstConnection.open();
      await secondConnection.open();
      await boundWaits(firstConnection);
      await boundWaits(secondConnection);
    });

    afterEach(async () => {
      try {
        // The lock holder first, then the waiter's save: once it has settled, nothing it runs can land after its
        // own rollback.
        await firstConnection.rollback();
        await secondSave;
        await secondConnection.rollback();
      } finally {
        firstConnection.release();
        secondConnection.release();
        await deleteCommittedFixtures();
      }
    });

    /** Fail a statement instead of hanging the suite if a lock is never released. */
    async function boundWaits(connection: IDBConnection): Promise<void> {
      await connection.sql(SQL`SET LOCAL lock_timeout = '5s';`);
      await connection.sql(SQL`SET LOCAL statement_timeout = '10s';`);
    }

    /** Run work in a session of its own and commit it. */
    async function inCommittedSession<T>(work: (connection: IDBConnection) => Promise<T>): Promise<T> {
      const connection = getAPIUserDBConnection();
      try {
        await connection.open();
        await boundWaits(connection);
        const result = await work(connection);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }

    async function deleteCommittedFixtures(): Promise<void> {
      await inCommittedSession(async (connection) => {
        const expressions = await connection.sql(SQL`
          SELECT DISTINCT ec.expression_id
          FROM expression_clause ec
          JOIN predicate p ON p.predicate_id = ec.predicate_id
          WHERE p.feature_property_id = ANY(${committedPropertyIds}::integer[]);
        `);
        const expressionIds = expressions.rows.map((row) => row.expression_id);

        await connection.sql(SQL`
          DELETE FROM feature_property_rule
          WHERE predicate_id IN (
            SELECT predicate_id FROM predicate WHERE feature_property_id = ANY(${committedPropertyIds}::integer[])
          );
        `);
        // Clauses and typed predicate rows go with their expression and predicate.
        await connection.sql(SQL`DELETE FROM expression WHERE expression_id = ANY(${expressionIds}::uuid[]);`);
        await connection.sql(SQL`
          DELETE FROM predicate WHERE feature_property_id = ANY(${committedPropertyIds}::integer[]);
        `);
        await connection.sql(SQL`
          DELETE FROM blueprint_feature_type_property
          WHERE blueprint_feature_type_id IN (
            SELECT blueprint_feature_type_id FROM blueprint_feature_type
            WHERE blueprint_id = ANY(${committedBlueprintIds}::integer[])
          );
        `);
        await connection.sql(SQL`
          DELETE FROM blueprint_feature_type WHERE blueprint_id = ANY(${committedBlueprintIds}::integer[]);
        `);
        await connection.sql(SQL`DELETE FROM blueprint WHERE blueprint_id = ANY(${committedBlueprintIds}::integer[]);`);
        await connection.sql(SQL`
          DELETE FROM feature_property WHERE feature_property_id = ANY(${committedPropertyIds}::integer[]);
        `);
      });
    }

    /** Commit a draft Blueprint with one feature type, which has the given property as an optional one. */
    async function commitDraftBlueprint(featurePropertyId: number) {
      return inCommittedSession(async (connection) => {
        const blueprint = await connection.sql(SQL`
          INSERT INTO blueprint (version_number, name)
          SELECT MAX(version_number) + 1, ${`Rules test ${randomUUID()}`} FROM blueprint
          RETURNING blueprint_id;
        `);
        const blueprintId: number = blueprint.rows[0].blueprint_id;
        committedBlueprintIds.push(blueprintId);

        const featureTypeId = await featureTypeIdByName(connection, 'capture');
        const featureType = await connection.sql(SQL`
          INSERT INTO blueprint_feature_type (blueprint_id, feature_type_id)
          VALUES (${blueprintId}, ${featureTypeId})
          RETURNING blueprint_feature_type_id;
        `);
        const blueprintFeatureTypeId: number = featureType.rows[0].blueprint_feature_type_id;

        const assignment = await connection.sql(SQL`
          INSERT INTO blueprint_feature_type_property (blueprint_feature_type_id, feature_property_id, required_value)
          VALUES (${blueprintFeatureTypeId}, ${featurePropertyId}, false)
          RETURNING blueprint_feature_type_property_id;
        `);
        const assignmentId: number = assignment.rows[0].blueprint_feature_type_property_id;

        return { blueprintId, blueprintFeatureTypeId, assignmentId };
      });
    }

    /** Which properties a Blueprint's committed assignments hold, and whether each is required. */
    async function readCommittedAssignments(blueprintId: number) {
      return inCommittedSession(async (connection) => {
        const { rows } = await connection.sql(SQL`
          SELECT property.feature_property_id, property.required_value
          FROM blueprint_feature_type_property property
          JOIN blueprint_feature_type type USING (blueprint_feature_type_id)
          WHERE type.blueprint_id = ${blueprintId}
          ORDER BY property.blueprint_feature_type_property_id;
        `);
        return rows;
      });
    }

    /** Start a save in the second session without waiting for it, and record how it ends. */
    function startSecondSave(featurePropertyId: number, rules: FeaturePropertyRuleRequest[]) {
      return startSecond(
        new FeaturePropertyRuleService(secondConnection).replaceFeaturePropertyRules(featurePropertyId, rules)
      );
    }

    /** Follow work running in the second session without waiting for it, and record how it ends. */
    function startSecond(work: Promise<unknown>) {
      const outcome: { settled: boolean; error: unknown } = { settled: false, error: undefined };
      secondSave = work
        .then(() => undefined)
        .catch((error: unknown) => {
          outcome.error = error;
        })
        .finally(() => {
          outcome.settled = true;
        });
      return outcome;
    }

    /** What a property's committed rules say, read in a session of its own. */
    async function readCommitted(featurePropertyId: number) {
      return inCommittedSession(async (connection) => {
        const rules = await new FeaturePropertyRuleService(connection).getFeaturePropertyRules(featurePropertyId);
        const rows = await getActiveRows(connection, featurePropertyId);
        expect(rows, 'active rows').to.have.length(rules.length);
        return withoutIds(rules);
      });
    }

    const when = (value: string): ExpressionTree => allOf(predicate(condition, 'Equals', value));

    it("a second save for a property waits for one in flight, and the rules are exactly the second save's list", async () => {
      await new FeaturePropertyRuleService(firstConnection).replaceFeaturePropertyRules(lowerProperty, [
        { value: 'first one', expression: when('1') },
        { value: 'first two', expression: when('2') },
        { value: 'first three', expression: when('3') }
      ]);

      const second = startSecondSave(lowerProperty, [
        { value: 'second one', expression: when('4') },
        { value: 'second two', expression: when('5'), expressionResult: false }
      ]);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(second.settled, 'the second save waits for the first').to.be.false;

      await firstConnection.commit();
      await secondSave;
      expect(second.error, 'the second save is accepted').to.be.undefined;
      await secondConnection.commit();

      expect(await readCommitted(lowerProperty)).to.eql([
        { sort: 1, value: 'second one', expression: when('4'), expression_result: true },
        { sort: 2, value: 'second two', expression: when('5'), expression_result: false }
      ]);
    });

    // Both id orders, so the outcome cannot depend on which property was created first.
    for (const firstIs of ['lower', 'higher']) {
      it(`two properties cannot be saved to use each other when the first save is for the ${firstIs} id: the second is refused`, async () => {
        const [firstProperty, secondProperty] =
          firstIs === 'lower' ? [lowerProperty, higherProperty] : [higherProperty, lowerProperty];
        const usesSecond = allOf(predicate(secondProperty, 'Equals', 'b'));
        const usesFirst = allOf(predicate(firstProperty, 'Equals', 'a'));

        await new FeaturePropertyRuleService(firstConnection).replaceFeaturePropertyRules(firstProperty, [
          { value: 'first', expression: usesSecond }
        ]);

        const second = startSecondSave(secondProperty, [{ value: 'second', expression: usesFirst }]);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        expect(second.settled, 'the second save waits for the first').to.be.false;

        await firstConnection.commit();
        await secondSave;
        expect(second.error, 'the second save should be refused').to.not.be.undefined;
        expectBadRequest(second.error);
        await secondConnection.rollback();

        expect(await readCommitted(firstProperty)).to.eql([
          { sort: 1, value: 'first', expression: usesSecond, expression_result: true }
        ]);
        expect(await readCommitted(secondProperty)).to.eql([]);
      });
    }

    it('a rule save waits for a Blueprint edit that makes the property required, and is then refused', async () => {
      const { blueprintId, assignmentId } = await commitDraftBlueprint(lowerProperty);

      await new BlueprintCompositionService(firstConnection).updateBlueprintFeatureTypeProperty(
        blueprintId,
        assignmentId,
        { requiredValue: true }
      );

      const second = startSecondSave(lowerProperty, [{ value: 'elk', expression: when('1') }]);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(second.settled, 'the rule save waits for the Blueprint edit').to.be.false;

      await firstConnection.commit();
      await secondSave;
      expect(second.error).to.be.instanceOf(ApiConflictError);
      await secondConnection.rollback();

      expect(await readCommitted(lowerProperty)).to.eql([]);
      expect(await readCommittedAssignments(blueprintId)).to.eql([
        { feature_property_id: lowerProperty, required_value: true }
      ]);
    });

    it('a Blueprint edit that requires the property waits for a rule save in flight, and is then refused', async () => {
      const { blueprintId, blueprintFeatureTypeId } = await commitDraftBlueprint(lowerProperty);

      await new FeaturePropertyRuleService(firstConnection).replaceFeaturePropertyRules(higherProperty, [
        { value: 'elk', expression: when('1') }
      ]);

      const second = startSecond(
        new BlueprintCompositionService(secondConnection).createBlueprintFeatureTypeProperty(blueprintId, {
          blueprintFeatureTypeId,
          featurePropertyId: higherProperty,
          requiredValue: true
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(second.settled, 'the Blueprint edit waits for the rule save').to.be.false;

      await firstConnection.commit();
      await secondSave;
      expect(second.error).to.be.instanceOf(ApiConflictError);
      await secondConnection.rollback();

      expect(await readCommitted(higherProperty)).to.eql([
        { sort: 1, value: 'elk', expression: when('1'), expression_result: true }
      ]);
      expect(await readCommittedAssignments(blueprintId)).to.eql([
        { feature_property_id: lowerProperty, required_value: false }
      ]);
    });
  });
});
