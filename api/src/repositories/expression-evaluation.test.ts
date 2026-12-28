import { expect } from 'chai';
import { Knex } from 'knex';
import Sinon from 'sinon';
import { getKnex } from '../database/db';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { optimizeExpression } from '../utils/expression-optimization';
import { parseTimestamp } from '../utils/timestamp';
import {
  applySearchFeatureFilters,
  buildBroadFeatureTypeCountSubquery,
  buildBroadFeatureTypeSubquery,
  buildExpressionTreeCountFeatureIdsSubquery,
  buildExpressionTreeFeatureIdsSubquery,
  buildSearchFeatureIdsSubquery,
  buildUnfilteredExpressionTreeFeatureIdsSubquery,
  buildUrnExpressionTreeFeatureIdsSubquery,
  buildUrnFeatureTypeSubquery
} from './expression-evaluation';
import { applyTaxonExpressionOperator } from './expression-predicate-sql';
import { buildSubmissionUploadFeatureIdsSubquery } from './submission-upload-feature-search';

const normalizedPredicate = (
  feature_property_id: number,
  blueprint_feature_type_property_id: number | null,
  internal_predicate: any
) => ({
  type: 'predicate' as const,
  feature_property_id,
  blueprint_feature_type_property_id,
  operator: internal_predicate.operator,
  ...(internal_predicate.value !== undefined ? { value: internal_predicate.value } : {}),
  feature_property_type_id: internal_predicate.type === 'number' ? 2 : 1,
  feature_property_type_name: internal_predicate.type === 'geometry' ? 'spatial' : internal_predicate.type,
  internal_predicate
});

const timestampPredicateSql = (operator: string, value?: string): string => {
  const parsedTimestamp = value === undefined ? undefined : parseTimestamp(value) ?? undefined;
  const expressionTree: NormalizedExpressionTree = {
    type: 'expression',
    operator: 'AND',
    clauses: [
      {
        ...normalizedPredicate(52, null, {
          type: 'timestamp',
          operator,
          ...(parsedTimestamp !== undefined ? { value: parsedTimestamp } : {})
        })
      }
    ]
  };

  return buildExpressionTreeFeatureIdsSubquery('species_observation', expressionTree, null).toString();
};

/**
 * Build a bare candidate query for the search filters to constrain.
 *
 * @return {*}  {Knex.QueryBuilder}
 */
const candidateQuery = (): Knex.QueryBuilder => getKnex()('candidates as c').select('c.submission_feature_id');

describe('expression-evaluation', () => {
  afterEach(() => {
    Sinon.restore();
  });

  describe('published and upload-review evidence boundaries', () => {
    const equality = (value: string) => normalizedPredicate(46, null, { type: 'string', operator: 'Equals', value });
    const multiValue: NormalizedExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [equality('elk'), equality('deer')]
    };
    const expressions: NormalizedExpressionTree[] = [
      { type: 'expression', operator: 'OR', clauses: [equality('elk'), equality('deer')] },
      multiValue,
      {
        type: 'expression',
        operator: 'AND',
        clauses: [
          multiValue,
          {
            type: 'expression',
            operator: 'OR',
            clauses: [
              normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 }),
              equality('moose')
            ]
          }
        ]
      }
    ];
    for (const [index, expression] of expressions.entries()) {
      it(`keeps visibility and relationships separate for expression shape ${index + 1}`, () => {
        const published = buildExpressionTreeFeatureIdsSubquery('survey', expression, null).toString();
        const upload = buildSubmissionUploadFeatureIdsSubquery(
          1,
          '00000000-0000-0000-0000-000000000001',
          expression
        ).toString();
        expect(published).to.include('submission_feature_closure');
        expect(published).to.include('anchor_sf.successor_submission_feature_id IS NULL');
        expect(published).to.include('anchor_sf.record_end_date IS NULL OR now() < anchor_sf.record_end_date');
        expect(published).to.include('(SELECT feature_ids FROM active_security_coverage)');
        expect(published).not.to.include('submission_feature_security');
        expect(published).not.to.include('upload_evidence');
        expect(upload).to.include('"upload_evidence" as materialized');
        expect(upload).to.include('"upload_ancestors"');
        expect(upload).to.include('"upload_descendants"');
        expect(upload).not.to.include('submission_feature_closure');
        expect(upload).not.to.include('submission_feature_security');
        expect(upload).not.to.include('active_security_coverage');
        if (index > 0) {
          expect(upload).to.include('count(DISTINCT upload_grouped_evidence.matched_value) = 2');
        }
      });
    }
  });

  describe('buildExpressionTreeFeatureIdsSubquery', () => {
    it('should build typed property SQL that matches shared properties through their Blueprint assignments', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(47, null, {
              type: 'number',
              operator: 'GreaterThan',
              value: 5
            })
          },
          {
            ...normalizedPredicate(46, null, {
              type: 'string',
              operator: 'Contains',
              value: 'wetland'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, null).toString();

      expect(sql).to.include('submission_feature_property_number');
      expect(sql).to.include('submission_feature_property_string');
      expect(sql).to.include('from "blueprint_feature_type_property" as "bftp"');
      expect(sql).to.include('"bftp"."feature_property_id"');
      expect(sql).to.include('"anchor_ft"."name" = \'survey\'');
      expect(sql).to.not.include(' union ');
      expect(sql).to.not.include(' intersect ');
      expect(sql.match(/\) IS TRUE/g)).to.have.length.greaterThan(1);
      expect(sql).to.include('feature_property_id');
    });

    it('should check uncorrelated typed evidence availability before scanning anchors', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 })]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('species_observation', expressionTree, null).toString();
      const guardPosition = sql.indexOf('evidence_available_self');

      expect(guardPosition).to.be.greaterThan(-1);
      expect(guardPosition).to.be.lessThan(sql.indexOf('closure_forward'));
      expect(sql).to.match(
        /evidence_available_self\.target_submission_feature_id = p\.submission_feature_id\s+limit 1\s+\) IS TRUE/i
      );
    });

    it('should apply indexed ordering and pagination to the anchor scan', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 })]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, null, {
        sort: 'create_date',
        order: 'desc',
        limit: 10,
        boundary: {
          direction: 'next',
          submission_feature_id: 20,
          create_date: '2026-09-01T12:00:00Z'
        }
      }).toString();

      expect(sql).to.include('("anchor_sf"."create_date", "anchor_sf"."submission_feature_id") <');
      expect(sql).to.include(
        'order by "anchor_sf"."create_date" desc, "anchor_sf"."submission_feature_id" desc limit 10'
      );
      expect(sql).to.not.include('offset');
    });

    it('should reverse the indexed traversal for a previous-page date cursor', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 })]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, null, {
        sort: 'create_date',
        order: 'desc',
        limit: 10,
        boundary: {
          direction: 'previous',
          submission_feature_id: 20,
          create_date: '2026-09-01T12:00:00Z'
        }
      }).toString();

      expect(sql).to.include('("anchor_sf"."create_date", "anchor_sf"."submission_feature_id") >');
      expect(sql).to.include(
        'order by "anchor_sf"."create_date" asc, "anchor_sf"."submission_feature_id" asc limit 10'
      );
      expect(sql).to.not.include('offset');
    });

    it('should apply anonymous security filtering to predicate evidence', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(10, null, {
              type: 'number',
              operator: 'Exists'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, null).toString();

      expect(sql).to.include('p.submission_feature_id');
    });

    it('should apply authenticated security filtering to predicate evidence', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(10, null, {
              type: 'number',
              operator: 'Exists'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, 42).toString();

      expect(sql).to.include('p.submission_feature_id');
      expect(sql).to.include('rb_contains');
      expect(sql).to.include('team_security_scope');
      expect(sql).to.include('42');
    });

    it('should also apply security filtering to projected target features (defense in depth)', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(10, null, {
              type: 'number',
              operator: 'Exists'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, 42).toString();

      expect(sql).to.include('"anchor_sf"."submission_feature_id"');
      expect(sql).to.include('anchor_sf.submission_feature_id');
      expect(sql.match(/rb_contains/g)).to.have.length.greaterThan(1);
    });

    it('should narrow predicate evidence by blueprint_feature_type_property_id when provided', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(46, 123, {
              type: 'string',
              operator: 'Contains',
              value: 'wetland'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, null).toString();

      expect(sql).to.include('"bftp"."feature_property_id" = 46');
      expect(sql).to.include('"bftp"."blueprint_feature_type_property_id" = 123');
    });

    it('should project related predicate evidence to anchor feature ids through closure probes', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(99, null, {
              type: 'taxon',
              operator: 'Equals',
              value: 456
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('telemetry', expressionTree, null).toString();

      expect(sql).to.include('submission_feature_property_taxon');
      expect(sql).to.include('from "submission_feature" as "anchor_sf"');
      expect(sql).to.include('"anchor_ft"."name" = \'telemetry\'');
      expect(sql).to.include('submission_feature_closure" as "closure_forward"');
      expect(sql).to.include('closure_forward.source_submission_feature_id = anchor_sf.submission_feature_id');
      expect(sql).to.include('submission_feature_closure" as "closure_reverse"');
      expect(sql).to.include('closure_reverse.target_submission_feature_id = anchor_sf.submission_feature_id');
      expect(sql).to.include('p.submission_feature_id = anchor_sf.submission_feature_id');

      expect(sql).to.not.include('"content_edges"');
      expect(sql).to.not.include('"content_reach"');
      expect(sql).to.not.include('from "submission_feature_feature" as "sff"');
      expect(sql).to.not.include('connected_features');
      expect(sql).to.not.include('graph_edges');
      expect(sql).to.not.include('parent_submission_feature_id as');
      expect(sql).to.not.include('root_feature_id');
    });

    it('should compose nested OR expressions', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'OR',
        clauses: [
          {
            ...normalizedPredicate(46, null, {
              type: 'string',
              operator: 'Equals',
              value: 'moose'
            })
          },
          {
            ...normalizedPredicate(47, null, {
              type: 'string',
              operator: 'Equals',
              value: 'feeding'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('species_observation', expressionTree, null).toString();

      expect(sql).to.include(' or ');
      expect(sql).to.not.include(' union ');
      expect(sql).to.not.include(' intersect ');
      expect(sql).to.include('"anchor_ft"."name" = \'species_observation\'');
    });

    it('should recursively compose nested expression target sets', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(46, null, {
              type: 'string',
              operator: 'Equals',
              value: 'moose'
            })
          },
          {
            type: 'expression',
            operator: 'OR',
            clauses: [
              {
                ...normalizedPredicate(47, null, {
                  type: 'string',
                  operator: 'Equals',
                  value: 'feeding'
                })
              },
              {
                ...normalizedPredicate(47, null, {
                  type: 'string',
                  operator: 'Equals',
                  value: 'resting'
                })
              }
            ]
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('species_observation', expressionTree, null).toString();

      expect(sql).to.include(' and ');
      expect(sql).to.include(' or ');
      expect(sql).to.not.include(' intersect ');
      expect(sql).to.not.include(' union ');
      expect(sql).to.include('"anchor_ft"."name" = \'species_observation\'');
    });

    it('should use feature-level NotEquals evidence semantics for multi-value properties', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(48, null, {
              type: 'string',
              operator: 'NotEquals',
              value: 'red'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('species_observation', expressionTree, null).toString();

      expect(sql).to.include('from "submission_feature_property_string" as "p"');
      expect(sql).to.include('not exists');
      expect(sql).to.include('p_not_equals.submission_feature_id = p.submission_feature_id');
      expect(sql).to.include('"bftp_not_equals"."feature_property_id" = 48');
      expect(sql).to.include('"p_not_equals"."value" = \'red\'');
    });

    it('should apply numeric range bounds to the same property row', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'expression',
            operator: 'AND',
            clauses: [
              normalizedPredicate(14, null, { type: 'number', operator: 'GreaterThan', value: 7 }),
              normalizedPredicate(14, null, { type: 'number', operator: 'LessThan', value: 9 })
            ]
          },
          {
            type: 'expression',
            operator: 'AND',
            clauses: [
              normalizedPredicate(14, null, { type: 'number', operator: 'GreaterThan', value: 3 }),
              normalizedPredicate(14, null, { type: 'number', operator: 'LessThan', value: 5 })
            ]
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery(
        'species_observation',
        optimizeExpression(expressionTree),
        null
      ).toString();

      expect(sql).to.include('p.value > 7');
      expect(sql).to.include('p.value < 9');
      expect(sql).to.include('p.value > 3');
      expect(sql).to.include('p.value < 5');
    });

    it('should coalesce same-property equality predicates after mapping evidence to the anchor', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          normalizedPredicate(14, null, { type: 'number', operator: 'Equals', value: 77 }),
          normalizedPredicate(14, null, { type: 'number', operator: 'Equals', value: 100 })
        ]
      };

      const optimizedExpression = optimizeExpression(expressionTree);
      const sql = buildExpressionTreeFeatureIdsSubquery('species_observation', optimizedExpression, null).toString();

      expect(optimizedExpression).to.deep.include({ type: 'expression', operator: 'AND' });
      expect(sql).to.include('in (100, 77)');
      expect(sql).to.include('count(DISTINCT grouped_search_evidence.matched_value) = 2');
    });

    it('should compile same-property OR equalities to one IN evidence filter', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'OR',
        clauses: [
          normalizedPredicate(14, null, { type: 'number', operator: 'Equals', value: 77 }),
          normalizedPredicate(14, null, { type: 'number', operator: 'Equals', value: 100 })
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery(
        'species_observation',
        optimizeExpression(expressionTree),
        null
      ).toString();

      expect(sql).to.include('"p"."value" in (100, 77)');
    });

    it('should compile timestamp date predicates against date_value instead of the removed value column', () => {
      const sql = timestampPredicateSql('OnDate', '2026-04-24');

      expect(sql).to.include('submission_feature_property_timestamp');
      expect(sql).to.include("p.date_value = '2026-04-24'::date");
      expect(sql).to.not.include('p"."value');
      expect(sql).to.not.include('p.value');
    });

    it('should compile timestamp time predicates against time_value instead of the removed value column', () => {
      const sql = timestampPredicateSql('OnTime', '12:30');

      expect(sql).to.include('submission_feature_property_timestamp');
      expect(sql).to.include("p.time_value = '12:30'::time");
      expect(sql).to.not.include('p"."value');
      expect(sql).to.not.include('p.value');
    });

    it('should compile timestamp time-only comparisons against time_value irrespective of date_value', () => {
      const sql = timestampPredicateSql('Before', '12:30');

      expect(sql).to.include('submission_feature_property_timestamp');
      expect(sql).to.include("p.time_value < '12:30'::time");
      expect(sql).to.not.include('p.date_value <');
      expect(sql).to.not.include('p"."value');
      expect(sql).to.not.include('p.value');
    });

    it('should compile timestamp datetime comparisons from split date_value and time_value columns', () => {
      const sql = timestampPredicateSql('After', '2026-04-24T12:30');

      expect(sql).to.include('submission_feature_property_timestamp');
      expect(sql).to.include("(p.date_value + p.time_value) > ('2026-04-24'::date + '12:30'::time)");
      expect(sql).to.not.include('p"."value');
      expect(sql).to.not.include('p.value');
    });

    it('should compile timestamp Exists predicates against either split timestamp column', () => {
      const sql = timestampPredicateSql('Exists');

      expect(sql).to.include('submission_feature_property_timestamp');
      expect(sql).to.include('(p.date_value IS NOT NULL OR p.time_value IS NOT NULL)');
      expect(sql).to.not.include('p"."value');
      expect(sql).to.not.include('p.value');
    });

    it('should project predicate evidence to species_observation targets through same-type matching and closure probes', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            ...normalizedPredicate(46, null, {
              type: 'string',
              operator: 'Equals',
              value: 'X'
            })
          }
        ]
      };

      const sql = buildExpressionTreeFeatureIdsSubquery('species_observation', expressionTree, null).toString();

      expect(sql).to.include('submission_feature_property_string');
      expect(sql).to.include('"bftp"."feature_property_id"');
      expect(sql).to.include('from "submission_feature" as "anchor_sf"');
      expect(sql).to.include('submission_feature_closure" as "closure_forward"');
      expect(sql).to.include('submission_feature_closure" as "closure_reverse"');
      expect(sql).to.include('"anchor_ft"."name" = \'species_observation\'');
      expect(sql).to.not.include('"content_reach"');
      expect(sql).to.not.include('"content_edges"');
      expect(sql).to.not.include('from "submission_feature_feature" as "sff"');
      expect(sql).to.not.include('connected_features');
    });
  });

  describe('buildBroadFeatureTypeSubquery', () => {
    it('uses the type-first limited path with the security filter for an authenticated search', () => {
      const sql = buildBroadFeatureTypeSubquery('fish', 42, {
        sort: 'submission_feature_id',
        order: 'asc',
        limit: 10
      }).toString();

      expect(sql).to.include('"sf"."submission_feature_id"');
      expect(sql).to.include('from "submission_feature" as "sf"');
      expect(sql).to.include('sf.successor_submission_feature_id IS NULL');
      expect(sql).to.not.include('inner join "feature_type" as "ft"');
      expect(sql).to.include('"sf"."feature_type_id" = (select "ft"."feature_type_id"');
      expect(sql).to.include('"ft"."name" = \'fish\'');
      expect(sql).not.to.include('"ft"."record_end_date" is null');
      expect(sql).to.include('SELECT true');
      expect(sql).to.include('sfc.source_submission_feature_id = sf.submission_feature_id');
      expect(sql).to.include('sfc.target_submission_feature_id = sf.submission_feature_id');
      expect(sql).to.include('LIMIT 1');
      expect(sql).to.include('IS TRUE');
      expect(sql).to.include('rb_contains');
      expect(sql).to.include('team_security_scope');
      expect(sql).to.include('42');
    });

    it('keeps the set-oriented closure join for an unpaginated export', () => {
      const sql = buildBroadFeatureTypeSubquery('fish', 42).toString();

      expect(sql).to.include('inner join "feature_type" as "ft"');
      expect(sql).to.include('sf.successor_submission_feature_id IS NULL');
      expect(sql).to.include('sf.record_end_date IS NULL OR now() < sf.record_end_date');
      expect(sql).to.include('exists');
      expect(sql).to.not.include('SELECT true');
      expect(sql).to.not.include('LIMIT 1');
    });

    it('emits the anonymous-only NOT-secured filter when systemUserId is null', () => {
      const sql = buildBroadFeatureTypeSubquery('fish', null, {
        sort: 'submission_feature_id',
        order: 'asc',
        limit: 10
      }).toString();

      expect(sql).to.include('"ft"."name" = \'fish\'');
      expect(sql).not.to.include('"ft"."record_end_date" is null');
      expect(sql.toLowerCase()).to.include('not exists');
    });
  });

  describe('buildUrnFeatureTypeSubquery', () => {
    it('is the broad feature-type subquery when the URN names no submission and no feature', () => {
      const sql = buildUrnFeatureTypeSubquery('fish', { submissionId: null, submissionFeatureId: null }, 42).toString();

      expect(sql).to.equal(buildBroadFeatureTypeSubquery('fish', 42).toString());
    });

    it('limits the features to the submission the URN names', () => {
      const sql = buildUrnFeatureTypeSubquery('fish', { submissionId: '14', submissionFeatureId: null }, 42).toString();

      expect(sql).to.include('"ft"."name" = \'fish\'');
      expect(sql).to.include('and "sf"."submission_id" = \'14\'::integer');
      expect(sql).to.not.include('"sf"."submission_feature_id" =');
    });

    it('limits the features to the feature the URN names', () => {
      const sql = buildUrnFeatureTypeSubquery('fish', { submissionId: null, submissionFeatureId: '77' }, 42).toString();

      expect(sql).to.include('"ft"."name" = \'fish\'');
      expect(sql).to.include('and "sf"."submission_feature_id" = \'77\'::integer');
      expect(sql).to.not.include('"sf"."submission_id"');
    });

    it('applies both limits, and no access filter, for a URN naming a submission and a feature in a release', () => {
      const sql = buildUrnFeatureTypeSubquery(
        'fish',
        { submissionId: '14', submissionFeatureId: '77' },
        undefined
      ).toString();

      expect(sql).to.include('and "sf"."submission_id" = \'14\'::integer');
      expect(sql).to.include('and "sf"."submission_feature_id" = \'77\'::integer');
      expect(sql).to.not.include('rb_contains');
    });
  });

  describe('buildUrnExpressionTreeFeatureIdsSubquery', () => {
    const expressionTree: NormalizedExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [{ ...normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 }) }]
    };

    it('is the expression subquery when the URN names no submission and no feature', () => {
      const sql = buildUrnExpressionTreeFeatureIdsSubquery(
        'survey',
        expressionTree,
        { submissionId: null, submissionFeatureId: null },
        42
      ).toString();

      expect(sql).to.equal(buildExpressionTreeFeatureIdsSubquery('survey', expressionTree, 42).toString());
    });

    it('limits the anchor features to the submission the URN names', () => {
      const sql = buildUrnExpressionTreeFeatureIdsSubquery(
        'survey',
        expressionTree,
        { submissionId: '14', submissionFeatureId: null },
        42
      ).toString();

      expect(sql).to.include('submission_feature_property_number');
      expect(sql).to.include('and "anchor_sf"."submission_id" = \'14\'::integer');
      expect(sql).to.not.include('"anchor_sf"."submission_feature_id" =');
    });

    it('limits the anchor features to the feature the URN names', () => {
      const sql = buildUrnExpressionTreeFeatureIdsSubquery(
        'survey',
        expressionTree,
        { submissionId: null, submissionFeatureId: '77' },
        42
      ).toString();

      expect(sql).to.include('submission_feature_property_number');
      expect(sql).to.include('and "anchor_sf"."submission_feature_id" = \'77\'::integer');
      expect(sql).to.not.include('"anchor_sf"."submission_id"');
    });

    it('applies both limits, and no access filter, for a URN naming a submission and a feature in a release', () => {
      const sql = buildUrnExpressionTreeFeatureIdsSubquery(
        'survey',
        expressionTree,
        { submissionId: '14', submissionFeatureId: '77' },
        undefined
      ).toString();

      expect(sql).to.include('and "anchor_sf"."submission_id" = \'14\'::integer');
      expect(sql).to.include('and "anchor_sf"."submission_feature_id" = \'77\'::integer');
      expect(sql).to.not.include('rb_contains');
    });
  });

  describe('buildBroadFeatureTypeCountSubquery', () => {
    it('removes the denied set once from current features', () => {
      const sql = buildBroadFeatureTypeCountSubquery('fish', 42).toString();

      // caller_grants and active_security_coverage are declared before denied, which reads both.
      expect(sql).to.match(
        /^with "caller_grants" as materialized \([\s\S]*\), "active_security_coverage" as materialized \([\s\S]*\), "denied" as materialized \(/
      );
      expect(sql.match(/rb_or_agg\(caller_scope\.feature_ids\)/g)).to.have.length(1);
      expect(sql.match(/rb_or_agg\(active_coverage\.coverage_feature_ids\)/g)).to.have.length(1);
      // Denied is the active coverage minus the caller's grants; a caller with no built grant is denied all of it.
      expect(sql).to.match(
        /rb_andnot\(\s*\(SELECT feature_ids FROM active_security_coverage\),\s*COALESCE\(\(SELECT feature_ids FROM caller_grants\), rb_build\('\{\}'::integer\[\]\)\)\s*\) AS feature_ids/
      );
      expect(sql).to.include('from "submission_feature" as "sf"');
      expect(sql).to.include('sf.successor_submission_feature_id IS NULL');
      expect(sql).to.include(
        'NOT COALESCE(rb_contains((SELECT feature_ids FROM denied), sf.submission_feature_id), false)'
      );
      expect(sql).to.not.include('submission_feature_security');
      expect(sql).to.not.include('self_closure');
    });

    it('denies an anonymous caller the whole active coverage', () => {
      const sql = buildBroadFeatureTypeCountSubquery('fish', null).toString();

      expect(sql).to.match(
        /^with "active_security_coverage" as materialized \(SELECT rb_or_agg\(active_coverage\.coverage_feature_ids\) AS feature_ids[^"]*\), "denied" as materialized \(SELECT feature_ids FROM active_security_coverage\)/
      );
      expect(sql).to.include(
        'NOT COALESCE(rb_contains((SELECT feature_ids FROM denied), sf.submission_feature_id), false)'
      );
      expect(sql).to.not.include('caller_grants');
      expect(sql).to.not.include('submission_feature_security');
    });
  });

  describe('buildSearchFeatureIdsSubquery', () => {
    const numberExpression: NormalizedExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 })]
    };

    it('selects every visible current feature of the type when there is no expression', () => {
      const sql = buildSearchFeatureIdsSubquery('fish', null, 42).toString();

      expect(sql).to.equal(buildBroadFeatureTypeSubquery('fish', 42).toString());
    });

    it("selects the expression's matches when there is one", () => {
      const sql = buildSearchFeatureIdsSubquery('survey', numberExpression, null).toString();

      expect(sql).to.equal(buildExpressionTreeFeatureIdsSubquery('survey', numberExpression, null).toString());
    });

    it('passes the ordering and pagination options to the candidate query', () => {
      const options = { sort: 'submission_feature_id', order: 'asc', limit: 10 } as const;

      const sql = buildSearchFeatureIdsSubquery('fish', null, null, undefined, options).toString();

      expect(sql).to.equal(buildBroadFeatureTypeSubquery('fish', null, options).toString());
    });

    it('scopes a browse-all search on the feature column', () => {
      const sql = buildSearchFeatureIdsSubquery('fish', null, 42, { submissionIds: [3, 5] }).toString();

      expect(sql).to.include(
        '"sf"."submission_feature_id" in (select "submission_feature_id" from "submission_feature" where "submission_id" in (3, 5)'
      );
    });

    it('scopes an expression search on the anchor feature column', () => {
      const sql = buildSearchFeatureIdsSubquery('survey', numberExpression, null, { submissionIds: [3, 5] }).toString();

      expect(sql).to.include(
        '"anchor_sf"."submission_feature_id" in (select "submission_feature_id" from "submission_feature" where "submission_id" in (3, 5)'
      );
    });
  });

  describe('applySearchFeatureFilters', () => {
    it('leaves the query unchanged without filters', () => {
      const query = candidateQuery();

      applySearchFeatureFilters(query, 'c.submission_feature_id');

      expect(query.toString()).to.equal('select "c"."submission_feature_id" from "candidates" as "c"');
    });

    it('leaves the query unchanged when the filters name no submission or upload', () => {
      const query = candidateQuery();

      applySearchFeatureFilters(query, 'c.submission_feature_id', {
        submissionIds: [],
        submissionUploadIds: undefined
      });

      expect(query.toString()).to.equal('select "c"."submission_feature_id" from "candidates" as "c"');
    });

    it("keeps a submission scope's current features", () => {
      const query = candidateQuery();

      applySearchFeatureFilters(query, 'c.submission_feature_id', { submissionIds: [3, 5] });

      expect(query.toString()).to.equal(
        'select "c"."submission_feature_id" from "candidates" as "c" where "c"."submission_feature_id" in ' +
          '(select "submission_feature_id" from "submission_feature" where "submission_id" in (3, 5) and exists ' +
          '(select 1 from "submission_feature_closure" as "scope_closure" ' +
          'where scope_closure.source_submission_feature_id = submission_feature.submission_feature_id ' +
          'and scope_closure.target_submission_feature_id = submission_feature.submission_feature_id))'
      );
    });

    it("keeps an upload scope's features that are not end-dated", () => {
      const query = candidateQuery();

      applySearchFeatureFilters(query, 'c.submission_feature_id', {
        submissionUploadIds: ['33333333-3333-3333-3333-333333333333']
      });

      expect(query.toString()).to.equal(
        'select "c"."submission_feature_id" from "candidates" as "c" where "c"."submission_feature_id" in ' +
          '(select "submission_feature_id" from "submission_feature" ' +
          'where "submission_upload_id" in (\'33333333-3333-3333-3333-333333333333\') and "record_end_date" is null)'
      );
    });
  });

  describe('caller_grants declaration', () => {
    const twoCrossTypePredicates: NormalizedExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [
        normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 }),
        normalizedPredicate(48, null, { type: 'number', operator: 'LessThan', value: 10 })
      ]
    };

    it('builds the caller union once for a signed-in expression search, however many filters read it', () => {
      const sql = buildExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, 42).toString();

      expect(sql).to.match(/^with "caller_grants" as materialized \(/);
      expect(sql.match(/rb_or_agg\(caller_scope\.feature_ids\)/g)).to.have.length(1);
      // The caller's union and active coverage, and no other union in the statement.
      expect(sql.match(/rb_or_agg/g)).to.have.length(2);
      // Anchor filter plus a forward and a reverse evidence filter per predicate.
      expect(sql.match(/\(SELECT feature_ids FROM caller_grants\)/g)).to.have.length(5);
      expect(sql.match(/caller_tm\.system_user_id = 42/g)).to.have.length(1);
    });

    it('declares caller_grants once for a signed-in broad search', () => {
      const sql = buildBroadFeatureTypeSubquery('survey', 42).toString();

      expect(sql).to.match(/^with "caller_grants" as materialized \(/);
      expect(sql.match(/rb_or_agg\(caller_scope\.feature_ids\)/g)).to.have.length(1);
      // The caller's union and active coverage, and no other union in the statement.
      expect(sql.match(/rb_or_agg/g)).to.have.length(2);
    });

    it('declares active_security_coverage once wherever the access filter is applied, for every filtered caller', () => {
      const urnScope = { submissionId: '14', submissionFeatureId: null };

      for (const systemUserId of [null, 42]) {
        const queries = [
          buildExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, systemUserId),
          buildBroadFeatureTypeSubquery('survey', systemUserId),
          buildBroadFeatureTypeSubquery('survey', systemUserId, {
            sort: 'submission_feature_id',
            order: 'asc',
            limit: 25
          }),
          buildUrnFeatureTypeSubquery('survey', urnScope, systemUserId),
          buildUrnExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, urnScope, systemUserId),
          buildSearchFeatureIdsSubquery('survey', null, systemUserId, { submissionIds: [14] }),
          buildSearchFeatureIdsSubquery('survey', twoCrossTypePredicates, systemUserId, { submissionIds: [14] }),
          buildBroadFeatureTypeCountSubquery('survey', systemUserId),
          buildExpressionTreeCountFeatureIdsSubquery('survey', twoCrossTypePredicates, systemUserId)
        ];

        for (const query of queries) {
          const sql = query.toString();

          expect(sql.match(/"active_security_coverage" as materialized \(/g)).to.have.length(1);
          expect(sql.match(/rb_or_agg\(active_coverage\.coverage_feature_ids\)/g)).to.have.length(1);
          expect(sql).to.include('(SELECT feature_ids FROM active_security_coverage)');
        }
      }
    });

    it('reads active_security_coverage without declaring it when the enclosing statement declares it', () => {
      const options = { sort: 'submission_feature_id', order: 'asc', limit: 25 } as const;

      for (const systemUserId of [null, 42]) {
        const queries = [
          buildExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, systemUserId, options, 'enclosing'),
          buildBroadFeatureTypeSubquery('survey', systemUserId, options, 'enclosing'),
          buildBroadFeatureTypeSubquery('survey', systemUserId, undefined, 'enclosing'),
          buildSearchFeatureIdsSubquery('survey', null, systemUserId, { submissionIds: [14] }, options, 'enclosing'),
          buildSearchFeatureIdsSubquery(
            'survey',
            twoCrossTypePredicates,
            systemUserId,
            { submissionIds: [14] },
            options,
            'enclosing'
          )
        ];

        for (const query of queries) {
          const sql = query.toString();

          // Not declared here and stored coverage is not read here, but the access filter still reads the CTE: run without
          // a statement around it that declares the CTE, the query fails instead of returning a secured feature.
          expect(sql).to.not.include('"active_security_coverage" as materialized');
          expect(sql).to.not.include('coverage_feature_ids');
          expect(sql).to.include('(SELECT feature_ids FROM active_security_coverage)');
          // The caller's grants are still declared by the query that owns the filter.
          expect(sql.match(/"caller_grants" as materialized \(/g) ?? []).to.have.length(systemUserId ? 1 : 0);
        }
      }
    });

    it('reads active_security_coverage once per filter of a signed-in expression search', () => {
      const sql = buildExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, 42).toString();

      // Anchor filter plus a forward and a reverse evidence filter per predicate.
      expect(sql.match(/\(SELECT feature_ids FROM active_security_coverage\)/g)).to.have.length(5);
    });

    it('neither declares nor reads active_security_coverage for an internal caller, who gets no access filter', () => {
      const queries = [
        buildExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, undefined),
        buildUnfilteredExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates),
        buildBroadFeatureTypeSubquery('survey', undefined)
      ];

      for (const query of queries) {
        expect(query.toString()).to.not.include('active_security_coverage');
      }
    });

    it('declares no caller_grants for anonymous or internal callers', () => {
      const queries = [
        buildExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, null),
        buildExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates, undefined),
        buildUnfilteredExpressionTreeFeatureIdsSubquery('survey', twoCrossTypePredicates),
        buildBroadFeatureTypeSubquery('survey', null),
        buildBroadFeatureTypeSubquery('survey', undefined),
        buildBroadFeatureTypeCountSubquery('survey', null),
        buildExpressionTreeCountFeatureIdsSubquery('survey', twoCrossTypePredicates, null)
      ];

      for (const query of queries) {
        expect(query.toString()).to.not.include('caller_grants');
      }
    });
  });

  describe('buildUnfilteredExpressionTreeFeatureIdsSubquery', () => {
    const expressionTree: NormalizedExpressionTree = {
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          ...normalizedPredicate(10, null, {
            type: 'number',
            operator: 'Exists'
          })
        }
      ]
    };

    it('emits the same expression criteria as the filtered variant', () => {
      const sql = buildUnfilteredExpressionTreeFeatureIdsSubquery('dataset', expressionTree).toString();

      expect(sql).to.include('"anchor_ft"."name" = \'dataset\'');
      expect(sql).to.include('submission_feature_property_number');
      expect(sql).to.include('p.submission_feature_id');
    });

    it('applies NO security/access filter (the candidate set before access filtering)', () => {
      const sql = buildUnfilteredExpressionTreeFeatureIdsSubquery('dataset', expressionTree).toString();

      expect(sql).to.not.include('team_security_scope');
      expect(sql).to.not.include('submission_feature_security');
    });
  });

  describe('buildExpressionTreeCountFeatureIdsSubquery', () => {
    it('should aggregate coalesced AND equalities after mapping evidence to anchor IDs', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          normalizedPredicate(14, null, { type: 'number', operator: 'Equals', value: 77 }),
          normalizedPredicate(14, null, { type: 'number', operator: 'Equals', value: 100 })
        ]
      };

      const sql = buildExpressionTreeCountFeatureIdsSubquery(
        'species_observation',
        optimizeExpression(expressionTree),
        null
      ).toString();

      expect(sql).to.include('in (100, 77)');
      expect(sql).to.include('count(DISTINCT grouped_evidence.matched_value) = 2');
    });

    it('should apply numeric range bounds to the same property row', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          normalizedPredicate(14, null, { type: 'number', operator: 'GreaterThan', value: 7 }),
          normalizedPredicate(14, null, { type: 'number', operator: 'LessThan', value: 9 })
        ]
      };

      const sql = buildExpressionTreeCountFeatureIdsSubquery(
        'species_observation',
        optimizeExpression(expressionTree),
        null
      ).toString();

      expect(sql).to.include('p.value > 7 and p.value < 9');
    });

    it('checks evidence availability before evaluating matching anchor sets', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 })]
      };

      const sql = buildExpressionTreeCountFeatureIdsSubquery('survey', expressionTree, null).toString();

      expect(sql).to.include('evidence_available_self');
      expect(sql).to.match(
        /evidence_available_self\.target_submission_feature_id = p\.submission_feature_id\s+limit 1\s+\) IS TRUE/i
      );
    });

    it('maps typed evidence to the requested anchor type before combining clauses', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 }),
          normalizedPredicate(46, null, { type: 'string', operator: 'Contains', value: 'wetland' })
        ]
      };

      const sql = buildExpressionTreeCountFeatureIdsSubquery('survey', expressionTree, null).toString();

      expect(sql).to.include('submission_feature_property_number');
      expect(sql).to.include('submission_feature_property_string');
      expect(sql).to.include('intersect');
      expect(sql).to.include('count_closure_forward');
      expect(sql).to.include('count_closure_reverse');
      expect(sql).to.include('count_anchor');
      expect(sql).to.include('survey');
      expect(sql).to.include('as "matching_anchors"');
      expect(sql).to.match(
        /^with "active_security_coverage" as materialized \(SELECT rb_or_agg\(active_coverage\.coverage_feature_ids\) AS feature_ids[^"]*\), "denied" as materialized \(/
      );
      expect(sql).to.not.include('caller_grants');
      expect(sql).to.not.include('from "submission_feature" as "anchor_sf"');
    });

    it('wraps complete child sets before combining a nested expression', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [
          {
            type: 'expression',
            operator: 'AND',
            clauses: [
              normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 }),
              normalizedPredicate(48, null, { type: 'number', operator: 'LessThan', value: 10 })
            ]
          },
          normalizedPredicate(49, null, { type: 'number', operator: 'Equals', value: 7 })
        ]
      };

      const sql = buildExpressionTreeCountFeatureIdsSubquery('survey', expressionTree, null).toString();

      expect(sql.match(/as "count_clause_0"/g)).to.have.length(2);
      expect(sql.match(/as "count_clause_1"/g)).to.have.length(2);
      expect(sql.match(/ intersect /g)).to.have.length(2);
    });

    it('unions OR anchor sets and removes denied anchors and related evidence as sets', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'OR',
        clauses: [
          normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 }),
          normalizedPredicate(48, null, { type: 'number', operator: 'LessThan', value: 10 })
        ]
      };

      const sql = buildExpressionTreeCountFeatureIdsSubquery('survey', expressionTree, 42).toString();

      expect(sql).to.include('union');
      expect(sql).to.not.include('submission_feature_security');
      expect(sql).to.match(
        /^with "caller_grants" as materialized \([\s\S]*\), "active_security_coverage" as materialized \([\s\S]*\), "denied" as materialized \(/
      );
      expect(sql.match(/rb_or_agg\(caller_scope\.feature_ids\)/g)).to.have.length(1);
      expect(sql.match(/rb_or_agg\(active_coverage\.coverage_feature_ids\)/g)).to.have.length(1);
      expect(sql).to.match(
        /rb_andnot\(\s*\(SELECT feature_ids FROM active_security_coverage\),\s*COALESCE\(\(SELECT feature_ids FROM caller_grants\)/
      );
      expect(sql).to.include('team_security_scope');
      expect(sql).to.include('FROM team_member caller_tm');
      expect(sql).to.include('caller_tm.system_user_id = 42');
      // Denied anchors and denied related evidence are both removed by one test against the denied bitmap.
      expect(sql).to.include(
        'NOT COALESCE(rb_contains((SELECT feature_ids FROM denied), matching_anchors.submission_feature_id), false)'
      );
      expect(sql).to.include(
        'NOT COALESCE(rb_contains((SELECT feature_ids FROM denied), count_property_evidence.submission_feature_id), false)'
      );
      expect(sql).to.not.include(' except ');
    });

    it('requires closure eligibility for both anchors and related evidence', () => {
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [normalizedPredicate(47, null, { type: 'number', operator: 'GreaterThan', value: 5 })]
      };

      const sql = buildExpressionTreeCountFeatureIdsSubquery('survey', expressionTree, null).toString();

      expect(sql).to.not.include('submission_feature_security');
      expect(sql).to.include('"denied" as materialized (SELECT feature_ids FROM active_security_coverage)');
      expect(sql).to.include(
        '"count_direct_self" on "count_direct_self"."source_submission_feature_id" = "p"."submission_feature_id"'
      );
      expect(sql).to.include(
        '(count_direct_self.source_submission_feature_id = count_direct_self.target_submission_feature_id) IS TRUE'
      );
      expect(sql).to.include('count_anchor_self');
      expect(sql).to.include('count_evidence_self');
      expect(sql).to.include(
        'count_evidence_self.target_submission_feature_id = count_property_evidence.submission_feature_id'
      );
      expect(sql).to.match(
        /count_anchor_self\.target_submission_feature_id = count_anchor\.submission_feature_id\s+limit 1\s+\) IS TRUE/i
      );
      expect(sql).to.match(
        /count_evidence_self\.target_submission_feature_id = count_property_evidence\.submission_feature_id\s+limit 1\s+\) IS TRUE/i
      );
    });
  });

  describe('applyTaxonExpressionOperator', () => {
    type TaxonOperator = Parameters<typeof applyTaxonExpressionOperator>[2];

    // Build the taxon predicate SQL offline (getKnex() needs no live pool), mirroring how the
    // integration test constructs the query but asserting on the generated SQL rather than running it.
    const taxonOperatorSql = (operator: TaxonOperator, targetTaxonId: number): string => {
      const knex = getKnex();
      const query = knex.queryBuilder().select('t.taxon_id').from('taxon as t');
      applyTaxonExpressionOperator(query, 't.taxon_id', operator, targetTaxonId, knex);

      return query.toString();
    };

    it('walks taxon.parent_taxon_id and never parses itis_data->>parentTSN for any hierarchy operator', () => {
      for (const operator of ['ChildOf', 'ParentOf', 'DescendsFrom', 'AscendsFrom'] as TaxonOperator[]) {
        const sql = taxonOperatorSql(operator, 123);

        expect(sql, operator).to.include('parent_taxon_id');
        expect(sql, operator).to.not.include('parentTSN');
        expect(sql, operator).to.not.include('itis_data');
      }
    });

    it('ChildOf matches candidates whose immediate parent_taxon_id is the target (single hop, no recursion)', () => {
      const sql = taxonOperatorSql('ChildOf', 123);

      expect(sql).to.include('(SELECT parent_taxon_id FROM taxon WHERE taxon_id = t.taxon_id) =');
      expect(sql).to.include('123');
      expect(sql).to.not.include('WITH RECURSIVE');
    });

    it('ParentOf matches only the immediate parent via a depth-limited parent_taxon_id walk', () => {
      const sql = taxonOperatorSql('ParentOf', 123);

      expect(sql).to.include('WITH RECURSIVE ancestors');
      expect(sql).to.include('AND depth = 1');
      expect(sql).to.include('parent.record_end_date');
      // Regression guard: the depth limit must extend the existing WHERE, not open an invalid second one.
      expect(sql).to.not.match(/taxon_id = t\.taxon_id\s+where/i);
    });

    it('AscendsFrom walks all ancestors through parent_taxon_id with no depth limit', () => {
      const sql = taxonOperatorSql('AscendsFrom', 123);

      expect(sql).to.include('WITH RECURSIVE ancestors');
      expect(sql).to.not.include('depth = 1');
      expect(sql).to.include('parent.record_end_date');
    });

    it('DescendsFrom recursively walks up parent_taxon_id from the candidate to the target', () => {
      const sql = taxonOperatorSql('DescendsFrom', 123);

      expect(sql).to.include('WITH RECURSIVE ancestors');
      expect(sql).to.include('WHERE taxon_id = t.taxon_id');
      expect(sql).to.include('123');
      expect(sql).to.include('parent.record_end_date');
    });
  });
});
