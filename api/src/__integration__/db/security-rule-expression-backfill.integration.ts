// Integration test for SIMSBIOHUB-1260: the backfill that migration 20261217130000 ran, against rules with no, one,
// several and ended expressions, and against a combined expression that already exists.
//
// The migration dropped security_rule_expression, so each test stands in a temporary table of that name, which the
// backfill reads ahead of the biohub schema, and then runs the migration's own statements from the database package.
// Delete this file, with database/src/utils/security-rule-expression.ts, once the migration has run in production.
//
// Uses a transaction that is ROLLED BACK after each test, so no data is persisted.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import { randomUUID } from 'node:crypto';
import SQL from 'sql-template-strings';
import { securityRuleExpressionBackfillSql } from '../../../../database/src/utils/security-rule-expression';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ExpressionTree } from '../../models/expression-tree';
import { NormalizedExpressionTree } from '../../models/expression-tree-internal';
import { SecurityRuleRepository } from '../../repositories/security-rule-repository';
import { ExpressionTreeNormalizationService } from '../../services/expression-tree-normalization-service';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { createAssignedFeatureProperty } from '../helpers/test-feature-property-helpers';

describe('Security rule expression backfill (integration)', function () {
  this.timeout(20000);

  let connection: IDBConnection;
  let securityCategoryId: number;
  let featurePropertyId: number;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();

    await connection.query(`
      CREATE TEMP TABLE security_rule_expression (
        security_rule_id integer NOT NULL,
        expression_id uuid NOT NULL,
        record_end_date timestamptz(6)
      ) ON COMMIT DROP;
    `);

    const category = await connection.sql(SQL`
      SELECT security_category_id FROM security_category WHERE record_end_date IS NULL
      ORDER BY security_category_id LIMIT 1
    `);
    securityCategoryId = category.rows[0].security_category_id;

    ({ featurePropertyId } = await createAssignedFeatureProperty(connection, 'string', ['survey']));
  });

  afterEach(async () => {
    await connection.rollback();
    await connection.release();
  });

  /**
   * Create a security rule with no expression.
   *
   * @return {*}  {Promise<number>} The new security_rule_id.
   */
  async function createRule(): Promise<number> {
    const rule = await new SecurityRuleRepository(connection).insertSecurityRule({
      name: `Backfill test ${randomUUID()}`,
      description: 'Backfill test rule',
      security_category_id: securityCategoryId,
      is_active: true,
      expression_id: null
    });
    return rule.security_rule_id;
  }

  /**
   * Store an expression that matches one value, distinct for each value.
   *
   * @param {string} value The value the expression matches.
   * @return {*}  {Promise<string>} The new expression_id.
   */
  async function createExpression(value: string): Promise<string> {
    const tree: ExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: featurePropertyId,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value
        }
      ]
    };
    const { expression_id } = await new ExpressionTreeService(connection).writeExpressionTree(tree);
    return expression_id;
  }

  /**
   * Link an expression to a rule, as security_rule_expression did.
   *
   * @param {number} securityRuleId The rule.
   * @param {string} expressionId The expression.
   * @param {boolean} [isEnded=false] Whether the link is ended.
   * @return {*}  {Promise<void>}
   */
  async function link(securityRuleId: number, expressionId: string, isEnded = false): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO security_rule_expression (security_rule_id, expression_id, record_end_date)
      VALUES (${securityRuleId}, ${expressionId}::uuid, ${isEnded ? new Date() : null})
    `);
  }

  /**
   * Run the migration's backfill statements. A second run in the same transaction first removes the first run's
   * staging tables, which the migration's own commit would have removed.
   *
   * @return {*}  {Promise<void>}
   */
  async function backfill(): Promise<void> {
    await connection.query(`
      DROP TABLE IF EXISTS
        tmp_security_rule_active_link,
        tmp_security_rule_expression_hash,
        tmp_security_rule_reused_expression;
    `);
    await connection.query(securityRuleExpressionBackfillSql);
  }

  /**
   * Read the expression a rule points to.
   *
   * @param {number} securityRuleId The rule.
   * @return {*}  {Promise<string | null>} The rule's expression_id.
   */
  async function getRuleExpressionId(securityRuleId: number): Promise<string | null> {
    const result = await connection.sql(SQL`
      SELECT expression_id FROM security_rule WHERE security_rule_id = ${securityRuleId}
    `);
    return result.rows[0].expression_id;
  }

  /**
   * Read an expression's operator and the active children under it, in sequence.
   *
   * @param {string} expressionId The expression.
   * @return {*}  {Promise<{ operator: string; children: (string | null)[] }>} Operator and child expression ids.
   */
  async function getExpression(expressionId: string): Promise<{ operator: string; children: (string | null)[] }> {
    const result = await connection.sql(SQL`
      SELECT
        e.operator,
        coalesce(
          array_agg(ec.child_expression_id ORDER BY ec.sequence) FILTER (WHERE ec.expression_clause_id IS NOT NULL),
          '{}'
        ) AS children
      FROM expression e
      LEFT JOIN expression_clause ec ON ec.expression_id = e.expression_id AND ec.record_end_date IS NULL
      WHERE e.expression_id = ${expressionId}::uuid
        AND e.record_end_date IS NULL
      GROUP BY e.expression_id
    `);
    return result.rows[0];
  }

  /**
   * Count every stored expression.
   *
   * @return {*}  {Promise<number>} The number of expression rows.
   */
  async function countExpressions(): Promise<number> {
    const result = await connection.sql(SQL`SELECT count(*)::integer AS count FROM expression`);
    return result.rows[0].count;
  }

  it('leaves a rule with no expression without one', async () => {
    const ruleId = await createRule();

    await backfill();

    expect(await getRuleExpressionId(ruleId)).to.be.null;
  });

  it('keeps the one active expression of a rule as it is', async () => {
    const ruleId = await createRule();
    const expressionId = await createExpression('one');
    await link(ruleId, expressionId);
    const expressionsBefore = await countExpressions();

    await backfill();

    expect(await getRuleExpressionId(ruleId)).to.equal(expressionId);
    expect(await countExpressions()).to.equal(expressionsBefore);
  });

  it('gives a rule with several active expressions one OR expression of exactly those', async () => {
    const ruleId = await createRule();
    const expressionIds = [await createExpression('first'), await createExpression('second')];
    await link(ruleId, expressionIds[0]);
    await link(ruleId, expressionIds[1]);
    const expressionsBefore = await countExpressions();

    await backfill();

    const combinedId = await getRuleExpressionId(ruleId);
    expect(combinedId).to.be.a('string');
    expect(expressionIds).to.not.include(combinedId);
    const combined = await getExpression(combinedId as string);
    expect(combined.operator).to.equal('OR');
    expect(combined.children).to.have.members(expressionIds);
    expect(combined.children).to.have.length(2);
    expect(await countExpressions()).to.equal(expressionsBefore + 1);

    const tree = await new ExpressionTreeService(connection).readExpressionTree(combinedId as string);
    expect(tree.operator).to.equal('OR');
    expect(tree.clauses).to.have.length(2);

    // The hash the backfill built in SQL is the one the api gives an OR of the same children in the same order. The
    // children are normalized one by one because normalizing the whole tree would put them in the api's own order.
    const normalizationService = new ExpressionTreeNormalizationService(connection);
    const children: NormalizedExpressionTree[] = [];
    for (const clause of tree.clauses) {
      children.push(await normalizationService.normalize(clause as ExpressionTree));
    }
    const rewritten = await new ExpressionTreeService(connection).writeNormalizedExpressionTree({
      type: 'expression',
      operator: 'OR',
      clauses: children
    });
    expect(rewritten.expression_id).to.equal(combinedId);
  });

  it('gives two rules with the same set of expressions the same OR expression', async () => {
    const firstRuleId = await createRule();
    const secondRuleId = await createRule();
    const expressionIds = [await createExpression('first'), await createExpression('second')];
    for (const ruleId of [firstRuleId, secondRuleId]) {
      await link(ruleId, expressionIds[0]);
      await link(ruleId, expressionIds[1]);
    }
    const expressionsBefore = await countExpressions();

    await backfill();

    const combinedId = await getRuleExpressionId(firstRuleId);
    expect(combinedId).to.be.a('string');
    expect(await getRuleExpressionId(secondRuleId)).to.equal(combinedId);
    expect((await getExpression(combinedId as string)).children).to.have.length(2);
    expect(await countExpressions()).to.equal(expressionsBefore + 1);
  });

  it('gives no expression to a rule with only ended links or only ended expressions', async () => {
    const endedLinkRuleId = await createRule();
    await link(endedLinkRuleId, await createExpression('ended link'), true);

    const endedExpressionRuleId = await createRule();
    const endedExpressionId = await createExpression('ended expression');
    await link(endedExpressionRuleId, endedExpressionId);
    await connection.sql(SQL`
      UPDATE expression SET record_end_date = now() WHERE expression_id = ${endedExpressionId}::uuid
    `);

    await backfill();

    expect(await getRuleExpressionId(endedLinkRuleId)).to.be.null;
    expect(await getRuleExpressionId(endedExpressionRuleId)).to.be.null;
  });

  it('combines only the active expressions of a rule that also has ended ones', async () => {
    const oneActiveRuleId = await createRule();
    const keptId = await createExpression('kept');
    await link(oneActiveRuleId, keptId);
    await link(oneActiveRuleId, await createExpression('ended'), true);

    const twoActiveRuleId = await createRule();
    const activeIds = [await createExpression('active one'), await createExpression('active two')];
    await link(twoActiveRuleId, activeIds[0]);
    await link(twoActiveRuleId, activeIds[1]);
    await link(twoActiveRuleId, await createExpression('ended too'), true);

    await backfill();

    expect(await getRuleExpressionId(oneActiveRuleId)).to.equal(keptId);
    const combined = await getExpression((await getRuleExpressionId(twoActiveRuleId)) as string);
    expect(combined.operator).to.equal('OR');
    expect(combined.children).to.have.members(activeIds);
    expect(combined.children).to.have.length(2);
  });

  it('reuses an active expression that has the combined hash and exactly those children', async () => {
    const firstRuleId = await createRule();
    const expressionIds = [await createExpression('first'), await createExpression('second')];
    await link(firstRuleId, expressionIds[0]);
    await link(firstRuleId, expressionIds[1]);
    await backfill();
    const combinedId = await getRuleExpressionId(firstRuleId);
    const expressionsBefore = await countExpressions();

    const secondRuleId = await createRule();
    await link(secondRuleId, expressionIds[0]);
    await link(secondRuleId, expressionIds[1]);
    await backfill();

    expect(await getRuleExpressionId(secondRuleId)).to.equal(combinedId);
    expect((await getExpression(combinedId as string)).children).to.have.length(2);
    expect(await countExpressions()).to.equal(expressionsBefore);
  });

  it('stops when an active expression has the combined hash but different children', async () => {
    const firstRuleId = await createRule();
    const expressionIds = [await createExpression('first'), await createExpression('second')];
    await link(firstRuleId, expressionIds[0]);
    await link(firstRuleId, expressionIds[1]);
    await backfill();
    const combinedId = await getRuleExpressionId(firstRuleId);

    // The combined expression loses a child, as a hard delete of that child would cascade.
    await connection.sql(SQL`
      DELETE FROM expression_clause
      WHERE expression_id = ${combinedId}::uuid
        AND child_expression_id = ${expressionIds[1]}::uuid
    `);

    const secondRuleId = await createRule();
    await link(secondRuleId, expressionIds[0]);
    await link(secondRuleId, expressionIds[1]);

    let message = '';
    try {
      await backfill();
    } catch (error) {
      message = JSON.stringify(error, Object.getOwnPropertyNames(error));
    }

    expect(message).to.include('is not an OR of exactly those expressions');
    expect(message).to.include(combinedId as string);
  });
});
