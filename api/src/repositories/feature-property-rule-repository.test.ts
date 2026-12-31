import { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { ApiExecuteSQLError } from '../errors/api-error';
import { FeaturePropertyRulePayload } from '../models/feature-property-rule';
import { FeaturePropertyRuleRepository } from './feature-property-rule-repository';

const ruleRow = {
  feature_property_rule_id: '11111111-1111-4111-8111-111111111111',
  predicate_id: '22222222-2222-4222-8222-222222222222',
  expression_id: '33333333-3333-4333-8333-333333333333',
  expression_result: true,
  sort: 1
};

describe('FeaturePropertyRuleRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('lockFeaturePropertyRules', () => {
    it('takes one lock for all properties, held until the transaction ends', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 1));
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ sql: sqlStub }));

      await repository.lockFeaturePropertyRules();

      expect(sqlStub.callCount).to.equal(1);
      expect(sqlStub.firstCall.args[0].text).to.include("pg_advisory_xact_lock(hashtext('feature_property_rule'))");
    });
  });

  describe('getFeaturePropertyRules', () => {
    it('returns the active rules of the property, ordered by position', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([ruleRow], 1));
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.getFeaturePropertyRules(7);

      expect(result).to.eql([ruleRow]);
      const { sql, bindings } = knexStub.firstCall.args[0].toSQL();
      expect(bindings).to.eql([7]);
      expect(sql).to.include('"fpr"."record_end_date" is null');
      expect(sql).to.include('order by "fpr"."sort" asc');
      // A rule whose predicate was ended must reach the reader, which then fails on it.
      expect(sql).to.not.include('"p"."record_end_date"');
    });
  });

  describe('findFeaturePropertyIdsWithRules', () => {
    it('returns the given properties that have rules', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([{ feature_property_id: 2 }], 1));
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.findFeaturePropertyIdsWithRules([1, 2]);

      expect(result).to.eql([{ feature_property_id: 2 }]);
      expect(knexStub.firstCall.args[0].toSQL().bindings).to.eql([1, 2]);
    });

    it('returns an empty list without querying when no ids are provided', async () => {
      const knexStub = sinon.stub();
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ knex: knexStub }));

      expect(await repository.findFeaturePropertyIdsWithRules([])).to.eql([]);
      expect(knexStub.callCount).to.equal(0);
    });
  });

  describe('findFeaturePropertyIdsWithRulesUsing', () => {
    it('returns the other properties whose rules use the property, with one query', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([{ feature_property_id: 3 }], 1));
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ knex: knexStub }));

      const result = await repository.findFeaturePropertyIdsWithRulesUsing(7);

      expect(result).to.eql([{ feature_property_id: 3 }]);
      expect(knexStub.callCount).to.equal(1);
      // Once to leave the property's own rules out, once to find it among the used properties.
      expect(knexStub.firstCall.args[0].toSQL().bindings).to.eql([7, 7]);
    });
  });

  describe('deleteFeaturePropertyRules', () => {
    it('ends the active rules and accepts a property that has none', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([], 0));
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ knex: knexStub }));

      await repository.deleteFeaturePropertyRules(7);

      const { sql, bindings } = knexStub.firstCall.args[0].toSQL();
      expect(sql).to.match(/^update "feature_property_rule" set "record_end_date" = CURRENT_TIMESTAMP/);
      expect(sql).to.include('"record_end_date" is null');
      expect(bindings).to.eql([7]);
    });
  });

  describe('insertFeaturePropertyRules', () => {
    const payload = (sort: number): FeaturePropertyRulePayload => ({
      predicate_id: ruleRow.predicate_id,
      expression_id: ruleRow.expression_id,
      expression_result: true,
      sort
    });

    it('inserts all rules with one query', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([], 2));
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ knex: knexStub }));

      await repository.insertFeaturePropertyRules([payload(1), payload(2)]);

      expect(knexStub.callCount).to.equal(1);
    });

    it('throws when not every rule was inserted', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([], 1));
      const repository = new FeaturePropertyRuleRepository(getMockDBConnection({ knex: knexStub }));

      try {
        await repository.insertFeaturePropertyRules([payload(1), payload(2)]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiExecuteSQLError);
      }
    });
  });
});
