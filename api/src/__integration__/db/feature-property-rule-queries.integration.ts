// Integration test for the cost of saving and reading the rules of a calculated feature property.
//
// Rules are saved while a lock is held, so the number of queries must not grow with the number of rules.
//
// Everything runs in a transaction that is ROLLED BACK after each test.
//
// Run: make test-db
// Requires: make web (database must be running with seed data)

import { expect } from 'chai';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { FeaturePropertyRuleRequest } from '../../models/feature-property-rule';
import { FeaturePropertyRuleService } from '../../services/feature-property-rule-service';
import { allOf, predicate } from '../helpers/test-expression-helpers';
import { createAssignedFeatureProperty } from '../helpers/test-feature-property-helpers';

describe('Feature property rule queries (integration)', function () {
  this.timeout(30000);

  let connection: IDBConnection;

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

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

  it('runs the same number of queries for 50 rules as for 5, to save, replace and read', async () => {
    const service = new FeaturePropertyRuleService(connection);
    const conditionProperty = (await createAssignedFeatureProperty(connection, 'string', [])).featurePropertyId;
    const buildRules = (prefix: string, count: number): FeaturePropertyRuleRequest[] =>
      Array.from({ length: count }, (_, index) => ({
        value: `${prefix} value ${index}`,
        expression: allOf(predicate(conditionProperty, 'Equals', `${prefix} condition ${index}`))
      }));

    const countFor = async (prefix: string, count: number) => {
      const { featurePropertyId } = await createAssignedFeatureProperty(connection, 'string', []);
      await connection.sql(SQL`
        UPDATE feature_property SET calculated_value = true WHERE feature_property_id = ${featurePropertyId};
      `);
      const save = await countQueries(() =>
        service.replaceFeaturePropertyRules(featurePropertyId, buildRules(`${prefix} first`, count))
      );
      const replace = await countQueries(() =>
        service.replaceFeaturePropertyRules(featurePropertyId, buildRules(`${prefix} second`, count))
      );
      const read = await countQueries(() => service.getFeaturePropertyRules(featurePropertyId));
      expect(await service.getFeaturePropertyRules(featurePropertyId)).to.have.length(count);
      return { save, replace, read };
    };

    const few = await countFor('few', 5);
    const many = await countFor('many', 50);

    expect(many).to.eql(few);
  });
});
