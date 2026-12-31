import { expect } from 'chai';
import { beforeEach, describe } from 'mocha';
import sinon from 'sinon';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiValidationError } from '../errors/api-error';
import { PredicateOperator } from '../models/expression-predicate';
import { ExpressionTree, ExpressionTreePredicate } from '../models/expression-tree';
import { ExpressionPredicatePropertyMetadata, FEATURE_PROPERTY_TYPE } from '../models/feature-property';
import { FeaturePropertyRepository } from '../repositories/feature-property-repository';
import { ExpressionTreeNormalizationService } from './expression-tree-normalization-service';
import { TaxonomyService } from './taxonomy-service';

const metadata = (
  feature_property_type_name: ExpressionPredicatePropertyMetadata['feature_property_type_name'],
  overrides?: Partial<ExpressionPredicatePropertyMetadata>
): ExpressionPredicatePropertyMetadata => ({
  feature_property_id: 10,
  blueprint_feature_type_property_id: 20,
  feature_property_type_id: 30,
  feature_property_type_name,
  display_name: 'Species',
  ...overrides
});

/** Match every lookup value with the taxa given. */
const stubTaxonLookup = (...taxonIds: number[]) =>
  sinon
    .stub(TaxonomyService.prototype, 'findTaxonLookupMatches')
    .callsFake(async ({ itis_tsns, itis_scientific_names }) =>
      taxonIds.flatMap((taxon_id) => [
        ...itis_tsns.map((tsn) => ({ taxon_id, lookup_itis_tsn: tsn, lookup_itis_scientific_name: null })),
        ...itis_scientific_names.map((name) => ({ taxon_id, lookup_itis_tsn: null, lookup_itis_scientific_name: name }))
      ])
    );

describe('ExpressionTreeNormalizationService', () => {
  let currentMetadata: ExpressionPredicatePropertyMetadata;
  let getPropertyMetadata: sinon.SinonStub;

  beforeEach(() => {
    currentMetadata = metadata(FEATURE_PROPERTY_TYPE.STRING);
    getPropertyMetadata = sinon
      .stub(FeaturePropertyRepository.prototype, 'getExpressionPredicatePropertyMetadata')
      .callsFake(async () => currentMetadata);
  });

  afterEach(() => {
    sinon.restore();
  });

  const normalizeOne = async (
    propertyType: ExpressionPredicatePropertyMetadata['feature_property_type_name'],
    operator: PredicateOperator,
    value?: unknown
  ) => {
    currentMetadata = metadata(propertyType);

    const expressionTreeNormalizationService = new ExpressionTreeNormalizationService(getMockDBConnection());
    const tree: ExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 10,
          blueprint_feature_type_property_id: 20,
          operator,
          ...(value !== undefined ? { value } : {})
        }
      ]
    };

    return expressionTreeNormalizationService.normalize(tree);
  };

  it('flattens and orders associative expressions without removing duplicates', async () => {
    const expressionTreeNormalizationService = new ExpressionTreeNormalizationService(getMockDBConnection());
    const result = await expressionTreeNormalizationService.normalize({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 15,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 'second'
        },
        {
          type: 'expression',
          operator: 'AND',
          clauses: [
            {
              type: 'predicate',
              feature_property_id: 14,
              blueprint_feature_type_property_id: null,
              operator: 'Equals',
              value: 'first'
            },
            {
              type: 'predicate',
              feature_property_id: 14,
              blueprint_feature_type_property_id: null,
              operator: 'Equals',
              value: 'first'
            }
          ]
        }
      ]
    });

    expect(result.clauses.map((clause) => clause.type === 'predicate' && clause.feature_property_id)).to.eql([
      14, 14, 15
    ]);
  });

  it('preserves expressions separated by a different logical operator', async () => {
    const expressionTreeNormalizationService = new ExpressionTreeNormalizationService(getMockDBConnection());
    const result = await expressionTreeNormalizationService.normalize({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'expression',
          operator: 'OR',
          clauses: [
            {
              type: 'predicate',
              feature_property_id: 14,
              blueprint_feature_type_property_id: null,
              operator: 'Equals',
              value: 'first'
            }
          ]
        }
      ]
    });

    expect(result.clauses[0]).to.include({ type: 'expression', operator: 'OR' });
  });

  it('resolves repeated property metadata once per normalization call', async () => {
    const expressionTreeNormalizationService = new ExpressionTreeNormalizationService(getMockDBConnection());
    await expressionTreeNormalizationService.normalize({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 10,
          blueprint_feature_type_property_id: 20,
          operator: 'Equals',
          value: 'first'
        },
        {
          type: 'predicate',
          feature_property_id: 10,
          blueprint_feature_type_property_id: 20,
          operator: 'Equals',
          value: 'second'
        }
      ]
    });

    expect(getPropertyMetadata).to.have.been.calledOnceWithExactly(10, 20);
  });

  it('normalizes a taxon DescendsFrom predicate', async () => {
    stubTaxonLookup(456);

    const result = await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'DescendsFrom', 180703);
    const predicate = result.clauses[0];

    expect(predicate).to.include({
      type: 'predicate',
      feature_property_type_id: 30,
      feature_property_type_name: 'taxon'
    });
    expect(predicate.type === 'predicate' && predicate.internal_predicate).to.eql({
      type: 'taxon',
      operator: 'DescendsFrom',
      value: 456
    });
  });

  it('resolves a numeric taxon TSN to an internal taxon_id', async () => {
    const taxonStub = stubTaxonLookup(456);

    const result = await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'Equals', 180703);
    const predicate = result.clauses[0];

    // The client value is an ITIS TSN; the lookup resolves it to the internal taxon_id.
    expect(taxonStub).to.have.been.calledOnceWith({ itis_tsns: [180703], itis_scientific_names: [] });
    expect(predicate.type === 'predicate' && predicate.internal_predicate).to.eql({
      type: 'taxon',
      operator: 'Equals',
      value: 456
    });
  });

  it('resolves a taxon scientific-name string to a taxon_id', async () => {
    const taxonStub = stubTaxonLookup(7);

    const result = await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'DescendsFrom', 'Cervidae');
    const predicate = result.clauses[0];

    expect(taxonStub).to.have.been.calledOnceWith({ itis_tsns: [], itis_scientific_names: ['Cervidae'] });
    expect(predicate.type === 'predicate' && predicate.internal_predicate).to.eql({
      type: 'taxon',
      operator: 'DescendsFrom',
      value: 7
    });
  });

  it('resolves a numeric-string taxon TSN to an internal taxon_id', async () => {
    const taxonStub = stubTaxonLookup(456);

    const result = await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'Equals', '180703');
    const predicate = result.clauses[0];

    expect(taxonStub).to.have.been.calledOnceWith({ itis_tsns: [180703], itis_scientific_names: [] });
    expect(predicate.type === 'predicate' && predicate.internal_predicate).to.eql({
      type: 'taxon',
      operator: 'Equals',
      value: 456
    });
  });

  it('rejects an out-of-range numeric-string taxon TSN', async () => {
    stubTaxonLookup();

    try {
      await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'Equals', '2147483648');
      expect.fail();
    } catch (error) {
      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Predicate value must be a valid ITIS TSN');
    }
  });

  it('rejects an ambiguous taxon value', async () => {
    stubTaxonLookup(7, 8);

    try {
      await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'DescendsFrom', 'Cervidae');
      expect.fail();
    } catch (error) {
      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Taxon value matched multiple taxa');
    }
  });

  it('resolves a taxon value for every taxon operator', async () => {
    stubTaxonLookup(7);

    for (const operator of ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom'] as const) {
      const result = await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, operator, 180703);
      const predicate = result.clauses[0];

      expect(predicate.type === 'predicate' && predicate.internal_predicate).to.eql({
        type: 'taxon',
        operator,
        value: 7
      });
    }
  });

  it('rejects a TSN that does not exist locally without fetching it from ITIS', async () => {
    const taxonStub = stubTaxonLookup();
    const ensureStub = sinon.stub(TaxonomyService.prototype, 'ensureTaxonHierarchyByTsnIds').resolves();

    try {
      await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'Equals', 999999);
      expect.fail();
    } catch (error) {
      expect(taxonStub).to.have.been.calledOnceWith({ itis_tsns: [999999], itis_scientific_names: [] });
      expect(ensureStub).to.not.have.been.called;
      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Taxon not found');
    }
  });

  it('rejects a scientific-name taxon value that resolves to no local taxon', async () => {
    const taxonStub = stubTaxonLookup();
    const ensureStub = sinon.stub(TaxonomyService.prototype, 'ensureTaxonHierarchyByTsnIds').resolves();

    try {
      await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'Equals', 'Notarealtaxon');
      expect.fail();
    } catch (error) {
      expect(taxonStub).to.have.been.calledOnceWith({ itis_tsns: [], itis_scientific_names: ['Notarealtaxon'] });
      expect(ensureStub).to.not.have.been.called;
      expect(error).to.be.instanceOf(ApiValidationError);
      expect((error as ApiValidationError).message).to.equal('Taxon not found');
    }
  });

  it('rejects an operator that is invalid for the property type', async () => {
    try {
      await normalizeOne(FEATURE_PROPERTY_TYPE.TAXON, 'After', 123);
      expect.fail();
    } catch (error) {
      expect(error).to.be.instanceOf(ApiValidationError);
    }
  });

  it('normalizes datetime date, time, and datetime scalar literals', async () => {
    const date = await normalizeOne(FEATURE_PROPERTY_TYPE.DATETIME, 'After', '2020-01-01');
    const time = await normalizeOne(FEATURE_PROPERTY_TYPE.DATETIME, 'After', '14:30:00-07:00');
    const dateTime = await normalizeOne(FEATURE_PROPERTY_TYPE.DATETIME, 'After', '2020-01-01T14:30:00-07:00');

    expect(date.clauses[0].type === 'predicate' && date.clauses[0].internal_predicate).to.deep.include({
      type: 'timestamp',
      operator: 'After',
      value: { date_value: '2020-01-01', time_value: null }
    });
    expect(time.clauses[0].type === 'predicate' && time.clauses[0].internal_predicate).to.deep.include({
      type: 'timestamp',
      operator: 'After',
      value: { date_value: null, time_value: '14:30:00-07:00' }
    });
    expect(dateTime.clauses[0].type === 'predicate' && dateTime.clauses[0].internal_predicate).to.deep.include({
      type: 'timestamp',
      operator: 'After',
      value: { date_value: '2020-01-01', time_value: '14:30:00-07:00' }
    });
  });

  it('enforces OnDate and OnTime literal kind rules', async () => {
    await normalizeOne(FEATURE_PROPERTY_TYPE.DATETIME, 'OnDate', '2020-01-01');
    await normalizeOne(FEATURE_PROPERTY_TYPE.DATETIME, 'OnTime', '14:30:00-07:00');

    for (const [operator, value] of [
      ['OnDate', '2020-01-01T14:30:00-07:00'],
      ['OnTime', '2020-01-01']
    ] as const) {
      try {
        await normalizeOne(FEATURE_PROPERTY_TYPE.DATETIME, operator, value);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
      }
    }
  });

  it('validates value shape and Exists semantics', async () => {
    await normalizeOne(FEATURE_PROPERTY_TYPE.STRING, 'Contains', 'wolf');
    await normalizeOne(FEATURE_PROPERTY_TYPE.BOOLEAN, 'Equals', true);
    await normalizeOne(FEATURE_PROPERTY_TYPE.CODE, 'Equals', 42);
    await normalizeOne(FEATURE_PROPERTY_TYPE.SPATIAL, 'Within', { type: 'Point', coordinates: [0, 0] });
    await normalizeOne(FEATURE_PROPERTY_TYPE.NUMBER, 'Exists');

    for (const [type, operator, value] of [
      [FEATURE_PROPERTY_TYPE.STRING, 'Contains', 42],
      [FEATURE_PROPERTY_TYPE.BOOLEAN, 'NotEquals', true],
      [FEATURE_PROPERTY_TYPE.DATETIME, 'Before', undefined],
      [FEATURE_PROPERTY_TYPE.NUMBER, 'Exists', 1]
    ] as const) {
      try {
        await normalizeOne(type, operator, value);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
      }
    }
  });

  it('preserves nullable blueprint_feature_type_property_id and resolves property metadata', async () => {
    const expressionTreeNormalizationService = new ExpressionTreeNormalizationService(getMockDBConnection());

    const result = await expressionTreeNormalizationService.normalize({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 10,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 'wolf'
        }
      ]
    });

    expect(result.clauses[0]).to.include({
      type: 'predicate',
      blueprint_feature_type_property_id: null,
      feature_property_type_id: 30,
      feature_property_type_name: 'string'
    });
  });

  describe('normalizeExpressions', () => {
    const taxonPredicate = (value: unknown): ExpressionTreePredicate => ({
      type: 'predicate',
      feature_property_id: 10,
      blueprint_feature_type_property_id: null,
      operator: 'Equals',
      value
    });

    it('looks up each distinct property once and all the taxa with one query', async () => {
      // Verifies: the lookups are shared between trees, and each tree still gets its own taxon

      // Step 1: Resolve two taxa
      currentMetadata = metadata(FEATURE_PROPERTY_TYPE.TAXON);
      const taxonLookup = sinon.stub(TaxonomyService.prototype, 'findTaxonLookupMatches').resolves([
        { taxon_id: 2, lookup_itis_tsn: null, lookup_itis_scientific_name: 'Cervidae' },
        { taxon_id: 1, lookup_itis_tsn: 180703, lookup_itis_scientific_name: null }
      ]);

      // Step 2: Normalize trees that repeat them, as a number, as text and with spaces
      const service = new ExpressionTreeNormalizationService(getMockDBConnection());
      const result = await service.normalizeExpressions(
        [180703, ' 180703 ', 'Cervidae', ' Cervidae'].map((value) => ({
          type: 'expression',
          operator: 'AND',
          clauses: [taxonPredicate(value)]
        }))
      );

      // Step 3: Verify one lookup each, and each tree with its own taxon
      expect(getPropertyMetadata).to.have.been.calledOnceWithExactly(10, null);
      expect(taxonLookup.args).to.eql([[{ itis_tsns: [180703], itis_scientific_names: ['Cervidae'] }]]);
      expect(result.map(({ clauses: [clause] }) => clause.type === 'predicate' && clause.internal_predicate)).to.eql(
        [1, 1, 2, 2].map((value) => ({ type: 'taxon', operator: 'Equals', value }))
      );
    });

    it('names the predicate whose taxon was not found', async () => {
      // Verifies: a shared lookup still gives each predicate its own error

      // Step 1: Resolve only the first of two taxa
      currentMetadata = metadata(FEATURE_PROPERTY_TYPE.TAXON);
      sinon
        .stub(TaxonomyService.prototype, 'findTaxonLookupMatches')
        .resolves([{ taxon_id: 1, lookup_itis_tsn: 180703, lookup_itis_scientific_name: null }]);
      const service = new ExpressionTreeNormalizationService(getMockDBConnection());

      // Step 2: Normalize a tree for each
      try {
        await service.normalizeExpressions(
          [180703, 'Cervidae'].map((value) => ({
            type: 'expression',
            operator: 'AND',
            clauses: [taxonPredicate(value)]
          }))
        );
        expect.fail();
      } catch (error) {
        // Step 3: Verify the error is for the second one
        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal('Taxon not found');
        expect((error as ApiValidationError).errors?.[1]).to.eql({
          predicate: taxonPredicate('Cervidae'),
          matches: 0
        });
      }
    });

    it('rejects an invalid value before looking up any taxon', async () => {
      // Verifies: a value that is wrong in itself is reported ahead of a taxon that is not found

      const taxonLookup = stubTaxonLookup();
      currentMetadata = metadata(FEATURE_PROPERTY_TYPE.TAXON);
      const service = new ExpressionTreeNormalizationService(getMockDBConnection());

      try {
        await service.normalizeExpressions([
          { type: 'expression', operator: 'AND', clauses: [taxonPredicate('Notarealtaxon')] },
          { type: 'expression', operator: 'AND', clauses: [taxonPredicate(-1)] }
        ]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
        expect((error as ApiValidationError).message).to.equal('Predicate value must be a valid ITIS TSN');
        expect(taxonLookup).to.not.have.been.called;
      }
    });
  });

  it('rejects a number that is not finite', async () => {
    // Verifies: JSON such as 1e999 parses to Infinity, which would be stored and then read back as text
    for (const value of [JSON.parse('1e999'), JSON.parse('-1e999'), NaN]) {
      try {
        await normalizeOne(FEATURE_PROPERTY_TYPE.NUMBER, 'Equals', value);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
      }
    }
  });

  describe('normalizePredicates', () => {
    it('validates each predicate as in an expression, with one property lookup', async () => {
      // Verifies: predicates outside an expression get the same types and the same checks

      // Step 1: Normalize two valid predicates on one property
      const service = new ExpressionTreeNormalizationService(getMockDBConnection());
      const predicate: ExpressionTreePredicate = {
        type: 'predicate',
        feature_property_id: 10,
        blueprint_feature_type_property_id: null,
        operator: 'Equals',
        value: 'wolf'
      };
      const result = await service.normalizePredicates([predicate, { ...predicate, value: 'elk' }]);

      // Step 2: Verify the typed values, in input order, and the single lookup
      expect(result.map((normalized) => normalized.internal_predicate)).to.eql([
        { type: 'string', operator: 'Equals', value: 'wolf' },
        { type: 'string', operator: 'Equals', value: 'elk' }
      ]);
      expect(getPropertyMetadata).to.have.been.calledOnceWithExactly(10, null);

      // Step 3: Verify a value that does not fit the property type is rejected
      try {
        await service.normalizePredicates([predicate, { ...predicate, value: 7 }]);
        expect.fail();
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
      }
    });
  });
});
