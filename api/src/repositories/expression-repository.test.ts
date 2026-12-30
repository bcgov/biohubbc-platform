import { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { ApiNotFoundError } from '../errors/api-error';
import { ExpressionRepository } from './expression-repository';

const expressionRow = {
  expression_id: '72f5a4c2-dde4-4f15-b75b-497f4f7724d6',
  operator: 'AND',
  expression_hash: 'hash-1'
};

describe('ExpressionRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('insertExpressionAnchor', () => {
    it('returns inserted expression row when a new expression is inserted', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([{ ...expressionRow, inserted: true }], 1));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.insertExpressionAnchor('AND', 'hash-1');
      expect(result).to.eql({ ...expressionRow, inserted: true });
      expect(knexStub.callCount).to.equal(1);
      // The conflict target is what turns a concurrent duplicate write into a no-op instead of an
      // aborted transaction.
      expect(knexStub.firstCall.args[0].toString().toLowerCase()).to.include('on conflict');
    });

    it('adopts the concurrent winner row when the insert conflicts', async () => {
      const knexStub = sinon.stub();
      // First call: the conflicting insert returns no rows. Second call: the re-read by hash.
      knexStub.onFirstCall().resolves(mockQueryResult([], 0));
      knexStub.onSecondCall().resolves(mockQueryResult([expressionRow], 1));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.insertExpressionAnchor('AND', 'hash-1');

      expect(result).to.eql({ ...expressionRow, inserted: false });
      expect(knexStub.callCount).to.equal(2);
    });
  });

  describe('findExpressionByHash', () => {
    it('returns active expression by hash', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([expressionRow], 1));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.findExpressionByHash('hash-1');

      expect(result).to.eql(expressionRow);
      expect(knexStub.callCount).to.equal(1);
    });

    it('returns null when missing', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.findExpressionByHash('hash-1');
      expect(result).to.equal(null);
    });
  });

  describe('getExpressionById', () => {
    it('returns expression by id', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([expressionRow], 1));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.getExpressionById(expressionRow.expression_id);

      expect(knexStub.callCount).to.equal(1);
      expect(result).to.eql(expressionRow);
    });

    it('throws not found when missing', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      try {
        await repository.getExpressionById(expressionRow.expression_id);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }
    });
  });

  describe('getExpressionsByHashes', () => {
    it('returns active expression hash rows for provided hashes', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([expressionRow], 1));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.getExpressionsByHashes(['hash-1', 'hash-1']);

      expect(result).to.eql([expressionRow]);
      expect(knexStub.callCount).to.equal(1);
    });
  });

  describe('getExpressionFeatureProperties', () => {
    it('returns the feature properties of the provided expressions', async () => {
      const featurePropertyRow = { expression_id: expressionRow.expression_id, feature_property_id: 1 };
      const knexStub = sinon.stub().resolves(mockQueryResult([featurePropertyRow], 1));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.getExpressionFeatureProperties([
        expressionRow.expression_id,
        expressionRow.expression_id
      ]);

      expect(result).to.eql([featurePropertyRow]);
      expect(knexStub.callCount).to.equal(1);
      // The ids are bound as one array, without repeats.
      expect(knexStub.firstCall.args[0].toSQL().bindings).to.eql([[expressionRow.expression_id]]);
    });

    it('returns an empty list without querying when no ids are provided', async () => {
      const knexStub = sinon.stub();
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.getExpressionFeatureProperties([]);

      expect(result).to.eql([]);
      expect(knexStub.callCount).to.equal(0);
    });
  });

  describe('getExpressionsByIds', () => {
    it('returns active expression rows in caller-provided id order', async () => {
      const secondExpressionRow = {
        expression_id: 'cad3d2ef-639c-4d4d-8e69-b550ecf45fa8',
        operator: 'OR',
        expression_hash: 'hash-2'
      };
      const knexStub = sinon.stub().resolves(mockQueryResult([secondExpressionRow, expressionRow], 2));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.getExpressionsByIds([
        expressionRow.expression_id,
        secondExpressionRow.expression_id
      ]);

      expect(result).to.eql([expressionRow, secondExpressionRow]);
      expect(knexStub.callCount).to.equal(1);
    });

    it('throws not found when an expression id is missing', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new ExpressionRepository(getMockDBConnection({ knex: knexStub }));

      try {
        await repository.getExpressionsByIds([expressionRow.expression_id]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiNotFoundError);
      }
    });
  });
});
