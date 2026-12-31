// Integration test for finding the feature properties an expression uses, against a real database.
//
// Verifies the SQL that unit tests cannot: properties are found at every level of a stored expression, each is
// returned once per expression, and each is returned against the expression id that was passed in, including when
// two expressions share a nested one.
//
// Uses a transaction that is ROLLED BACK after each test.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ExpressionTree } from '../../models/expression-tree';
import { ExpressionTreeService } from '../../services/expression-tree-service';
import { allOf, anyOf, predicate } from '../helpers/test-expression-helpers';
import { createAssignedFeatureProperty } from '../helpers/test-feature-property-helpers';

describe('Expression feature properties (integration)', function () {
  this.timeout(20000);

  let connection: IDBConnection;
  let service: ExpressionTreeService;
  let propertyA: number;
  let propertyB: number;
  let propertyC: number;
  let propertyD: number;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
    service = new ExpressionTreeService(connection);

    propertyA = await createProperty();
    propertyB = await createProperty();
    propertyC = await createProperty();
    propertyD = await createProperty();
  });

  afterEach(async () => {
    await connection.rollback();
    await connection.release();
  });

  async function createProperty(): Promise<number> {
    const { featurePropertyId } = await createAssignedFeatureProperty(connection, 'string', ['survey']);
    return featurePropertyId;
  }

  async function saveExpression(tree: ExpressionTree): Promise<string> {
    const { expression_id } = await service.writeExpressionTree(tree);
    return expression_id;
  }

  /**
   * Read what one stored expression directly holds: the properties of its own predicates, and its nested expressions.
   */
  async function getStoredClauses(
    expressionId: string
  ): Promise<{ featurePropertyIds: number[]; childExpressionIds: string[] }> {
    const { rows } = await connection.sql(SQL`
      SELECT p.feature_property_id, ec.child_expression_id
      FROM expression_clause ec
      LEFT JOIN predicate p ON p.predicate_id = ec.predicate_id
      WHERE ec.expression_id = ${expressionId}
        AND ec.record_end_date IS NULL;
    `);

    return {
      featurePropertyIds: rows.filter((row) => !row.child_expression_id).map((row) => row.feature_property_id),
      childExpressionIds: rows.filter((row) => row.child_expression_id).map((row) => row.child_expression_id)
    };
  }

  it('returns every property of a simple and of a nested expression against the root id', async () => {
    const simpleId = await saveExpression(allOf(predicate(propertyA, 'Equals', 'a')));
    const nestedId = await saveExpression(
      allOf(
        predicate(propertyA, 'Equals', 'a'),
        anyOf(
          predicate(propertyB, 'Equals', 'b'),
          allOf(predicate(propertyC, 'Equals', 'c'), predicate(propertyD, 'Equals', 'd'))
        )
      )
    );

    // The saved trees keep the levels this test relies on.
    const simple = await getStoredClauses(simpleId);
    expect(simple).to.eql({ featurePropertyIds: [propertyA], childExpressionIds: [] });
    const root = await getStoredClauses(nestedId);
    expect(root.featurePropertyIds).to.eql([propertyA]);
    expect(root.childExpressionIds).to.have.length(1);
    const middle = await getStoredClauses(root.childExpressionIds[0]);
    expect(middle.featurePropertyIds).to.eql([propertyB]);
    expect(middle.childExpressionIds).to.have.length(1);
    const deepest = await getStoredClauses(middle.childExpressionIds[0]);
    expect(deepest.featurePropertyIds).to.have.members([propertyC, propertyD]);
    expect(deepest.childExpressionIds).to.eql([]);

    const simpleResult = await service.getExpressionFeatureProperties([simpleId]);
    const nestedResult = await service.getExpressionFeatureProperties([nestedId]);

    expect(simpleResult).to.eql([{ expression_id: simpleId, feature_property_id: propertyA }]);
    expect(nestedResult).to.have.deep.members([
      { expression_id: nestedId, feature_property_id: propertyA },
      { expression_id: nestedId, feature_property_id: propertyB },
      { expression_id: nestedId, feature_property_id: propertyC },
      { expression_id: nestedId, feature_property_id: propertyD }
    ]);
  });

  it('returns a property once when the expression uses it several times at different levels', async () => {
    const expressionId = await saveExpression(
      allOf(
        predicate(propertyA, 'Equals', 'x'),
        anyOf(predicate(propertyA, 'StartsWith', 'y'), predicate(propertyB, 'Equals', 'z'))
      )
    );

    // Property A really is stored at both levels.
    const root = await getStoredClauses(expressionId);
    expect(root.featurePropertyIds).to.eql([propertyA]);
    expect(root.childExpressionIds).to.have.length(1);
    const nested = await getStoredClauses(root.childExpressionIds[0]);
    expect(nested.featurePropertyIds).to.have.members([propertyA, propertyB]);

    const result = await service.getExpressionFeatureProperties([expressionId]);

    expect(result).to.have.deep.members([
      { expression_id: expressionId, feature_property_id: propertyA },
      { expression_id: expressionId, feature_property_id: propertyB }
    ]);
  });

  it('returns each property against the id passed in when expressions share a nested one', async () => {
    const shared = anyOf(predicate(propertyB, 'Equals', 'b'), predicate(propertyC, 'Equals', 'c'));
    const firstId = await saveExpression(allOf(predicate(propertyA, 'Equals', 'a'), shared));
    const secondId = await saveExpression(allOf(predicate(propertyD, 'Equals', 'd'), shared));

    // Both roots point at the same stored nested expression.
    const first = await getStoredClauses(firstId);
    const second = await getStoredClauses(secondId);
    expect(first.featurePropertyIds).to.eql([propertyA]);
    expect(second.featurePropertyIds).to.eql([propertyD]);
    expect(first.childExpressionIds).to.have.length(1);
    expect(second.childExpressionIds).to.eql(first.childExpressionIds);
    const nested = await getStoredClauses(first.childExpressionIds[0]);
    expect(nested.featurePropertyIds).to.have.members([propertyB, propertyC]);

    // The first id is passed twice, which adds no rows.
    const result = await service.getExpressionFeatureProperties([firstId, secondId, firstId]);

    // Exact rows, so none carries the nested expression's id.
    expect(result).to.have.deep.members([
      { expression_id: firstId, feature_property_id: propertyA },
      { expression_id: firstId, feature_property_id: propertyB },
      { expression_id: firstId, feature_property_id: propertyC },
      { expression_id: secondId, feature_property_id: propertyD },
      { expression_id: secondId, feature_property_id: propertyB },
      { expression_id: secondId, feature_property_id: propertyC }
    ]);
  });

  it('returns an empty list for no ids', async () => {
    const result = await service.getExpressionFeatureProperties([]);

    expect(result).to.eql([]);
  });
});
