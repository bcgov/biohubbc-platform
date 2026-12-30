import { expect } from 'chai';
import { RequestHandler } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import OpenAPIRequestValidator from 'openapi-request-validator';
import { OpenAPIV3 } from 'openapi-types';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { getRequestHandlerMocks } from '../../__mocks__/db';
import {
  dbDependencies,
  defaultPoolConfig,
  getAPIUserDBConnection,
  IDBConnection,
  initDBPool
} from '../../database/db';
import { ensureHTTPError } from '../../errors/http-error';
import { ExpressionTree, ExpressionTreeClause } from '../../models/expression-tree';
import { createSecurityReason } from '../../paths/administrative/security/reasons';
import {
  getSecurityReason,
  PUT,
  updateSecurityReason
} from '../../paths/administrative/security/reasons/{securityRuleId}';
import { SubmissionUploadSecurityService } from '../../services/submission-upload-security-service';
import { allOf, anyOf, predicate } from '../helpers/test-expression-helpers';
import {
  addPropertyValue,
  createAssignedFeatureProperty,
  createCodesetCode,
  createTestUpload,
  insertPendingFeature
} from '../helpers/test-feature-property-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/** The rule fields an administrator sends, without the expression. */
interface SecurityRuleFields {
  name: string;
  description: string;
  security_category_id: number;
  is_active: boolean;
}

/** A security rule as the create, read and update endpoints return it. */
interface SecurityRuleResponse extends SecurityRuleFields {
  security_rule_id: number;
  expression: ExpressionTree | null;
  expression_id: string | null;
  revision_count: number;
}

/** What a handler sent back. */
interface HandlerResponse {
  status: number;
  body: SecurityRuleResponse;
}

/** An expression clause reduced to its meaning, for comparison. */
type CanonicalClause = { operator: string; clauses: CanonicalClause[] } | { operator: string; predicate: unknown[] };

/**
 * Reduce an expression clause to its meaning: nested groups that repeat their parent's operator are flattened, and
 * clauses are put in a fixed order.
 *
 * @param {ExpressionTreeClause} clause Clause to reduce.
 * @returns {CanonicalClause} Canonical clause.
 */
function toCanonical(clause: ExpressionTreeClause): CanonicalClause {
  if (clause.type === 'predicate') {
    return {
      operator: clause.operator,
      predicate: [clause.feature_property_id, clause.blueprint_feature_type_property_id ?? null, clause.value ?? null]
    };
  }

  const clauses = clause.clauses
    .map(toCanonical)
    .flatMap((child) => ('clauses' in child && child.operator === clause.operator ? child.clauses : [child]))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  return { operator: clause.operator, clauses };
}

/**
 * Assert that a returned expression means the same as the expected one.
 *
 * @param {ExpressionTree | null | undefined} actual Expression a response carried.
 * @param {ExpressionTree} expected Expression that was sent.
 * @returns {void}
 */
function expectEquivalent(actual: ExpressionTree | null | undefined, expected: ExpressionTree) {
  if (!actual) {
    expect.fail(`Expected the rule to carry its expression, but the response has ${JSON.stringify(actual)}`);
  }
  expect(toCanonical(actual)).to.eql(toCanonical(expected));
}

// The security rule endpoints' handlers run against the real database on the test's own connection. Every fixture,
// including the seeded rules this suite deactivates so that only its own rules are screened, is rolled back after each
// test.
describe('Security rule expressions (integration)', function () {
  this.timeout(20000);
  let connection: IDBConnection;
  let commit: sinon.SinonSpy;
  let securityCategoryId: number;
  let otherSecurityCategoryId: number;
  let stringPropertyId: number;
  let stringAssignmentId: number;
  let numberPropertyId: number;
  let geometryPropertyId: number;
  let geometryAssignmentId: number;
  let codePropertyId: number;

  before(() => initDBPool(defaultPoolConfig));
  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    await connection.sql(SQL`UPDATE security_rule SET is_active = false WHERE is_active`);
    const categories = await connection.sql(SQL`
      SELECT security_category_id FROM security_category WHERE record_end_date IS NULL
      ORDER BY security_category_id LIMIT 2
    `);
    [securityCategoryId, otherSecurityCategoryId] = categories.rows.map((row) => row.security_category_id);
    const stringProperty = await createAssignedFeatureProperty(connection, 'string', ['survey']);
    stringPropertyId = stringProperty.featurePropertyId;
    stringAssignmentId = stringProperty.assignments['survey'];
    numberPropertyId = (await createAssignedFeatureProperty(connection, 'number', ['survey'])).featurePropertyId;
    const geometryProperty = await createAssignedFeatureProperty(connection, 'spatial', ['survey']);
    geometryPropertyId = geometryProperty.featurePropertyId;
    geometryAssignmentId = geometryProperty.assignments['survey'];
    codePropertyId = (await createAssignedFeatureProperty(connection, 'code', ['survey'])).featurePropertyId;

    // The handlers share the test's open transaction, so they must not open, end or release it themselves.
    commit = sinon.fake.resolves(undefined);
    sinon.stub(dbDependencies, 'getDBConnection').returns({
      ...connection,
      open: async () => undefined,
      commit,
      rollback: async () => undefined,
      release: () => undefined
    });
  });
  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    await connection.release();
  });

  /**
   * Build the rule fields of a request, with a name no other rule has.
   *
   * @param {Partial<SecurityRuleFields>} [overrides] Fields to change from the defaults.
   * @returns {SecurityRuleFields} Rule fields.
   */
  function ruleFields(overrides: Partial<SecurityRuleFields> = {}): SecurityRuleFields {
    return {
      name: `Expression test ${randomUUID()}`,
      description: 'Expression test rule',
      security_category_id: securityCategoryId,
      is_active: true,
      ...overrides
    };
  }

  /**
   * Run a route handler on the test's connection.
   *
   * @param {RequestHandler} handler Handler to run.
   * @param {{ params?: Record<string, string>; body?: object }} request Path parameters and body to send.
   * @returns {Promise<HandlerResponse>} The status and body sent back.
   */
  async function callHandler(
    handler: RequestHandler,
    request: { params?: Record<string, string>; body?: object }
  ): Promise<HandlerResponse> {
    const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
    mockReq.params = request.params ?? {};
    mockReq.body = request.body ?? {};
    await handler(mockReq, mockRes, mockNext);
    return { status: mockRes.statusValue, body: mockRes.jsonValue };
  }

  /**
   * Send a create request.
   *
   * @param {object} body Request body.
   * @returns {Promise<HandlerResponse>} The status and body sent back.
   */
  async function createRule(body: object) {
    return callHandler(createSecurityReason(), { body });
  }

  /**
   * Send an update request.
   *
   * @param {number} securityRuleId Rule to update.
   * @param {object} body Request body.
   * @returns {Promise<HandlerResponse>} The status and body sent back.
   */
  async function updateRule(securityRuleId: number, body: object) {
    return callHandler(updateSecurityReason(), { params: { securityRuleId: String(securityRuleId) }, body });
  }

  /**
   * Read a rule through its endpoint.
   *
   * @param {number} securityRuleId Rule to read.
   * @returns {Promise<SecurityRuleResponse>} The rule.
   */
  async function readRule(securityRuleId: number) {
    const response = await callHandler(getSecurityReason(), { params: { securityRuleId: String(securityRuleId) } });
    expect(response.status).to.equal(200);
    return response.body;
  }

  /**
   * Run a request that must be refused, undo what it did as the handler's own rollback would, and return the status the
   * API's error handling gives it. A refused request must not have committed.
   *
   * @param {string} description What is being refused, for the failure message.
   * @param {() => Promise<HandlerResponse>} request Request to run.
   * @returns {Promise<number>} HTTP status of the refusal.
   */
  async function getRefusalStatus(description: string, request: () => Promise<HandlerResponse>) {
    commit.resetHistory();
    await connection.sql(SQL`SAVEPOINT refused_request`);
    let accepted: HandlerResponse | undefined;
    let caught: unknown;
    try {
      accepted = await request();
    } catch (error) {
      caught = error;
    }
    await connection.sql(SQL`ROLLBACK TO SAVEPOINT refused_request`);
    if (accepted) {
      expect.fail(`Expected a refusal of ${description}, but it was accepted with status ${accepted.status}`);
    }
    expect(commit.callCount, `commits by ${description}`).to.equal(0);
    return ensureHTTPError(caught).status;
  }

  /**
   * Count every security rule.
   *
   * @returns {Promise<number>} Number of rules.
   */
  async function countRules() {
    const result = await connection.sql(SQL`SELECT count(*)::integer AS count FROM security_rule`);
    return result.rows[0].count as number;
  }

  it('AC6: a rule created and then updated with an expression returns it, with its other fields, when read', async () => {
    const createdFields = ruleFields({ is_active: false });
    const createdExpression = allOf(
      predicate(stringPropertyId, 'Equals', 'owl'),
      anyOf(predicate(stringPropertyId, 'Equals', 'nest'), predicate(numberPropertyId, 'GreaterThan', 5))
    );

    const created = await createRule({ ...createdFields, expression: createdExpression });

    expect(created.status).to.equal(201);
    const { security_rule_id: ruleId } = created.body;
    const afterCreate = await readRule(ruleId);
    expect(afterCreate).to.include({ security_rule_id: ruleId, ...createdFields });
    expectEquivalent(afterCreate.expression, createdExpression);
    expect(afterCreate.expression_id).to.be.a('string');

    const updatedFields = ruleFields({
      description: 'Changed description',
      security_category_id: otherSecurityCategoryId,
      is_active: true
    });
    const updatedExpression = anyOf(
      predicate(stringPropertyId, 'Equals', 'den'),
      predicate(numberPropertyId, 'LessThan', 2)
    );

    const updated = await updateRule(ruleId, {
      ...updatedFields,
      expression: updatedExpression,
      revision_count: afterCreate.revision_count
    });

    expect(updated.status).to.equal(200);
    const afterUpdate = await readRule(ruleId);
    expect(afterUpdate).to.include({ security_rule_id: ruleId, ...updatedFields });
    expectEquivalent(afterUpdate.expression, updatedExpression);
    expect(afterUpdate.expression_id).to.be.a('string').and.not.equal(afterCreate.expression_id);
  });

  it('AC7: an invalid expression is refused on create and update, and changes nothing', async () => {
    const valid = predicate(stringPropertyId, 'Equals', 'owl');
    const refusals = [
      {
        description: 'an operator the property does not allow',
        expression: allOf(valid, predicate(stringPropertyId, 'Within', 'owl')),
        status: 400
      },
      {
        description: 'a malformed nested clause',
        expression: {
          type: 'expression',
          operator: 'AND',
          clauses: [
            valid,
            {
              type: 'expression',
              operator: 'OR',
              // The first clause has no operator.
              clauses: [
                {
                  type: 'predicate',
                  feature_property_id: stringPropertyId,
                  blueprint_feature_type_property_id: null,
                  value: 'nest'
                },
                valid
              ]
            }
          ]
        },
        status: 400
      },
      {
        description: 'a polygon that is not closed',
        expression: allOf(
          valid,
          predicate(geometryPropertyId, 'Intersects', {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [0, 1],
                [1, 1],
                [1, 0]
              ]
            ]
          })
        ),
        status: 400
      },
      {
        description: 'text to end with that ends in a backslash',
        expression: allOf(valid, predicate(stringPropertyId, 'EndsWith', 'nest\\')),
        status: 400
      },
      {
        description: 'a single backslash inside text to contain',
        expression: allOf(valid, predicate(stringPropertyId, 'Contains', 'C:\\nest')),
        status: 400
      },
      {
        description: 'a contributor code that does not exist',
        expression: allOf(valid, predicate(codePropertyId, 'Equals', 2147483647)),
        status: 400
      },
      {
        description: 'an unknown property',
        expression: allOf(valid, predicate(2147483647, 'Equals', 'owl')),
        status: 404
      }
    ];

    const ruleCount = await countRules();
    for (const { description, expression, status } of refusals) {
      const refused = await getRefusalStatus(`a create with ${description}`, () =>
        createRule({ ...ruleFields(), expression })
      );
      expect(refused, `create with ${description}`).to.equal(status);
      expect(await countRules(), `rules after a create with ${description}`).to.equal(ruleCount);
    }

    const storedExpression = allOf(valid, predicate(numberPropertyId, 'GreaterThan', 5));
    const { body: existing } = await createRule({ ...ruleFields(), expression: storedExpression });
    const before = await readRule(existing.security_rule_id);
    expectEquivalent(before.expression, storedExpression);
    for (const { description, expression, status } of refusals) {
      const refused = await getRefusalStatus(`an update with ${description}`, () =>
        updateRule(before.security_rule_id, { ...ruleFields(), expression, revision_count: before.revision_count })
      );
      expect(refused, `update with ${description}`).to.equal(status);
      const kept = await readRule(before.security_rule_id);
      expectEquivalent(kept.expression, storedExpression);
      expect({ ...kept, expression: null }, `rule after an update with ${description}`).to.eql({
        ...before,
        expression: null
      });
    }
  });

  it('AC9: screening an upload secures the features that match an expression saved through the API', async () => {
    const submissionId = await createTestSubmission(connection);
    const submissionUploadId = await createTestUpload(connection, submissionId);
    const matchId = await insertPendingFeature(connection, submissionId, submissionUploadId, 'survey');
    const otherId = await insertPendingFeature(connection, submissionId, submissionUploadId, 'survey');
    await addPropertyValue(connection, 'string', matchId, stringAssignmentId, 'sensitive');
    await addPropertyValue(connection, 'string', otherId, stringAssignmentId, 'ordinary');
    const { body: rule } = await createRule({
      ...ruleFields(),
      expression: allOf(predicate(stringPropertyId, 'Equals', 'sensitive'))
    });

    await new SubmissionUploadSecurityService(connection).screenSubmissionUpload(
      submissionUploadId,
      submissionId,
      null
    );

    const events = await connection.sql(SQL`
      SELECT status, metadata FROM submission_upload_security
      WHERE submission_upload_id = ${submissionUploadId}::uuid
    `);
    expect(events.rows).to.eql([
      {
        status: 'completed',
        metadata: { evaluatedRuleCount: 1, skippedRuleCount: 0, matchedFeatureCount: 1, insertedAssignmentCount: 1 }
      }
    ]);
    const assignments = await connection.sql(SQL`
      SELECT sfs.submission_feature_id, sfs.security_rule_id
      FROM submission_feature_security sfs JOIN submission_feature sf USING (submission_feature_id)
      WHERE sf.submission_id = ${submissionId} AND sfs.record_end_date IS NULL
    `);
    expect(assignments.rows).to.eql([{ submission_feature_id: matchId, security_rule_id: rule.security_rule_id }]);
  });

  it('AC10: an update that omits the expression is refused, and one that sends null removes it', async () => {
    const expression = allOf(
      predicate(stringPropertyId, 'Equals', 'owl'),
      predicate(numberPropertyId, 'GreaterThan', 5)
    );
    const { body: created } = await createRule({ ...ruleFields(), expression });
    const before = await readRule(created.security_rule_id);
    expectEquivalent(before.expression, expression);
    const bodyWithoutExpression = { ...ruleFields(), revision_count: before.revision_count };

    // The request schema is what refuses the omission, before the handler runs. It is checked with the validator the API
    // runs, because plain Ajv does not accept the shared GeoJSON schema's OpenAPI `nullable`.
    const { requestBody } = PUT.apiDoc as OpenAPIV3.OperationObject;
    const validator = new OpenAPIRequestValidator({ requestBody: requestBody as OpenAPIV3.RequestBodyObject });
    const validate = (body: object) =>
      validator.validateRequest({ headers: { 'content-type': 'application/json' }, body });
    expect(validate({ ...bodyWithoutExpression, expression })).to.equal(undefined);
    expect(validate({ ...bodyWithoutExpression, expression: null })).to.equal(undefined);
    const refusal = validate(bodyWithoutExpression);
    expect(refusal.status).to.equal(400);
    expect(refusal.errors.map((error: { path: string }) => error.path)).to.eql(['expression']);

    const cleared = await updateRule(before.security_rule_id, { ...bodyWithoutExpression, expression: null });

    expect(cleared.status).to.equal(200);
    expect(cleared.body.expression).to.equal(null);
    const after = await readRule(before.security_rule_id);
    expect(after.expression).to.equal(null);
    expect(after.expression_id).to.equal(null);
  });

  it('AC13: a save based on an outdated read is refused, and the first save is kept', async () => {
    const { body: created } = await createRule({
      ...ruleFields(),
      expression: allOf(predicate(stringPropertyId, 'Equals', 'owl'), predicate(numberPropertyId, 'GreaterThan', 5))
    });
    const opened = await readRule(created.security_rule_id);
    const firstFields = ruleFields({ description: 'First save', security_category_id: otherSecurityCategoryId });
    const firstExpression = anyOf(
      predicate(stringPropertyId, 'Equals', 'den'),
      predicate(numberPropertyId, 'LessThan', 2)
    );

    const first = await updateRule(opened.security_rule_id, {
      ...firstFields,
      expression: firstExpression,
      revision_count: opened.revision_count
    });

    expect(first.status).to.equal(200);
    expect(first.body.revision_count).to.be.greaterThan(opened.revision_count);

    const refused = await getRefusalStatus('a save with an outdated revision_count', () =>
      updateRule(opened.security_rule_id, {
        ...ruleFields({ description: 'Second save' }),
        expression: null,
        revision_count: opened.revision_count
      })
    );

    expect(refused).to.equal(409);
    const kept = await readRule(opened.security_rule_id);
    expect(kept).to.include({ ...firstFields, revision_count: first.body.revision_count });
    expectEquivalent(kept.expression, firstExpression);
  });

  for (const { description, first, second } of [
    { description: 'a superscript and a plain digit', first: 'A2', second: 'A\u00b2' },
    { description: 'two encodings of an accented letter', first: 'Caf\u00e9', second: 'Cafe\u0301' }
  ]) {
    it(`keeps text conditions apart that differ only by ${description}`, async () => {
      // Verifies: matching compares the exact text, so a rule given another rule's look-alike text secures the wrong features

      // Step 1: Create one rule for each text
      const { body: firstRule } = await createRule({
        ...ruleFields(),
        expression: allOf(predicate(stringPropertyId, 'Equals', first))
      });
      const { body: secondRule } = await createRule({
        ...ruleFields(),
        expression: allOf(predicate(stringPropertyId, 'Equals', second))
      });

      // Step 2: Assert each rule reads back with its own text
      expectEquivalent(firstRule.expression, allOf(predicate(stringPropertyId, 'Equals', first)));
      expectEquivalent(secondRule.expression, allOf(predicate(stringPropertyId, 'Equals', second)));
    });
  }

  it('does not reuse a text condition stored under the earlier key, which look-alike texts shared', async () => {
    // Verifies: a condition stored before keys held the exact text cannot be given to a rule with a look-alike text

    // Step 1: Store a condition on "A\u00b2" under the key that "A2" also had
    const type = await connection.sql(SQL`
      SELECT feature_property_type_id FROM feature_property WHERE feature_property_id = ${stringPropertyId}
    `);
    const typeId = type.rows[0].feature_property_type_id;
    const earlierHash = createHash('sha256')
      .update(`predicate|fp=${stringPropertyId}|bftp=|fpt=${typeId}|op=Equals|value=A2`)
      .digest('hex');
    const { body: earlierRule } = await createRule({
      ...ruleFields(),
      expression: allOf(predicate(stringPropertyId, 'Equals', 'A\u00b2'))
    });
    await connection.sql(SQL`
      UPDATE predicate SET predicate_hash = ${earlierHash}
      WHERE predicate_id = (
        SELECT predicate_id FROM expression_clause WHERE expression_id = ${earlierRule.expression_id}::uuid
      )
    `);

    // Step 2: Create a rule on "A2"
    const { body: rule } = await createRule({
      ...ruleFields(),
      expression: allOf(predicate(stringPropertyId, 'Equals', 'A2'))
    });

    // Step 3: Assert it holds its own text
    expectEquivalent(rule.expression, allOf(predicate(stringPropertyId, 'Equals', 'A2')));
  });

  it('secures a feature at exactly the point a rule names', async () => {
    // Verifies: a coordinate is not rounded when the stored condition is read back for screening

    // Step 1: Store a feature at a point with more decimals than GeoJSON output keeps by default
    const point = { type: 'Point', coordinates: [-123.12345678941234, 49.12345678912345] };
    const submissionId = await createTestSubmission(connection);
    const submissionUploadId = await createTestUpload(connection, submissionId);
    const featureId = await insertPendingFeature(connection, submissionId, submissionUploadId, 'survey');
    await addPropertyValue(connection, 'spatial', featureId, geometryAssignmentId, JSON.stringify(point));

    // Step 2: Create a rule on that point, and screen the upload
    const { body: rule } = await createRule({
      ...ruleFields(),
      expression: allOf(predicate(geometryPropertyId, 'Intersects', point))
    });
    await new SubmissionUploadSecurityService(connection).screenSubmissionUpload(
      submissionUploadId,
      submissionId,
      null
    );

    // Step 3: Assert the rule reads back with the same point, and secured the feature
    expectEquivalent(rule.expression, allOf(predicate(geometryPropertyId, 'Intersects', point)));
    const assignments = await connection.sql(SQL`
      SELECT submission_feature_id FROM submission_feature_security
      WHERE security_rule_id = ${rule.security_rule_id} AND record_end_date IS NULL
    `);
    expect(assignments.rows).to.eql([{ submission_feature_id: featureId }]);
  });

  it('switches off a rule whose stored expression would now be refused, and keeps the expression', async () => {
    // Verifies: the rule that stops screening can be turned off without losing its expression

    // Step 1: Create a rule with one condition of each kind, then end the code it names
    const codeId = await createCodesetCode(connection, 'nest', 'Nest');
    const { body: created } = await createRule({
      ...ruleFields(),
      expression: allOf(
        predicate(codePropertyId, 'Equals', codeId),
        predicate(numberPropertyId, 'Exists'),
        anyOf(
          predicate(stringPropertyId, 'ILike', 'Owl'),
          predicate(geometryPropertyId, 'Within', { type: 'Point', coordinates: [-123.12345678941234, 49.1] })
        )
      )
    });
    await connection.sql(SQL`
      UPDATE contributor_codeset_code SET record_end_date = now() - interval '1 day'
      WHERE contributor_codeset_code_id = ${codeId}
    `);
    const opened = await readRule(created.security_rule_id);

    // Step 2: Switch the rule off, sending its expression back as it was read
    const updated = await updateRule(opened.security_rule_id, {
      ...ruleFields({ is_active: false }),
      expression: JSON.parse(JSON.stringify(opened.expression)),
      revision_count: opened.revision_count
    });

    // Step 3: Assert it is off and still has the same expression
    expect(updated.status).to.equal(200);
    expect(updated.body.is_active).to.equal(false);
    expect(updated.body.expression_id).to.equal(opened.expression_id);
  });

  it('returns no expression for a rule whose expression has ended, as screening sees it', async () => {
    const { body: created } = await createRule({
      ...ruleFields(),
      expression: allOf(predicate(stringPropertyId, 'Equals', 'owl'))
    });
    await connection.sql(SQL`
      UPDATE expression SET record_end_date = now() WHERE expression_id = ${created.expression_id}::uuid
    `);

    const rule = await readRule(created.security_rule_id);

    expect(created.expression_id).to.be.a('string');
    expect(rule.expression_id).to.equal(null);
    expect(rule.expression).to.equal(null);
  });
});
