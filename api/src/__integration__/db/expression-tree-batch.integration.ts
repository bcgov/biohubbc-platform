// Integration test for reading and writing expressions in batches, against a real database.
//
// Verifies what unit tests cannot: a batch stores and returns the same expressions as saving each one alone, nested
// expressions shared between trees are stored once, and the number of queries does not grow with the number of trees.
//
// Uses a transaction that is ROLLED BACK after each test.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ExpressionTree } from '../../models/expression-tree';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { allOf, anyOf, predicate } from '../helpers/test-expression-helpers';
import { createAssignedFeatureProperty, createTaxon } from '../helpers/test-feature-property-helpers';

describe('Expression tree batches (integration)', function () {
  this.timeout(20000);

  let connection: IDBConnection;
  let service: ExpressionTreeService;
  let textProperty: number;
  let numberProperty: number;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    service = new ExpressionTreeService(connection);

    textProperty = (await createAssignedFeatureProperty(connection, 'string', ['survey'])).featurePropertyId;
    numberProperty = (await createAssignedFeatureProperty(connection, 'number', ['survey'])).featurePropertyId;
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    await connection.release();
  });

  /** A tree with two levels, whose conditions are unique to the number given. */
  function buildTree(index: number): ExpressionTree {
    return allOf(
      predicate(textProperty, 'Equals', `value-${index}`),
      anyOf(predicate(numberProperty, 'LessThan', index), predicate(numberProperty, 'GreaterThan', index + 1000))
    );
  }

  /** Count the queries a piece of work sends to the database. */
  async function countQueries(work: () => Promise<unknown>): Promise<number> {
    const sqlSpy = sinon.spy(connection, 'sql');
    const knexSpy = sinon.spy(connection, 'knex');
    try {
      await work();
      return sqlSpy.callCount + knexSpy.callCount;
    } finally {
      sqlSpy.restore();
      knexSpy.restore();
    }
  }

  async function countActiveClauses(expressionId: string): Promise<number> {
    const { rows } = await connection.sql(SQL`
      SELECT count(*)::integer AS count
      FROM expression_clause
      WHERE expression_id = ${expressionId} AND record_end_date IS NULL;
    `);
    return rows[0].count;
  }

  it('returns the ids in input order, the same as saving each tree alone', async () => {
    const shared = anyOf(predicate(textProperty, 'Equals', 'b'), predicate(numberProperty, 'Equals', 2));
    const alreadyStored = allOf(predicate(textProperty, 'Equals', 'stored'));
    const { expression_id: storedId } = await service.writeExpressionTree(alreadyStored);
    const trees = [
      allOf(predicate(textProperty, 'Equals', 'a'), shared),
      alreadyStored,
      allOf(predicate(textProperty, 'Equals', 'c'), shared),
      // The nested expression of the others, saved here as a tree of its own.
      shared,
      allOf(predicate(textProperty, 'Equals', 'a'), shared)
    ];

    const ids = await service.writeExpressionTrees(trees);

    expect(ids).to.have.length(5);
    expect(ids[1]).to.equal(storedId);
    expect(ids[4]).to.equal(ids[0]);
    expect(new Set(ids).size).to.equal(4);
    for (const [index, tree] of trees.entries()) {
      const { expression_id } = await service.writeExpressionTree(tree);
      expect(expression_id).to.equal(ids[index]);
    }
    // Clauses are written once, although the tree was given twice.
    expect(await countActiveClauses(ids[0])).to.equal(2);
    expect(await countActiveClauses(ids[3])).to.equal(2);
  });

  it('writes and reads nothing for an empty list', async () => {
    expect(await service.writeExpressionTrees([])).to.eql([]);
    expect((await service.readExpressionTrees([])).size).to.equal(0);
    expect(await service.writePredicates([])).to.eql([]);
    expect((await service.readPredicates([])).size).to.equal(0);
  });

  it('reads each tree the same as reading it alone', async () => {
    const shared = anyOf(predicate(textProperty, 'Equals', 'b'), predicate(numberProperty, 'Equals', 2));
    const ids = await service.writeExpressionTrees([
      allOf(predicate(textProperty, 'Equals', 'a'), shared),
      allOf(predicate(numberProperty, 'Equals', 3), shared),
      shared
    ]);

    const trees = await service.readExpressionTrees([...ids, ids[0]]);

    expect([...trees.keys()]).to.have.members(ids);
    for (const id of ids) {
      expect(trees.get(id)).to.eql(await service.readExpressionTree(id));
    }
    expect(trees.get(ids[2])).to.eql(shared);
  });

  it('writes predicates in input order, reuses stored ones, and reads them back', async () => {
    const stored = predicate(textProperty, 'Equals', 'stored');
    const [storedId] = await service.writePredicates([stored]);
    const added = predicate(numberProperty, 'Equals', -1.5);

    const ids = await service.writePredicates([added, stored, added]);

    expect(ids[1]).to.equal(storedId);
    expect(ids[2]).to.equal(ids[0]);
    expect(ids[0]).to.not.equal(storedId);
    const predicates = await service.readPredicates(ids);
    expect(predicates.get(ids[0])).to.eql(added);
    expect(predicates.get(storedId)).to.eql(stored);
  });

  it('runs the same number of queries for 50 new trees as for 5', async () => {
    const few = Array.from({ length: 5 }, (_, index) => buildTree(index));
    const many = Array.from({ length: 50 }, (_, index) => buildTree(index + 100));
    let fewIds: string[] = [];
    let manyIds: string[] = [];

    const fewWrites = await countQueries(async () => (fewIds = await service.writeExpressionTrees(few)));
    const manyWrites = await countQueries(async () => (manyIds = await service.writeExpressionTrees(many)));
    const fewReads = await countQueries(() => service.readExpressionTrees(fewIds));
    const manyReads = await countQueries(() => service.readExpressionTrees(manyIds));

    expect(new Set(manyIds).size).to.equal(50);
    expect(manyWrites).to.equal(fewWrites);
    expect(manyReads).to.equal(fewReads);
  });

  it('runs the same number of queries for 20 different taxa as for 2, by TSN and by scientific name', async () => {
    const taxonProperty = (await createAssignedFeatureProperty(connection, 'taxon', ['survey'])).featurePropertyId;
    const firstTsn = 990000000;
    for (let index = 0; index < 22; index++) {
      await createTaxon(connection, `Batchus testus${index}`, null, firstTsn + index);
    }
    // Even numbers are named by TSN and odd ones by scientific name, in another case than stored.
    const buildTaxonTree = (index: number) =>
      allOf(predicate(taxonProperty, 'Equals', index % 2 ? `BATCHUS testus${index}` : firstTsn + index));
    const few = [0, 1].map(buildTaxonTree);
    const many = Array.from({ length: 20 }, (_, index) => buildTaxonTree(index + 2));
    let manyIds: string[] = [];

    const fewWrites = await countQueries(() => service.writeExpressionTrees(few));
    const manyWrites = await countQueries(async () => (manyIds = await service.writeExpressionTrees(many)));

    expect(manyWrites).to.equal(fewWrites);
    // Each tree got its own taxon, which reads back as its TSN.
    const trees = await service.readExpressionTrees(manyIds);
    manyIds.forEach((id, index) => {
      expect(trees.get(id)).to.eql(allOf(predicate(taxonProperty, 'Equals', firstTsn + index + 2)));
    });
  });
});
