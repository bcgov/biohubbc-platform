import { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiExecuteSQLError, ApiGeneralError, ApiValidationError } from '../errors/api-error';
import { Expression, ExpressionFeatureProperty } from '../models/expression';
import { ExpressionClause } from '../models/expression-clause';
import { ExpressionTree, ExpressionTreeClause, ExpressionTreePredicate } from '../models/expression-tree';
import {
  NormalizedExpressionTree,
  NormalizedExpressionTreeClause,
  NormalizedExpressionTreePredicate
} from '../models/expression-tree-internal';
import { ExpressionPredicatePropertyMetadata, FEATURE_PROPERTY_TYPE } from '../models/feature-property';
import { Predicate, ReadPredicateNodeRow } from '../models/predicate';
import { ExpressionClauseRepository } from '../repositories/expression-clause-repository';
import { ExpressionRepository } from '../repositories/expression-repository';
import { FeaturePropertyRepository } from '../repositories/feature-property-repository';
import { PredicateRepository } from '../repositories/predicate-repository';
import { parseTimestamp } from '../utils/timestamp';
import { ExpressionTreeNormalizationService } from './expression-tree-normalization-service';
import { ExpressionTreeService } from './expression-tree-service';

const normalizePredicateForTest = (predicate: ExpressionTreePredicate): NormalizedExpressionTreePredicate => {
  if (['Before', 'After', 'OnDate', 'OnTime'].includes(predicate.operator)) {
    const timestampValue =
      typeof predicate.value === 'string' ? parseTimestamp(predicate.value) ?? undefined : undefined;

    return {
      ...predicate,
      feature_property_type_id: 4,
      feature_property_type_name: FEATURE_PROPERTY_TYPE.DATETIME,
      internal_predicate: {
        type: 'timestamp',
        operator: predicate.operator,
        value: timestampValue
      }
    };
  }

  if (typeof predicate.value === 'number') {
    return {
      ...predicate,
      feature_property_type_id: 2,
      feature_property_type_name: FEATURE_PROPERTY_TYPE.NUMBER,
      internal_predicate: {
        type: 'number',
        operator: predicate.operator,
        value: predicate.value
      }
    };
  }

  if (typeof predicate.value === 'boolean') {
    return {
      ...predicate,
      feature_property_type_id: 3,
      feature_property_type_name: FEATURE_PROPERTY_TYPE.BOOLEAN,
      internal_predicate: {
        type: 'boolean',
        operator: predicate.operator,
        value: predicate.value
      }
    };
  }

  return {
    ...predicate,
    feature_property_type_id: 1,
    feature_property_type_name: FEATURE_PROPERTY_TYPE.STRING,
    internal_predicate: {
      type: 'string',
      operator: predicate.operator,
      value: typeof predicate.value === 'string' ? predicate.value : undefined
    }
  };
};

const normalizeClauseForTest = (clause: ExpressionTreeClause): NormalizedExpressionTreeClause => {
  if (clause.type === 'expression') {
    return {
      ...clause,
      clauses: clause.clauses.map(normalizeClauseForTest)
    };
  }

  return normalizePredicateForTest(clause);
};

const normalizeExpressionStructureForTest = (tree: ExpressionTree): ExpressionTree => {
  const clauses = tree.clauses.flatMap((clause) => {
    if (clause.type === 'predicate') {
      return [clause];
    }

    const expression = normalizeExpressionStructureForTest(clause);
    return expression.operator === tree.operator ? expression.clauses : [expression];
  });

  clauses.sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right), undefined, { numeric: true })
  );

  return { ...tree, clauses };
};

const normalizeExpressionTreeForTest = (tree: ExpressionTree): NormalizedExpressionTree => {
  const expression = normalizeExpressionStructureForTest(tree);
  return { ...expression, clauses: expression.clauses.map(normalizeClauseForTest) };
};

/** Insert every predicate anchor as a new row, with the ids `pred-1`, `pred-2`, and so on. */
const stubInsertPredicateAnchors = () => {
  let count = 0;
  return sinon
    .stub(PredicateRepository.prototype, 'insertPredicateAnchors')
    .callsFake(async (payloads) => payloads.map((payload) => ({ ...payload, predicate_id: `pred-${++count}` })));
};

/** Insert every expression anchor as a new row, with the given ids in turn. */
const stubInsertExpressionAnchors = (...expressionIds: string[]) => {
  let count = 0;
  return sinon
    .stub(ExpressionRepository.prototype, 'insertExpressionAnchors')
    .callsFake(async (anchors) => anchors.map((anchor) => ({ ...anchor, expression_id: expressionIds[count++] })));
};

describe('ExpressionTreeService', () => {
  beforeEach(() => {
    sinon
      .stub(ExpressionTreeNormalizationService.prototype, 'normalizeExpressions')
      .callsFake(async (trees: ExpressionTree[]) => trees.map(normalizeExpressionTreeForTest));
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('writeExpressionTree', () => {
    it('writes expression_clause rows with predicate/child targets and expression operator', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      stubInsertExpressionAnchors('expr-2', 'expr-1');
      stubInsertPredicateAnchors();

      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([] as Predicate[]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([] as Expression[]);
      sinon.stub(PredicateRepository.prototype, 'insertPredicatePayloads').resolves();

      const insertExpressionClausesStub = sinon
        .stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses')
        .resolves();

      await service.writeExpressionTree({
        type: 'expression',
        operator: 'OR',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'Equals',
            value: 'elk'
          },
          {
            type: 'expression',
            operator: 'AND',
            clauses: [
              {
                type: 'predicate',
                feature_property_id: 20,
                blueprint_feature_type_property_id: 2,
                operator: 'GreaterThan',
                value: 3
              }
            ]
          }
        ]
      });

      expect(insertExpressionClausesStub.callCount).to.equal(2);
      expect(insertExpressionClausesStub.firstCall.args[0]).to.eql([
        {
          expression_id: 'expr-2',
          sequence: 1,
          predicate_id: 'pred-1',
          child_expression_id: null
        }
      ]);
      expect(insertExpressionClausesStub.secondCall.args[0]).to.eql([
        {
          expression_id: 'expr-1',
          sequence: 1,
          predicate_id: null,
          child_expression_id: 'expr-2'
        },
        {
          expression_id: 'expr-1',
          sequence: 2,
          predicate_id: 'pred-2',
          child_expression_id: null
        }
      ]);
    });

    it('reuses existing predicate and expression anchors when hashes match', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      const insertPredicateAnchorsStub = stubInsertPredicateAnchors();
      const insertExpressionAnchorsStub = stubInsertExpressionAnchors('expr-new');
      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').callsFake(
        async ([predicateHash]) =>
          [
            {
              predicate_id: 'pred-1',
              feature_property_id: 10,
              blueprint_feature_type_property_id: 1,
              feature_property_type_id: 1,
              predicate_hash: predicateHash
            }
          ] as Predicate[]
      );
      sinon
        .stub(ExpressionRepository.prototype, 'getExpressionsByHashes')
        .callsFake(
          async ([expressionHash]) =>
            [{ expression_id: 'expr-1', operator: 'AND', expression_hash: expressionHash }] as Expression[]
        );
      const insertPredicatePayloadsStub = sinon
        .stub(PredicateRepository.prototype, 'insertPredicatePayloads')
        .resolves();

      const insertExpressionClausesStub = sinon
        .stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses')
        .resolves();

      const result = await service.writeExpressionTree({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'Equals',
            value: 'elk'
          }
        ]
      });

      expect(result).to.eql({ expression_id: 'expr-1' });
      expect(insertPredicateAnchorsStub.notCalled).to.equal(true);
      expect(insertExpressionAnchorsStub.notCalled).to.equal(true);
      expect(insertPredicatePayloadsStub.notCalled).to.equal(true);
      expect(insertExpressionClausesStub.notCalled).to.equal(true);
    });

    it('persists predicates with nullable blueprint_feature_type_property_id', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      const insertPredicateStub = stubInsertPredicateAnchors();
      stubInsertExpressionAnchors('expr-1');
      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([] as Predicate[]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([] as Expression[]);
      sinon.stub(PredicateRepository.prototype, 'insertPredicatePayloads').resolves();
      sinon.stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses').resolves();

      await service.writeExpressionTree({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: null,
            operator: 'Equals',
            value: 'elk'
          }
        ]
      });

      expect(insertPredicateStub.firstCall.args[0]).to.have.length(1);
      expect(insertPredicateStub.firstCall.args[0][0]).to.include({
        feature_property_id: 10,
        blueprint_feature_type_property_id: null,
        feature_property_type_id: 1
      });
    });

    it('normalizes ILike values for case-insensitive dedupe', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      const insertPredicateStub = stubInsertPredicateAnchors();
      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([] as Predicate[]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([] as Expression[]);
      const insertPredicatePayloadsStub = sinon
        .stub(PredicateRepository.prototype, 'insertPredicatePayloads')
        .resolves();
      stubInsertExpressionAnchors('expr-1');
      sinon.stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses').resolves();

      await service.writeExpressionTree({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'ILike',
            value: 'Wolf'
          },
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'ILike',
            value: 'wOLF'
          }
        ]
      });

      expect(insertPredicateStub.callCount).to.equal(1);
      expect(insertPredicateStub.firstCall.args[0]).to.have.length(1);
      // The value stored is the first one in normalized clause order.
      expect(insertPredicatePayloadsStub.args).to.eql([
        ['string', [{ predicate_id: 'pred-1', predicate: { type: 'string', operator: 'ILike', value: 'wOLF' } }]]
      ]);
    });

    it('reuses repeated child expression subtrees by hash within the same write', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      const insertPredicateStub = stubInsertPredicateAnchors();

      const insertPredicatePayloadsStub = sinon
        .stub(PredicateRepository.prototype, 'insertPredicatePayloads')
        .resolves();

      const insertExpressionAnchorsStub = stubInsertExpressionAnchors('expr-child', 'expr-root');

      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([] as Predicate[]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([] as Expression[]);

      const insertExpressionClausesStub = sinon
        .stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses')
        .resolves();

      const repeatedChild = {
        type: 'expression' as const,
        operator: 'AND' as const,
        clauses: [
          {
            type: 'predicate' as const,
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'Equals' as const,
            value: 'elk'
          }
        ]
      };

      const result = await service.writeExpressionTree({
        type: 'expression',
        operator: 'OR',
        clauses: [repeatedChild, repeatedChild]
      });

      expect(result).to.eql({ expression_id: 'expr-root' });
      expect(insertPredicateStub.callCount).to.equal(1);
      expect(insertPredicateStub.firstCall.args[0]).to.have.length(1);
      expect(insertPredicatePayloadsStub.callCount).to.equal(1);
      expect(insertPredicatePayloadsStub.firstCall.args[1]).to.have.length(1);
      expect(insertExpressionAnchorsStub.args.map(([anchors]) => anchors.length)).to.eql([1, 1]);
      expect(insertExpressionClausesStub.callCount).to.equal(2);
      expect(insertExpressionClausesStub.firstCall.args[0]).to.eql([
        {
          expression_id: 'expr-child',
          sequence: 1,
          predicate_id: 'pred-1',
          child_expression_id: null
        }
      ]);
      expect(insertExpressionClausesStub.secondCall.args[0]).to.eql([
        {
          expression_id: 'expr-root',
          sequence: 1,
          predicate_id: null,
          child_expression_id: 'expr-child'
        },
        {
          expression_id: 'expr-root',
          sequence: 2,
          predicate_id: null,
          child_expression_id: 'expr-child'
        }
      ]);
    });

    it('hashes timestamp predicates through normalized date and time parts', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      const insertPredicateStub = stubInsertPredicateAnchors();

      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([] as Predicate[]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([] as Expression[]);
      sinon.stub(PredicateRepository.prototype, 'insertPredicatePayloads').resolves();
      stubInsertExpressionAnchors('expr-1');
      sinon.stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses').resolves();

      await service.writeExpressionTree({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'After',
            value: '2024-01-01'
          },
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'After',
            value: '2024-01-01'
          },
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'After',
            value: '14:30:00-07:00'
          },
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'After',
            value: '14:30:00-07:00'
          },
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'After',
            value: '2024-01-01T14:30:00-07:00'
          },
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'After',
            value: '2024-01-01T14:30:00-07:00'
          }
        ]
      });

      expect(insertPredicateStub.callCount).to.equal(1);
      expect(insertPredicateStub.firstCall.args[0]).to.have.length(3);
    });

    it('returns a new root expression id when authored tree semantics change', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      stubInsertExpressionAnchors('expr-1', 'expr-2');
      stubInsertPredicateAnchors();

      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([] as Predicate[]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([] as Expression[]);
      sinon.stub(PredicateRepository.prototype, 'insertPredicatePayloads').resolves();
      sinon.stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses').resolves();

      const original = await service.writeExpressionTree({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'Equals',
            value: 'elk'
          }
        ]
      });

      const changed = await service.writeExpressionTree({
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 10,
            blueprint_feature_type_property_id: 1,
            operator: 'Equals',
            value: 'wolf'
          }
        ]
      });

      expect(original.expression_id).to.equal('expr-1');
      expect(changed.expression_id).to.equal('expr-2');
    });
  });

  describe('writeExpressionTrees', () => {
    const buildTree = (featurePropertyId: number, value: string | number = 'elk'): ExpressionTree => ({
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
    });

    const predicateAnchor = (featurePropertyId: number): Omit<Predicate, 'predicate_hash'> => ({
      predicate_id: `pred-${featurePropertyId}`,
      feature_property_id: featurePropertyId,
      blueprint_feature_type_property_id: null,
      feature_property_type_id: 1
    });

    it('inserts the payloads of each predicate type together', async () => {
      // Verifies: one insert for each type present, however many predicates there are

      // Step 1: Find nothing stored
      const service = new ExpressionTreeService(getMockDBConnection());
      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([]);
      stubInsertPredicateAnchors();
      stubInsertExpressionAnchors('expr-1', 'expr-2', 'expr-3');
      sinon.stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses').resolves();
      const insertPredicatePayloadsStub = sinon
        .stub(PredicateRepository.prototype, 'insertPredicatePayloads')
        .resolves();

      // Step 2: Write two string predicates and one number predicate
      await service.writeExpressionTrees([buildTree(10), buildTree(20, 7), buildTree(30)]);

      // Step 3: Verify the groups
      expect(
        insertPredicatePayloadsStub.args.map(([type, payloads]) => [type, payloads.map((row) => row.predicate_id)])
      ).to.eql([
        ['string', ['pred-1', 'pred-3']],
        ['number', ['pred-2']]
      ]);
    });

    it('throws when a predicate is neither inserted nor found again', async () => {
      // Verifies: an unresolved predicate stops the write before any expression is inserted

      const service = new ExpressionTreeService(getMockDBConnection());
      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([]);
      sinon.stub(PredicateRepository.prototype, 'insertPredicateAnchors').resolves([]);
      const insertExpressionAnchorsStub = stubInsertExpressionAnchors('expr-1');

      try {
        await service.writeExpressionTrees([buildTree(10)]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiExecuteSQLError);
        expect(insertExpressionAnchorsStub.notCalled).to.equal(true);
      }
    });

    it('throws when an expression is neither inserted nor found again', async () => {
      // Verifies: an unresolved expression stops the write before any clause is inserted

      const service = new ExpressionTreeService(getMockDBConnection());
      sinon.stub(PredicateRepository.prototype, 'getPredicatesByHashes').resolves([]);
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByHashes').resolves([]);
      stubInsertPredicateAnchors();
      sinon.stub(PredicateRepository.prototype, 'insertPredicatePayloads').resolves();
      sinon.stub(ExpressionRepository.prototype, 'insertExpressionAnchors').resolves([]);
      const insertExpressionClausesStub = sinon
        .stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses')
        .resolves();

      try {
        await service.writeExpressionTrees([buildTree(10)]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiExecuteSQLError);
        expect(insertExpressionClausesStub.notCalled).to.equal(true);
      }
    });

    it('writes payloads and clauses only for the anchors it inserted', async () => {
      // Verifies: an anchor that a concurrent transaction inserted is reused as it is

      // Step 1: Find nothing stored, then lose the race for one predicate and for the expression that uses it
      const service = new ExpressionTreeService(getMockDBConnection());
      const concurrentPredicateHashes: string[] = [];
      const concurrentExpressionHashes: string[] = [];
      const getPredicatesByHashesStub = sinon
        .stub(PredicateRepository.prototype, 'getPredicatesByHashes')
        .onFirstCall()
        .resolves([]);
      getPredicatesByHashesStub.onSecondCall().callsFake(async ([predicate_hash]) => {
        concurrentPredicateHashes.push(predicate_hash);
        return [{ ...predicateAnchor(10), predicate_hash }];
      });
      const getExpressionsByHashesStub = sinon
        .stub(ExpressionRepository.prototype, 'getExpressionsByHashes')
        .onFirstCall()
        .resolves([]);
      getExpressionsByHashesStub.onSecondCall().callsFake(async ([expression_hash]) => {
        concurrentExpressionHashes.push(expression_hash);
        return [{ expression_id: 'expr-concurrent', operator: 'AND', expression_hash }];
      });
      const insertPredicateAnchorsStub = sinon
        .stub(PredicateRepository.prototype, 'insertPredicateAnchors')
        .callsFake(async ([, payload]) => [{ ...predicateAnchor(20), predicate_hash: payload.predicate_hash }]);
      const insertExpressionAnchorsStub = sinon
        .stub(ExpressionRepository.prototype, 'insertExpressionAnchors')
        .callsFake(async ([, anchor]) => [{ ...anchor, expression_id: 'expr-inserted' }]);
      const insertPredicatePayloadsStub = sinon
        .stub(PredicateRepository.prototype, 'insertPredicatePayloads')
        .resolves();
      const insertExpressionClausesStub = sinon
        .stub(ExpressionClauseRepository.prototype, 'insertExpressionClauses')
        .resolves();

      // Step 2: Write one tree for each of two predicates
      const result = await service.writeExpressionTrees([buildTree(10), buildTree(20)]);

      // Step 3: Verify both ids are returned in input order, and only the inserted rows are completed
      expect(result).to.eql(['expr-concurrent', 'expr-inserted']);
      expect(concurrentPredicateHashes).to.eql([insertPredicateAnchorsStub.firstCall.args[0][0].predicate_hash]);
      expect(concurrentExpressionHashes).to.eql([insertExpressionAnchorsStub.firstCall.args[0][0].expression_hash]);
      expect(insertPredicatePayloadsStub.args).to.eql([
        ['string', [{ predicate_id: 'pred-20', predicate: { type: 'string', operator: 'Equals', value: 'elk' } }]]
      ]);
      expect(insertExpressionClausesStub.args).to.eql([
        [[{ expression_id: 'expr-inserted', sequence: 1, predicate_id: 'pred-20', child_expression_id: null }]]
      ]);
    });
  });

  describe('readExpressionTree', () => {
    it('reconstructs nested tree using expression.operator and expression_clause sequence', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      const getExpressionsByIdsStub = sinon.stub(ExpressionRepository.prototype, 'getExpressionsByIds');
      getExpressionsByIdsStub
        .onFirstCall()
        .resolves([{ expression_id: 'expr-1', operator: 'OR', expression_hash: 'expr-hash-1' } as Expression])
        .onSecondCall()
        .resolves([{ expression_id: 'expr-2', operator: 'AND', expression_hash: 'expr-hash-2' } as Expression]);

      const getExpressionClausesByExpressionIdsStub = sinon.stub(
        ExpressionClauseRepository.prototype,
        'getExpressionClausesByExpressionIds'
      );
      getExpressionClausesByExpressionIdsStub
        .onFirstCall()
        .resolves([
          {
            expression_clause_id: 'ec-1',
            expression_id: 'expr-1',
            sequence: 1,
            predicate_id: 'pred-1',
            child_expression_id: null
          },
          {
            expression_clause_id: 'ec-2',
            expression_id: 'expr-1',
            sequence: 2,
            predicate_id: null,
            child_expression_id: 'expr-2'
          }
        ] as ExpressionClause[])
        .onSecondCall()
        .resolves([
          {
            expression_clause_id: 'ec-3',
            expression_id: 'expr-2',
            sequence: 1,
            predicate_id: 'pred-2',
            child_expression_id: null
          }
        ] as ExpressionClause[]);

      const readPredicateNodesStub = sinon.stub(PredicateRepository.prototype, 'readPredicateNodes');
      readPredicateNodesStub.resolves([
        {
          predicate_id: 'pred-1',
          payload_count: 1,
          predicate_node: {
            type: 'predicate',
            feature_property_id: 70,
            blueprint_feature_type_property_id: 7,
            operator: 'GreaterThan',
            value: 5
          }
        },
        {
          predicate_id: 'pred-2',
          payload_count: 1,
          predicate_node: {
            type: 'predicate',
            feature_property_id: 80,
            blueprint_feature_type_property_id: 8,
            operator: 'Equals',
            value: true
          }
        }
      ] as ReadPredicateNodeRow[]);

      const result = await service.readExpressionTree('expr-1');

      expect(getExpressionsByIdsStub.firstCall.args).to.eql([['expr-1']]);
      expect(getExpressionsByIdsStub.secondCall.args).to.eql([['expr-2']]);
      expect(getExpressionClausesByExpressionIdsStub.firstCall.args).to.eql([['expr-1']]);
      expect(getExpressionClausesByExpressionIdsStub.secondCall.args).to.eql([['expr-2']]);
      expect(readPredicateNodesStub.callCount).to.equal(1);
      expect(readPredicateNodesStub.firstCall.args).to.eql([['pred-1', 'pred-2']]);
      expect(result).to.eql({
        type: 'expression',
        operator: 'OR',
        clauses: [
          {
            type: 'predicate',
            feature_property_id: 70,
            blueprint_feature_type_property_id: 7,
            operator: 'GreaterThan',
            value: 5
          },
          {
            type: 'expression',
            operator: 'AND',
            clauses: [
              {
                type: 'predicate',
                feature_property_id: 80,
                blueprint_feature_type_property_id: 8,
                operator: 'Equals',
                value: true
              }
            ]
          }
        ]
      });
    });

    it('throws when predicate payload integrity is invalid', async () => {
      const service = new ExpressionTreeService(getMockDBConnection());

      sinon
        .stub(ExpressionRepository.prototype, 'getExpressionsByIds')
        .resolves([{ expression_id: 'expr-1', operator: 'AND', expression_hash: 'expr-hash-1' } as Expression]);
      sinon.stub(ExpressionClauseRepository.prototype, 'getExpressionClausesByExpressionIds').resolves([
        {
          expression_clause_id: 'ec-1',
          expression_id: 'expr-1',
          sequence: 1,
          predicate_id: 'pred-1',
          child_expression_id: null
        }
      ] as ExpressionClause[]);
      sinon.stub(PredicateRepository.prototype, 'readPredicateNodes').resolves([
        {
          predicate_id: 'pred-1',
          payload_count: 2,
          predicate_node: null
        }
      ] as ReadPredicateNodeRow[]);

      try {
        await service.readExpressionTree('expr-1');
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiGeneralError);
      }
    });
  });

  describe('getExpressionFeatureProperties', () => {
    it('returns the feature properties the repository finds for the given expressions', async () => {
      const featureProperties: ExpressionFeatureProperty[] = [
        { expression_id: 'expr-1', feature_property_id: 1 },
        { expression_id: 'expr-2', feature_property_id: 2 }
      ];
      const getExpressionFeaturePropertiesStub = sinon
        .stub(ExpressionRepository.prototype, 'getExpressionFeatureProperties')
        .resolves(featureProperties);

      const service = new ExpressionTreeService(getMockDBConnection());
      const result = await service.getExpressionFeatureProperties(['expr-1', 'expr-2']);

      expect(result).to.eql(featureProperties);
      expect(getExpressionFeaturePropertiesStub.args).to.eql([[['expr-1', 'expr-2']]]);
    });
  });
});

describe('ExpressionTreeService expression preparation', () => {
  const p1GreaterThan7: ExpressionTreePredicate = {
    type: 'predicate',
    feature_property_id: 1,
    blueprint_feature_type_property_id: null,
    operator: 'GreaterThan',
    value: 7
  };
  const p1LessThan9: ExpressionTreePredicate = { ...p1GreaterThan7, operator: 'LessThan', value: 9 };
  const p2Equals5: ExpressionTreePredicate = {
    ...p1GreaterThan7,
    feature_property_id: 2,
    operator: 'Equals',
    value: 5
  };

  const createExpressionTree = (): ExpressionTree => ({
    type: 'expression',
    operator: 'AND',
    clauses: [
      { ...p1GreaterThan7 },
      { type: 'expression', operator: 'AND', clauses: [{ ...p2Equals5 }, { ...p1GreaterThan7 }] },
      { ...p1LessThan9 }
    ]
  });

  const preparedNumberPredicate = (
    predicate: ExpressionTreePredicate,
    value: number
  ): NormalizedExpressionTreePredicate => ({
    ...predicate,
    feature_property_type_id: 30,
    feature_property_type_name: FEATURE_PROPERTY_TYPE.NUMBER,
    internal_predicate: { type: 'number', operator: predicate.operator, value }
  });

  const captureRejection = async (promise: Promise<unknown>): Promise<unknown> => {
    let result: unknown;
    try {
      result = await promise;
    } catch (error) {
      return error;
    }
    return expect.fail(`Expected a rejection, but resolved with ${JSON.stringify(result)}`);
  };

  let getPropertyMetadataStub: sinon.SinonStub<
    [featurePropertyId: number, blueprintFeatureTypePropertyId: number | null],
    Promise<ExpressionPredicatePropertyMetadata>
  >;

  beforeEach(() => {
    getPropertyMetadataStub = sinon
      .stub(FeaturePropertyRepository.prototype, 'getExpressionPredicatePropertyMetadata')
      .callsFake(async (featurePropertyId, blueprintFeatureTypePropertyId) => ({
        feature_property_id: featurePropertyId,
        blueprint_feature_type_property_id: blueprintFeatureTypePropertyId,
        feature_property_type_id: 30,
        feature_property_type_name: FEATURE_PROPERTY_TYPE.NUMBER,
        display_name: `Property ${featurePropertyId}`
      }));
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('prepareExpressionTree', () => {
    it('flattens nested clauses, removes duplicates, groups bounds on one property and types every predicate', async () => {
      // Verifies: the expression is both normalized and optimized

      // Step 1: Prepare an expression with a nested AND, a repeated predicate and two bounds on one property
      const service = new ExpressionTreeService(getMockDBConnection());
      const result: NormalizedExpressionTree = await service.prepareExpressionTree(createExpressionTree());

      // Step 2: Verify the root holds only the other property's typed predicate and one group
      const groups = result.clauses.filter(
        (clause): clause is NormalizedExpressionTree => clause.type === 'expression'
      );
      const predicates = result.clauses.filter((clause) => clause.type === 'predicate');

      expect(result.type).to.equal('expression');
      expect(result.operator).to.equal('AND');
      expect(predicates).to.eql([preparedNumberPredicate(p2Equals5, 5)]);
      expect(groups).to.have.length(1);

      // Step 3: Verify the group holds each typed bound exactly once
      expect(groups[0].operator).to.equal('AND');
      expect(groups[0].clauses).to.have.deep.members([
        preparedNumberPredicate(p1GreaterThan7, 7),
        preparedNumberPredicate(p1LessThan9, 9)
      ]);
    });

    it('rejects an operator that is not valid for the property type', async () => {
      // Verifies: an invalid expression gives the validation error to the caller

      // Step 1: Prepare a text operator on a number property
      const service = new ExpressionTreeService(getMockDBConnection());
      const error = await captureRejection(
        service.prepareExpressionTree({
          type: 'expression',
          operator: 'AND',
          clauses: [{ ...p1GreaterThan7, operator: 'Like', value: '7' }]
        })
      );

      // Step 2: Verify the validation error
      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Predicate operator is not valid for property type');
    });

    it('passes on a property lookup error unchanged', async () => {
      // Verifies: a lookup error is not wrapped or replaced

      // Step 1: Make the property lookup fail
      const lookupError = new Error('Property lookup failed');
      getPropertyMetadataStub.rejects(lookupError);

      // Step 2: Prepare the expression
      const service = new ExpressionTreeService(getMockDBConnection());
      const error = await captureRejection(service.prepareExpressionTree(createExpressionTree()));

      // Step 3: Verify it is the same error object
      expect(error).to.equal(lookupError);
    });
  });

  describe('readPreparedExpressionTree', () => {
    it('reads the saved expression and prepares it the same way as a request expression', async () => {
      // Verifies: a saved expression and an equal request expression give the same prepared expression

      // Step 1: Stub the saved rows: a root AND holding two predicates and a nested AND
      const expressions: Expression[] = [
        { expression_id: 'expr-1', operator: 'AND', expression_hash: 'expr-hash-1' },
        { expression_id: 'expr-2', operator: 'AND', expression_hash: 'expr-hash-2' }
      ];
      const clause = (
        expression_id: string,
        sequence: number,
        target: Partial<Pick<ExpressionClause, 'predicate_id' | 'child_expression_id'>>
      ): ExpressionClause => ({
        expression_clause_id: `${expression_id}-clause-${sequence}`,
        expression_id,
        sequence,
        predicate_id: null,
        child_expression_id: null,
        ...target
      });
      const clauses: ExpressionClause[] = [
        clause('expr-1', 1, { predicate_id: 'pred-1' }),
        clause('expr-1', 2, { child_expression_id: 'expr-2' }),
        clause('expr-1', 3, { predicate_id: 'pred-3' }),
        clause('expr-2', 1, { predicate_id: 'pred-2' }),
        clause('expr-2', 2, { predicate_id: 'pred-1' })
      ];
      const predicateNodes: ReadPredicateNodeRow[] = [
        { predicate_id: 'pred-1', payload_count: 1, predicate_node: { ...p1GreaterThan7 } },
        { predicate_id: 'pred-2', payload_count: 1, predicate_node: { ...p2Equals5 } },
        { predicate_id: 'pred-3', payload_count: 1, predicate_node: { ...p1LessThan9 } }
      ];
      const getExpressionsByIdsStub = sinon
        .stub(ExpressionRepository.prototype, 'getExpressionsByIds')
        .callsFake(async (ids) => expressions.filter((row) => ids.includes(row.expression_id)));
      sinon
        .stub(ExpressionClauseRepository.prototype, 'getExpressionClausesByExpressionIds')
        .callsFake(async (ids) => clauses.filter((row) => ids.includes(row.expression_id)));
      sinon
        .stub(PredicateRepository.prototype, 'readPredicateNodes')
        .callsFake(async (ids) => predicateNodes.filter((row) => ids.includes(row.predicate_id)));

      // Step 2: Prepare the saved expression, and the same expression as a request sends it
      const service = new ExpressionTreeService(getMockDBConnection());
      const savedResult: NormalizedExpressionTree = await service.readPreparedExpressionTree('expr-1');
      const requestResult: NormalizedExpressionTree = await service.prepareExpressionTree(createExpressionTree());

      // Step 3: Verify the requested id was read and both results match
      expect(getExpressionsByIdsStub.firstCall.args).to.eql([['expr-1']]);
      expect(savedResult).to.eql(requestResult);
    });

    it('rejects an unknown expression id with the same error as reading the expression', async () => {
      // Verifies: the read error reaches the caller unchanged

      // Step 1: Stub the reads to find nothing
      sinon.stub(ExpressionRepository.prototype, 'getExpressionsByIds').resolves([]);
      sinon.stub(ExpressionClauseRepository.prototype, 'getExpressionClausesByExpressionIds').resolves([]);
      sinon.stub(PredicateRepository.prototype, 'readPredicateNodes').resolves([]);

      // Step 2: Read the unknown id with and without preparing it
      const service = new ExpressionTreeService(getMockDBConnection());
      const readError = await captureRejection(service.readExpressionTree('unknown'));
      const preparedError = await captureRejection(service.readPreparedExpressionTree('unknown'));

      // Step 3: Verify both give the same general error
      expect(readError).to.be.instanceOf(ApiGeneralError);
      expect(preparedError).to.be.instanceOf(ApiGeneralError);
      expect((preparedError as ApiGeneralError).message).to.equal((readError as ApiGeneralError).message);
      expect((preparedError as ApiGeneralError).errors).to.eql((readError as ApiGeneralError).errors);
    });
  });
});
