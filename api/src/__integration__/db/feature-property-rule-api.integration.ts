// Integration tests for reading and saving a calculated property's rules through the API, against a real database.
//
// Drives the GET and PUT operations of /administrative/feature-properties/{featurePropertyId}/rules. A request body is
// first checked against the operation's own schema, as the API does before it calls the handler.
//
// Each request runs in a savepoint of the test's transaction, so a refused request really rolls back what it wrote and
// the read that follows sees what a later request would. The whole transaction is ROLLED BACK after each test.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import Ajv from 'ajv';
import { expect } from 'chai';
import { Operation } from 'express-openapi';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { getRequestHandlerMocks } from '../../__mocks__/db';
import { getOperationHandler, getRequestBodySchema } from '../../__mocks__/operation';
import {
  dbDependencies,
  defaultPoolConfig,
  getAPIUserDBConnection,
  IDBConnection,
  initDBPool
} from '../../database/db';
import { ensureHTTPError } from '../../errors/http-error';
import { ExpressionTree, ExpressionTreeClause } from '../../models/expression-tree';
import { POST as POST_BLUEPRINT } from '../../paths/administrative/blueprints';
import { POST as POST_ASSIGNMENT } from '../../paths/administrative/blueprints/{blueprintId}/properties';
import { PUT as PUT_ASSIGNMENT } from '../../paths/administrative/blueprints/{blueprintId}/properties/{assignmentId}';
import { GET, PUT } from '../../paths/administrative/feature-properties/{featurePropertyId}/rules';
import { allOf, anyOf, predicate } from '../helpers/test-expression-helpers';
import { createAssignedFeatureProperty, featureTypeIdByName } from '../helpers/test-feature-property-helpers';

/** An id no feature property has. */
const UNKNOWN_FEATURE_PROPERTY_ID = 2_147_483_647;

interface RuleBody {
  value: unknown;
  expression?: ExpressionTree;
  expressionResult?: boolean;
  [field: string]: unknown;
}

interface ApiResponse {
  status: number;
  body: any;
}

type BlueprintState = 'draft' | 'future' | 'published' | 'retired';

/** A Blueprint with one feature type, which properties are assigned to. */
interface TestBlueprint {
  blueprintId: number;
  blueprintFeatureTypeId: number;
}

/** What each rule says, without its generated id. */
function withoutIds(response: ApiResponse) {
  return response.body.rules.map(({ value, expression, expression_result }: any) => ({
    value,
    expression,
    expression_result
  }));
}

/**
 * Whether a body passes the schema PUT declares.
 *
 * The shared GeoJSON schema has a `nullable` without a `type`, which the API's own validator accepts and Ajv refuses to
 * compile, so it is left out. Only a null geometry is affected, and no test sends one.
 */
function isValidPutBody(body: unknown): boolean {
  const schema = JSON.parse(JSON.stringify(getRequestBodySchema(PUT)), (_key, node) => {
    if (node?.nullable === true && !node.type) {
      delete node.nullable;
    }
    return node;
  });
  return new Ajv({ strict: false }).compile(schema)(body) as boolean;
}

describe('Feature property rules API (integration)', function () {
  this.timeout(60000);

  let connection: IDBConnection;
  // Plain string properties for conditions, in ascending id order.
  let conditionA: number;
  let conditionB: number;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();

    // Stubbed only now: the connection above is itself made by getDBConnection.
    sinon.stub(dbDependencies, 'getDBConnection').returns({
      ...connection,
      open: async () => {
        await connection.sql(SQL`SAVEPOINT api_request;`);
      },
      commit: async () => {
        await connection.sql(SQL`RELEASE SAVEPOINT api_request;`);
      },
      rollback: async () => {
        await connection.sql(SQL`ROLLBACK TO SAVEPOINT api_request;`);
      },
      release: () => undefined
    });

    conditionA = await createProperty();
    conditionB = await createProperty();
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /** Create a string property that is not calculated. */
  async function createProperty(): Promise<number> {
    return (await createAssignedFeatureProperty(connection, 'string', [])).featurePropertyId;
  }

  /** Create a calculated string property. */
  async function createCalculatedProperty(): Promise<number> {
    const featurePropertyId = await createProperty();
    const updated = await connection.sql(SQL`
      UPDATE feature_property SET calculated_value = true WHERE feature_property_id = ${featurePropertyId};
    `);
    expect(updated.rowCount, 'calculated property').to.equal(1);
    return featurePropertyId;
  }

  async function retireProperty(featurePropertyId: number): Promise<void> {
    const retired = await connection.sql(SQL`
      UPDATE feature_property SET record_end_date = now() WHERE feature_property_id = ${featurePropertyId};
    `);
    expect(retired.rowCount, 'retired property').to.equal(1);
  }

  async function createSecurityCategory(): Promise<number> {
    const { rows } = await connection.sql(SQL`
      INSERT INTO security_category (name) VALUES (${`Rules API test ${randomUUID()}`}) RETURNING security_category_id;
    `);
    return rows[0].security_category_id;
  }

  /** Store an expression whose conditions are all `Exists` on string properties, and return its id. */
  async function storeExpression(tree: ExpressionTree): Promise<string> {
    const { rows } = await connection.sql(SQL`
      INSERT INTO expression (operator, expression_hash) VALUES (${tree.operator}, ${`test-${randomUUID()}`})
      RETURNING expression_id;
    `);
    const expressionId: string = rows[0].expression_id;

    for (const [index, clause] of tree.clauses.entries()) {
      const childExpressionId = clause.type === 'expression' ? await storeExpression(clause) : null;
      const predicateId = clause.type === 'predicate' ? await storeExists(clause.feature_property_id) : null;
      await connection.sql(SQL`
        INSERT INTO expression_clause (expression_id, sequence, predicate_id, child_expression_id)
        VALUES (${expressionId}, ${index + 1}, ${predicateId}, ${childExpressionId});
      `);
    }

    return expressionId;
  }

  async function storeExists(featurePropertyId: number): Promise<string> {
    const { rows } = await connection.sql(SQL`
      INSERT INTO predicate (feature_property_id, feature_property_type_id, predicate_hash)
      SELECT feature_property_id, feature_property_type_id, ${`test-${randomUUID()}`}
      FROM feature_property
      WHERE feature_property_id = ${featurePropertyId}
      RETURNING predicate_id;
    `);
    await connection.sql(SQL`
      INSERT INTO predicate_string (predicate_id, operator) VALUES (${rows[0].predicate_id}, 'Exists');
    `);
    return rows[0].predicate_id;
  }

  /** Create a security rule with the given expressions, and return what the API should say about it. */
  async function createSecurityRule(
    securityCategoryId: number,
    expressions: ExpressionTree[],
    isActive = true
  ): Promise<{ security_rule_id: number; name: string }> {
    const { rows } = await connection.sql(SQL`
      INSERT INTO security_rule (name, description, security_category_id, is_active)
      VALUES (${`Rules API test ${randomUUID()}`}, 'Rolled back', ${securityCategoryId}, ${isActive})
      RETURNING security_rule_id, name;
    `);
    for (const expression of expressions) {
      const expressionId = await storeExpression(expression);
      await connection.sql(SQL`
        INSERT INTO security_rule_expression (security_rule_id, expression_id)
        VALUES (${rows[0].security_rule_id}, ${expressionId});
      `);
    }
    return rows[0];
  }

  /** Run an operation's handler, and return the response as the client receives it. */
  async function callHandler(operation: Operation, featurePropertyId: number, body?: unknown): Promise<ApiResponse> {
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = { featurePropertyId: String(featurePropertyId) };
    if (body !== undefined) {
      mockReq.body = body;
    }

    try {
      await getOperationHandler(operation, 1)(mockReq, mockRes, mockNext);
    } catch (error) {
      return { status: ensureHTTPError(error).status, body: undefined };
    }
    return { status: mockRes.statusValue, body: JSON.parse(JSON.stringify(mockRes.jsonValue)) };
  }

  const getRules = (featurePropertyId: number) => callHandler(GET, featurePropertyId);

  async function putBody(featurePropertyId: number, body: unknown): Promise<ApiResponse> {
    return isValidPutBody(body) ? callHandler(PUT, featurePropertyId, body) : { status: 400, body: undefined };
  }

  const putRules = (featurePropertyId: number, rules: RuleBody[]) => putBody(featurePropertyId, { rules });

  /** Save rules a test starts from. */
  async function seedRules(featurePropertyId: number, rules: RuleBody[]): Promise<void> {
    const saved = await putRules(featurePropertyId, rules);
    expect(saved.status, 'seeded rules').to.equal(200);
    expect(saved.body.rules, 'seeded rules').to.have.length(rules.length);
  }

  /** Create a Blueprint in the given lifecycle state, with one feature type. */
  async function createTestBlueprint(state: BlueprintState): Promise<TestBlueprint> {
    const effectiveInDays = { draft: null, future: 30, published: -1, retired: -1 }[state];
    const blueprint = await connection.sql(SQL`
      INSERT INTO blueprint (version_number, name, record_effective_date, record_end_date)
      SELECT
        MAX(version_number) + 1,
        ${`Rules API test ${randomUUID()}`},
        CURRENT_DATE + ${effectiveInDays}::integer,
        CASE WHEN ${state === 'retired'}::boolean THEN CURRENT_DATE END
      FROM blueprint
      RETURNING blueprint_id;
    `);
    const blueprintId: number = blueprint.rows[0].blueprint_id;
    const featureTypeId = await featureTypeIdByName(connection, 'capture');
    const featureType = await connection.sql(SQL`
      INSERT INTO blueprint_feature_type (blueprint_id, feature_type_id)
      VALUES (${blueprintId}, ${featureTypeId})
      RETURNING blueprint_feature_type_id;
    `);
    return { blueprintId, blueprintFeatureTypeId: featureType.rows[0].blueprint_feature_type_id };
  }

  /** Assign a property to a Blueprint's feature type without the API's checks, and return the assignment's id. */
  async function assignProperty(
    { blueprintFeatureTypeId }: TestBlueprint,
    featurePropertyId: number,
    requiredValue: boolean
  ): Promise<number> {
    const { rows } = await connection.sql(SQL`
      INSERT INTO blueprint_feature_type_property (blueprint_feature_type_id, feature_property_id, required_value)
      VALUES (${blueprintFeatureTypeId}, ${featurePropertyId}, ${requiredValue})
      RETURNING blueprint_feature_type_property_id;
    `);
    return rows[0].blueprint_feature_type_property_id;
  }

  /** Every column of a Blueprint's assignments, retired ones included. */
  async function getAssignmentRows({ blueprintId }: Pick<TestBlueprint, 'blueprintId'>) {
    const { rows } = await connection.sql(SQL`
      SELECT property.*
      FROM blueprint_feature_type_property property
      JOIN blueprint_feature_type type USING (blueprint_feature_type_id)
      WHERE type.blueprint_id = ${blueprintId}
      ORDER BY property.blueprint_feature_type_property_id;
    `);
    return rows;
  }

  async function getChildBlueprintIds({ blueprintId }: TestBlueprint): Promise<number[]> {
    const { rows } = await connection.sql(SQL`
      SELECT blueprint_id FROM blueprint WHERE parent_blueprint_id = ${blueprintId};
    `);
    return rows.map((row) => row.blueprint_id);
  }

  /** Check a body against a Blueprint operation's schema, run its handler, and return the response. */
  async function callBlueprintHandler(
    operation: Operation,
    params: Record<string, string>,
    body: unknown
  ): Promise<ApiResponse> {
    const isValid = new Ajv({ strict: false, validateFormats: false }).compile(getRequestBodySchema(operation))(body);
    expect(isValid, 'body passes the request schema').to.equal(true);

    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = params;
    mockReq.body = body;
    try {
      await getOperationHandler(operation, 1)(mockReq, mockRes, mockNext);
    } catch (error) {
      return { status: ensureHTTPError(error).status, body: undefined };
    }
    return { status: mockRes.statusValue, body: mockRes.jsonValue };
  }

  const postAssignment = (blueprint: TestBlueprint, featurePropertyId: number, requiredValue: boolean) =>
    callBlueprintHandler(
      POST_ASSIGNMENT,
      { blueprintId: String(blueprint.blueprintId) },
      { blueprintFeatureTypeId: blueprint.blueprintFeatureTypeId, featurePropertyId, requiredValue }
    );

  const putAssignment = (blueprint: TestBlueprint, assignmentId: number, requiredValue: boolean) =>
    callBlueprintHandler(
      PUT_ASSIGNMENT,
      { blueprintId: String(blueprint.blueprintId), assignmentId: String(assignmentId) },
      { requiredValue }
    );

  const postBlueprintFrom = (parent: TestBlueprint) =>
    callBlueprintHandler(
      POST_BLUEPRINT,
      {},
      { name: `Rules API test ${randomUUID()}`, parentBlueprintId: parent.blueprintId }
    );

  const when = (value: string): ExpressionTree => allOf(predicate(conditionA, 'Equals', value));

  // Written in the order it is stored in, so a read can be compared with what was sent: nested groups first.
  const whenNested = (value: string): ExpressionTree =>
    allOf(
      anyOf(predicate(conditionA, 'Equals', value), predicate(conditionB, 'Equals', value)),
      predicate(conditionB, 'Exists')
    );

  describe('reading', () => {
    it('AC1 GET returns three rules in order, each with only its id, value, expression and expression result', async () => {
      // Step 1: Save three rules, whose values are not in alphabetical order
      const property = await createCalculatedProperty();
      await seedRules(property, [
        { value: 'zebra', expression: whenNested('1'), expressionResult: true },
        { value: 'aspen', expression: when('2'), expressionResult: false },
        { value: 'moose', expression: when('3'), expressionResult: true }
      ]);

      // Step 2: Read them
      const response = await getRules(property);

      // Step 3: Verify the order, the content and the exact keys
      expect(response.status).to.equal(200);
      expect(withoutIds(response)).to.eql([
        { value: 'zebra', expression: whenNested('1'), expression_result: true },
        { value: 'aspen', expression: when('2'), expression_result: false },
        { value: 'moose', expression: when('3'), expression_result: true }
      ]);
      for (const rule of response.body.rules) {
        expect(rule).to.have.all.keys('feature_property_rule_id', 'value', 'expression', 'expression_result');
        expect(rule.feature_property_rule_id).to.be.a('string').that.is.not.empty;
      }
      expect(new Set(response.body.rules.map((rule: any) => rule.feature_property_rule_id)).size).to.equal(3);
    });

    it('AC1 GET returns an empty list for a calculated property without rules', async () => {
      // Step 1: Read a property that never had rules
      const response = await getRules(await createCalculatedProperty());

      // Step 2: Verify both lists are there and empty
      expect(response).to.eql({ status: 200, body: { rules: [], security_rules: [] } });
    });

    it('AC2 GET lists each active security rule that uses the property once, however deeply nested', async () => {
      // Step 1: Use the property in security rules that count. The first uses it in two expressions.
      const property = await createCalculatedProperty();
      const category = await createSecurityCategory();
      const using = allOf(predicate(property, 'Exists'));
      const usingNested = allOf(
        predicate(conditionA, 'Exists'),
        anyOf(predicate(conditionB, 'Exists'), allOf(predicate(property, 'Exists'), predicate(conditionA, 'Exists')))
      );
      const direct = await createSecurityRule(category, [using, usingNested]);
      const nested = await createSecurityRule(category, [usingNested]);

      // Step 2: Add ones that do not: inactive, in a retired category, and using another property
      await createSecurityRule(category, [using], false);
      const retiredCategory = await createSecurityCategory();
      await createSecurityRule(retiredCategory, [using]);
      await connection.sql(SQL`
        UPDATE security_category SET record_end_date = now() WHERE security_category_id = ${retiredCategory};
      `);
      await createSecurityRule(category, [allOf(predicate(conditionA, 'Exists'))]);

      // Step 3: Verify only the first two are listed, by id and name alone
      const response = await getRules(property);
      expect(response.status).to.equal(200);
      expect(response.body.security_rules).to.have.deep.members([direct, nested]);
    });
  });

  describe('a property that cannot be found', () => {
    it('AC3 GET answers 404 for a property that does not exist', async () => {
      expect((await getRules(UNKNOWN_FEATURE_PROPERTY_ID)).status).to.equal(404);
    });

    it('AC3 GET answers 404 for a retired property that still has rules', async () => {
      // Step 1: Retire a property after saving a rule
      const property = await createCalculatedProperty();
      await seedRules(property, [{ value: 'earlier', expression: when('earlier') }]);
      await retireProperty(property);

      // Step 2: Verify it is not found
      expect((await getRules(property)).status).to.equal(404);
    });

    it('AC3 PUT answers 404 for a property that does not exist, with rules and with an empty list', async () => {
      const rules = [{ value: 'elk', expression: when('new') }];

      expect((await putRules(UNKNOWN_FEATURE_PROPERTY_ID, rules)).status, 'rules').to.equal(404);
      expect((await putRules(UNKNOWN_FEATURE_PROPERTY_ID, [])).status, 'empty list').to.equal(404);
    });

    it('AC3 PUT answers 404 for a retired property, with rules and with an empty list', async () => {
      // Step 1: Retire a calculated property
      const property = await createCalculatedProperty();
      await retireProperty(property);

      // Step 2: Verify it is not found
      const rules = [{ value: 'elk', expression: when('new') }];
      expect((await putRules(property, rules)).status, 'rules').to.equal(404);
      expect((await putRules(property, [])).status, 'empty list').to.equal(404);
    });
  });

  describe('saving', () => {
    it('AC4 PUT replaces the whole list in the order sent, and returns what a GET returns', async () => {
      // Step 1: Start from three rules, and a security rule that uses the property
      const property = await createCalculatedProperty();
      await seedRules(property, [
        { value: 'one', expression: when('1') },
        { value: 'two', expression: when('2') },
        { value: 'three', expression: when('3') }
      ]);
      const securityRule = await createSecurityRule(await createSecurityCategory(), [
        allOf(predicate(property, 'Exists'))
      ]);

      // Step 2: Send two others, the first without an expressionResult
      const saved = await putRules(property, [
        { value: 'zebra', expression: whenNested('z') },
        { value: 'aspen', expression: when('a'), expressionResult: false }
      ]);

      // Step 3: Verify only the new list is there, in order, and a missing expressionResult means true
      expect(saved.status).to.equal(200);
      expect(withoutIds(saved)).to.eql([
        { value: 'zebra', expression: whenNested('z'), expression_result: true },
        { value: 'aspen', expression: when('a'), expression_result: false }
      ]);
      expect(saved.body.security_rules).to.eql([securityRule]);

      // Step 4: Verify a read made straight after says the same
      expect(await getRules(property)).to.eql(saved);
    });

    it('AC5 PUT gives the same rules when the same list is sent twice', async () => {
      const property = await createCalculatedProperty();
      const rules = [
        { value: 'zebra', expression: when('1'), expressionResult: false },
        { value: 'aspen', expression: whenNested('2'), expressionResult: true }
      ];
      const expected = [
        { value: 'zebra', expression: when('1'), expression_result: false },
        { value: 'aspen', expression: whenNested('2'), expression_result: true }
      ];

      // Step 1: Save once and read
      expect((await putRules(property, rules)).status, 'first save').to.equal(200);
      expect(withoutIds(await getRules(property)), 'after the first save').to.eql(expected);

      // Step 2: Save the same list again and read
      expect((await putRules(property, rules)).status, 'second save').to.equal(200);
      expect(withoutIds(await getRules(property)), 'after the second save').to.eql(expected);
    });

    it('AC6 PUT removes every rule when the list is empty', async () => {
      // Step 1: Start from two rules
      const property = await createCalculatedProperty();
      await seedRules(property, [
        { value: 'one', expression: when('1') },
        { value: 'two', expression: when('2') }
      ]);

      // Step 2: Save an empty list
      const saved = await putRules(property, []);

      // Step 3: Verify the response and a read are both empty
      expect(saved.status).to.equal(200);
      expect(saved.body.rules).to.eql([]);
      const read = await getRules(property);
      expect(read.status).to.equal(200);
      expect(read.body.rules).to.eql([]);
    });
  });

  describe('refusing a list', () => {
    /** An AND group with no clauses, inside the given number of groups that each also hold a valid condition. */
    const emptyGroupAt = (depth: number): ExpressionTree => {
      let tree = allOf();
      for (let level = 0; level < depth; level++) {
        const clauses: ExpressionTreeClause[] = [tree, predicate(conditionA, 'Equals', `level ${level}`)];
        tree = level % 2 === 0 ? anyOf(...clauses) : allOf(...clauses);
      }
      return tree;
    };

    // Each invalid rule is sent after a valid one, so the whole list is refused for it.
    const invalidRules: { name: string; build: () => RuleBody }[] = [
      { name: 'a rule with no expression', build: () => ({ value: 'elk' }) },
      {
        name: 'an unknown field in a rule',
        build: () => ({ value: 'elk', expression: when('new'), unknownField: true })
      },
      {
        name: 'a value of the wrong type for the property',
        build: () => ({ value: 5, expression: when('new') })
      },
      {
        name: 'a condition on a property that does not exist',
        build: () => ({ value: 'elk', expression: allOf(predicate(UNKNOWN_FEATURE_PROPERTY_ID, 'Exists')) })
      },
      { name: 'an empty group at the top', build: () => ({ value: 'elk', expression: emptyGroupAt(0) }) },
      { name: 'an empty group one level down', build: () => ({ value: 'elk', expression: emptyGroupAt(1) }) },
      { name: 'an empty group three levels down', build: () => ({ value: 'elk', expression: emptyGroupAt(3) }) }
    ];

    const invalidBodies: { name: string; build: () => unknown }[] = [
      ...invalidRules.map(({ name, build }) => ({
        name,
        build: () => ({ rules: [{ value: 'valid', expression: when('new') }, build()] })
      })),
      {
        name: 'an unknown field in the body',
        build: () => ({ rules: [{ value: 'elk', expression: when('new') }], unknownField: true })
      },
      {
        name: '1001 rules',
        build: () => ({
          rules: Array.from({ length: 1001 }, (_, index) => ({ value: `value ${index}`, expression: when('new') }))
        })
      }
    ];

    for (const { name, build } of invalidBodies) {
      it(`AC7 PUT answers 400 for ${name}, and keeps the earlier rules`, async () => {
        // Step 1: Start from two rules
        const property = await createCalculatedProperty();
        await seedRules(property, [
          { value: 'one', expression: when('1') },
          { value: 'two', expression: when('2'), expressionResult: false }
        ]);
        const earlier = await getRules(property);
        expect(earlier.status, 'earlier rules').to.equal(200);

        // Step 2: Verify the list is refused
        expect((await putBody(property, build())).status).to.equal(400);

        // Step 3: Verify the earlier rules are untouched, ids included
        expect(await getRules(property)).to.eql(earlier);
      });
    }

    it('AC7 PUT answers 400 for a property that is not calculated, and stores no rules', async () => {
      // Step 1: Send a valid list to a property that is not calculated
      const property = await createProperty();
      const refused = await putRules(property, [{ value: 'elk', expression: when('new') }]);

      // Step 2: Verify it is refused and nothing is stored
      expect(refused.status).to.equal(400);
      const read = await getRules(property);
      expect(read.status).to.equal(200);
      expect(read.body.rules).to.eql([]);
    });
  });

  describe('saving rules for a property a Blueprint requires', () => {
    const requiringStates: { name: string; state: BlueprintState }[] = [
      { name: 'a draft Blueprint', state: 'draft' },
      { name: 'a future-dated Blueprint', state: 'future' },
      { name: 'a published Blueprint', state: 'published' }
    ];

    for (const { name, state } of requiringStates) {
      it(`AC8 PUT answers 409 for a property ${name} requires and keeps the earlier rules, but accepts an empty list`, async () => {
        // Step 1: Save rules, then make the property required behind the API's back
        const property = await createCalculatedProperty();
        await seedRules(property, [
          { value: 'one', expression: when('1') },
          { value: 'two', expression: when('2'), expressionResult: false }
        ]);
        await assignProperty(await createTestBlueprint(state), property, true);
        const earlier = await getRules(property);
        expect(earlier.status, 'earlier rules').to.equal(200);

        // Step 2: Verify a non-empty list is refused and the earlier rules are untouched, ids included
        expect((await putRules(property, [{ value: 'elk', expression: when('new') }])).status).to.equal(409);
        expect(await getRules(property)).to.eql(earlier);

        // Step 3: Verify an empty list is accepted and removes them
        const cleared = await putRules(property, []);
        expect(cleared.status, 'empty list').to.equal(200);
        expect(cleared.body.rules).to.eql([]);
        expect((await getRules(property)).body.rules).to.eql([]);
      });
    }

    const notRequiring: { name: string; assign: (featurePropertyId: number) => Promise<void> }[] = [
      {
        name: 'only a retired Blueprint requires',
        assign: async (property) => {
          await assignProperty(await createTestBlueprint('retired'), property, true);
        }
      },
      {
        name: 'only a removed assignment requires',
        assign: async (property) => {
          const assignmentId = await assignProperty(await createTestBlueprint('draft'), property, true);
          const removed = await connection.sql(SQL`
            UPDATE blueprint_feature_type_property SET record_end_date = CURRENT_DATE
            WHERE blueprint_feature_type_property_id = ${assignmentId};
          `);
          expect(removed.rowCount, 'removed assignment').to.equal(1);
        }
      },
      {
        name: 'only an assignment under a removed feature type requires',
        assign: async (property) => {
          // The assignment itself stays active, so only the feature type says it no longer counts.
          const blueprint = await createTestBlueprint('draft');
          await assignProperty(blueprint, property, true);
          const removed = await connection.sql(SQL`
            UPDATE blueprint_feature_type SET record_end_date = CURRENT_DATE
            WHERE blueprint_feature_type_id = ${blueprint.blueprintFeatureTypeId};
          `);
          expect(removed.rowCount, 'removed feature type').to.equal(1);
        }
      },
      {
        name: 'a draft Blueprint has but does not require',
        assign: async (property) => {
          await assignProperty(await createTestBlueprint('draft'), property, false);
        }
      }
    ];

    for (const { name, assign } of notRequiring) {
      it(`AC8 PUT accepts rules for a property ${name}`, async () => {
        // Step 1: Assign the property in a way that does not count as required
        const property = await createCalculatedProperty();
        await assign(property);

        // Step 2: Verify the rules are saved
        expect((await putRules(property, [{ value: 'elk', expression: when('new') }])).status).to.equal(200);
        expect(withoutIds(await getRules(property))).to.eql([
          { value: 'elk', expression: when('new'), expression_result: true }
        ]);
      });
    }
  });

  describe('requiring a property that has rules', () => {
    let property: number;
    let blueprint: TestBlueprint;

    beforeEach(async () => {
      property = await createCalculatedProperty();
      await seedRules(property, [{ value: 'elk', expression: when('1') }]);
      blueprint = await createTestBlueprint('draft');
      // Another property's assignment, so "unchanged" is never a comparison of two empty lists.
      await assignProperty(blueprint, conditionA, true);
    });

    it('AC9 POST answers 409 for an assignment that requires the property, and adds none', async () => {
      const earlier = await getAssignmentRows(blueprint);

      expect((await postAssignment(blueprint, property, true)).status).to.equal(409);
      expect(await getAssignmentRows(blueprint)).to.eql(earlier);
    });

    it('AC9 PUT answers 409 for an optional assignment made required, and leaves it unchanged', async () => {
      const assignmentId = await assignProperty(blueprint, property, false);
      const earlier = await getAssignmentRows(blueprint);

      expect((await putAssignment(blueprint, assignmentId, true)).status).to.equal(409);
      expect(await getAssignmentRows(blueprint)).to.eql(earlier);
    });

    it('AC9 POST accepts an assignment that does not require the property', async () => {
      const created = await postAssignment(blueprint, property, false);

      expect(created.status).to.equal(201);
      expect(created.body).to.include({ feature_property_id: property, required_value: false });
    });

    it('AC9 PUT accepts an optional assignment that stays optional', async () => {
      const assignmentId = await assignProperty(blueprint, property, false);
      const updated = await putAssignment(blueprint, assignmentId, false);

      expect(updated.status).to.equal(200);
      expect(updated.body).to.include({ feature_property_id: property, required_value: false });
    });

    it('AC9 POST accepts an assignment that requires the property once its rules are cleared', async () => {
      expect((await putRules(property, [])).status, 'cleared rules').to.equal(200);
      const created = await postAssignment(blueprint, property, true);

      expect(created.status).to.equal(201);
      expect(created.body).to.include({ feature_property_id: property, required_value: true });
    });

    it('AC9 PUT accepts an optional assignment made required once the rules are cleared', async () => {
      const assignmentId = await assignProperty(blueprint, property, false);
      expect((await putRules(property, [])).status, 'cleared rules').to.equal(200);
      const updated = await putAssignment(blueprint, assignmentId, true);

      expect(updated.status).to.equal(200);
      expect(updated.body).to.include({ feature_property_id: property, required_value: true });
    });
  });

  describe('creating a Blueprint from a retired parent that requires a property with rules', () => {
    let property: number;
    let parent: TestBlueprint;

    beforeEach(async () => {
      // The parent no longer counts, so the property it requires can be given rules.
      property = await createCalculatedProperty();
      parent = await createTestBlueprint('retired');
      await assignProperty(parent, property, true);
      await seedRules(property, [{ value: 'elk', expression: when('1') }]);
    });

    it('AC10 POST answers 409 and creates no Blueprint', async () => {
      expect((await postBlueprintFrom(parent)).status).to.equal(409);
      expect(await getChildBlueprintIds(parent)).to.eql([]);
    });

    it('AC10 POST creates the Blueprint once the rules are cleared', async () => {
      expect((await putRules(property, [])).status, 'cleared rules').to.equal(200);
      const created = await postBlueprintFrom(parent);

      // The copy requires the property, as its parent did
      expect(created.status).to.equal(201);
      expect(await getChildBlueprintIds(parent)).to.eql([created.body.blueprint_id]);
      const copied = await getAssignmentRows({ blueprintId: created.body.blueprint_id });
      expect(copied).to.have.length(1);
      expect(copied[0]).to.include({ feature_property_id: property, required_value: true });
    });
  });
});
