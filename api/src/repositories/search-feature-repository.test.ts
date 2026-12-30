import { expect } from 'chai';
import Sinon from 'sinon';
import { getMockDBConnection } from '../__mocks__/db';
import { getKnex } from '../database/db';
import { ApiValidationError } from '../errors/api-error';
import { CountResult } from '../models/count';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { dependencies as expressionEvaluation } from './expression-evaluation';
import { SearchFeatureRepository } from './search-feature-repository';
import { codePropertyValueJson, featureReferencePropertyValueJson, taxonPropertyValueJson } from './sql-fragments';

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

describe('SearchFeatureRepository', () => {
  afterEach(() => {
    Sinon.restore();
  });

  describe('reconciliation browsing', () => {
    const scope = { submissionId: 7, submissionUploadId: 'upload', reconciliation: 'unmodified' as const };

    it('groups one outcome by feature type before limiting, with a stable order and no current-row predicates', async () => {
      const execute = Sinon.stub().resolves({ rows: [{ feature_type_name: 'animal', count: 2 }] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: execute }));
      expect(
        await repository.listSubmissionUploadFeatureTypes(
          scope,
          { reconciliation: 'unmodified' },
          { page: 3, limit: 10, sort: 'count', order: 'desc' }
        )
      ).to.deep.equal([{ feature_type_name: 'animal', count: 2 }]);
      expect(execute).to.have.been.calledOnce;
      const sql = execute.firstCall.args[0].toString();
      expect(sql).to.include('"sf"."submission_id" = 7');
      expect(sql).to.include('"sf"."submission_upload_id" = \'upload\'');
      expect(sql).to.include('"sf"."reconciliation" = \'unmodified\'');
      expect(sql).to.include('group by "ft"."name"');
      expect(sql).to.include('order by "count" desc, "feature_type_name" asc');
      expect(sql).to.include('limit 10 offset 20');
      expect(sql).not.to.include('record_end_date');
    });

    it('orders feature types by name when no sort is given', async () => {
      const execute = Sinon.stub().resolves({ rows: [] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: execute }));
      await repository.listSubmissionUploadFeatureTypes(
        scope,
        { reconciliation: 'unmodified' },
        { page: 1, limit: 25 }
      );
      expect(execute.firstCall.args[0].toString()).to.include('order by "feature_type_name" asc');
    });

    it('counts the distinct feature types of one outcome, including zero matches', async () => {
      const execute = Sinon.stub().resolves({ rows: [{ count: 0 }] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: execute }));
      expect(await repository.countSubmissionUploadFeatureTypes(scope, { reconciliation: 'unmodified' })).to.equal(0);
      expect(execute).to.have.been.calledOnce;
      const sql = execute.firstCall.args[0].toString();
      expect(sql).to.include('count(distinct sf.feature_type_id)');
      expect(sql).to.include('"sf"."submission_id" = 7');
      expect(sql).to.include('"sf"."reconciliation" = \'unmodified\'');
      expect(sql).not.to.include('limit');
    });
  });

  describe('searchFeaturesByExpressionTree (wrapper relay)', () => {
    it('should call buildExpressionTreeFeatureIdsSubquery with relayed args and thread the subquery via whereIn', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      const subqueryStub = Sinon.stub(expressionEvaluation, 'buildExpressionTreeFeatureIdsSubquery').returns(
        getKnex()('any_table').select('submission_feature_id')
      );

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
          }
        ]
      };

      await repository.searchFeaturesByExpressionTree('survey', expressionTree, undefined, {
        type: 'user',
        systemUserId: 42
      });

      expect(subqueryStub.calledOnce).to.equal(true);
      // 'enclosing': the page statement declares active_security_coverage, so the subquery must not.
      expect(subqueryStub.getCall(0).args).to.deep.equal([
        'survey',
        expressionTree,
        42,
        { sort: 'submission_feature_id', order: 'asc' },
        'enclosing'
      ]);

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.include('as "expression_matches"');
      expect(sql).to.include('"sf"."submission_feature_id" = "expression_matches"."submission_feature_id"');
      expect(sql).to.include('any_table');
    });

    it('should default to anonymous access when securityContext is omitted', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      const subqueryStub = Sinon.stub(expressionEvaluation, 'buildExpressionTreeFeatureIdsSubquery').returns(
        getKnex()('any_table').select('submission_feature_id')
      );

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
          }
        ]
      };

      await repository.searchFeaturesByExpressionTree('survey', expressionTree);

      expect(subqueryStub.getCall(0).args[2]).to.equal(null);
    });

    it('should NOT call buildExpressionTreeFeatureIdsSubquery when expressionTree is undefined and fall back to anchor-only path', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      const subqueryStub = Sinon.stub(expressionEvaluation, 'buildExpressionTreeFeatureIdsSubquery');

      await repository.searchFeaturesByExpressionTree(
        'telemetry',
        null,
        { limit: 25, sort: 'relevancy_score', order: 'desc' },
        { type: 'anonymous' }
      );

      expect(subqueryStub.notCalled).to.equal(true);

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.include('"ft"."name" = \'telemetry\'');
      expect(sql).to.include('submission_feature_closure');
      expect(sql).to.include('sfc.source_submission_feature_id = sf.submission_feature_id');
      expect(sql).to.include('sfc.target_submission_feature_id = sf.submission_feature_id');
      expect(sql).to.include('from (select');
      expect(sql).to.include('as "authorized_features"');
      // The statement declares coverage once, at the top: is_secured reads it out here and the access filter of the
      // feature-ids subquery reads the same declaration. An anonymous search declares no caller_grants.
      expect(sql).to.match(/^with "active_security_coverage" as materialized \(/);
      expect(sql.match(/"active_security_coverage" as materialized \(/g)).to.have.length(1);
      expect(sql.match(/rb_or_agg\(active_coverage\.coverage_feature_ids\)/g)).to.have.length(1);
      // The access filter is still applied inside the feature-ids subquery.
      expect(sql).to.include('NOT (');
      expect(sql.match(/\(SELECT feature_ids FROM active_security_coverage\)/g)).to.have.length(3);
      expect(sql).to.not.include('caller_grants');
      // provenance reads the features named by active assignments, loaded once beside coverage: no closure walk to
      // the security rows, and no stored bitmap probed per row.
      expect(sql.match(/"active_security_assigned" as materialized \(/g)).to.have.length(1);
      expect(sql).to.include('rb_or_agg(active_assignment.assigned_feature_ids)');
      expect(sql).to.include(
        'rb_contains((SELECT feature_ids FROM active_security_assigned), authorized_features.submission_feature_id)'
      );
      expect(sql).to.include("THEN 'direct'");
      expect(sql).to.include("ELSE 'inherited'");
      expect(sql).to.not.include('submission_feature_security');
      expect(sql).to.include('submission_feature_property_string');
      expect(sql).to.include("COALESCE(typed_properties.properties, '{}'::jsonb) as properties");
      expect(sql).to.not.include('sf.data');
      expect(sql).to.not.include('"sf"."submission_feature_id" in');
      expect(sql).to.include('order by "authorized_features"."submission_feature_id" asc');
      expect(sql).to.include('order by "sf"."submission_feature_id" asc');
      expect(sql).to.include('limit 25');
    });

    it('loads active coverage once per page statement, for an expression search by a signed-in caller', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [normalizedPredicate(46, null, { type: 'string', operator: 'Equals', value: 'moose' })]
      };

      await repository.searchFeaturesByExpressionTree(
        'survey',
        expressionTree,
        { limit: 25, sort: 'relevancy_score', order: 'desc' },
        { type: 'user', systemUserId: 42 }
      );

      const sql = knexSpy.getCall(0).args[0].toString();
      // One declaration, at the top of the statement, and one read of stored coverage.
      expect(sql).to.match(/^with "active_security_coverage" as materialized \(/);
      expect(sql.match(/"active_security_coverage" as materialized \(/g)).to.have.length(1);
      expect(sql.match(/rb_or_agg\(active_coverage\.coverage_feature_ids\)/g)).to.have.length(1);
      // The feature-ids subquery still declares the caller's grants and still applies the access filter.
      expect(sql.match(/"caller_grants" as materialized \(/g)).to.have.length(1);
      expect(sql).to.include('rb_contains((SELECT feature_ids FROM caller_grants), anchor_sf.submission_feature_id)');
      expect(sql).to.include(
        'rb_contains((SELECT feature_ids FROM active_security_coverage), anchor_sf.submission_feature_id)'
      );
    });

    it('should page supported sorts before hydration', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      await repository.searchFeaturesByExpressionTree(
        'telemetry',
        null,
        { limit: 25, sort: 'create_date', order: 'desc' },
        { type: 'anonymous' }
      );

      const sortedSql = knexSpy.getCall(0).args[0].toString();
      expect(sortedSql).to.include('order by "sf"."create_date" desc, "sf"."submission_feature_id" desc limit 25');
      expect(sortedSql).to.include(
        'order by "authorized_features"."create_date" desc, "authorized_features"."submission_feature_id" desc'
      );
    });

    it('should push expression date sorting and pagination into the anchor query', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));
      const expressionTree: NormalizedExpressionTree = {
        type: 'expression',
        operator: 'AND',
        clauses: [normalizedPredicate(46, null, { type: 'string', operator: 'Equals', value: 'moose' })]
      };
      const subqueryStub = Sinon.stub(expressionEvaluation, 'buildExpressionTreeFeatureIdsSubquery').returns(
        getKnex()('any_table').select('submission_feature_id')
      );

      await repository.searchFeaturesByExpressionTree(
        'survey',
        expressionTree,
        {
          limit: 25,
          sort: 'create_date',
          order: 'desc',
          boundary: {
            direction: 'next',
            submission_feature_id: 50,
            create_date: '2026-09-01T12:00:00Z'
          }
        },
        { type: 'anonymous' }
      );

      expect(subqueryStub.getCall(0).args[3]).to.deep.equal({
        sort: 'create_date',
        order: 'desc',
        limit: 25,
        boundary: {
          direction: 'next',
          submission_feature_id: 50,
          create_date: '2026-09-01T12:00:00Z'
        }
      });
    });

    it('should support constant relevance through indexed feature-id order', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));

      await repository.searchFeaturesByExpressionTree(
        'telemetry',
        null,
        { limit: 25, sort: 'relevancy_score', order: 'desc' },
        { type: 'anonymous' }
      );

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.include('order by "sf"."submission_feature_id" asc limit 25');
      expect(sql).to.include('order by "authorized_features"."submission_feature_id" asc');
      expect(sql).to.not.include('order by "sf"."relevancy_score"');
    });

    it('should reject unsupported sorts so pagination always happens before hydration', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      try {
        await repository.searchFeaturesByExpressionTree(
          'telemetry',
          null,
          { limit: 25, sort: 'unsupported_field', order: 'desc' },
          { type: 'anonymous' }
        );
        expect.fail('Expected searchFeaturesByExpressionTree to reject');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
      }

      expect(knexSpy.called).to.equal(false);
    });

    it('should reject joined or unindexed sorts that would defeat indexed pagination', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      try {
        await repository.searchFeaturesByExpressionTree(
          'telemetry',
          null,
          { limit: 25, sort: 'submission_name', order: 'asc' },
          { type: 'anonymous' }
        );
        expect.fail('Expected searchFeaturesByExpressionTree to reject');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiValidationError);
      }

      expect(knexSpy.called).to.equal(false);
    });

    it('should hydrate expression-search fields from typed property tables instead of submission_feature.data', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      await repository.searchFeaturesByExpressionTree('survey', null, undefined, { type: 'anonymous' });

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.not.include('sf.data');
      expect(sql).to.include('AS typed_properties ON true');
      expect(sql).to.include('submission_feature_property_string');
      expect(sql).to.include('submission_feature_property_number');
      expect(sql).to.include('submission_feature_property_boolean');
      expect(sql).to.include('submission_feature_property_timestamp');
      expect(sql).to.include('submission_feature_property_geometry');
      expect(sql).to.include('submission_feature_property_code');
      expect(sql).to.include('submission_feature_property_taxon');
      expect(sql).to.include('submission_feature_property_feature');
      expect(sql).to.include("fpt.name IN ('string', 'number')");
      expect(sql).to.include("fpt.name = 'taxon'");
      expect(sql).to.include(`${taxonPropertyValueJson('t')} AS value`);
      expect(sql).to.include('contributor_codeset_code');
      expect(sql).to.include('public.ST_AsGeoJSON');
      expect(sql).to.include('referenced_sf.urn');
    });

    it('should hydrate taxon-valued properties as structured values built by the shared fragment', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      await repository.searchFeaturesByExpressionTree('survey', null, undefined, { type: 'anonymous' });

      const sql = knexSpy.getCall(0).args[0].toString();
      // The taxon branch emits the same object as the feature-detail properties read path
      expect(sql).to.include(taxonPropertyValueJson('t'));
      expect(sql).to.not.include('to_jsonb(t.itis_scientific_name)');
      // ...and hides end-dated taxa, so search and feature detail agree on which rows exist
      expect(sql).to.include('t.record_end_date IS NULL');
    });

    it('should hydrate code-valued properties as structured values with their codeset', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      await repository.searchFeaturesByExpressionTree('survey', null, undefined, { type: 'anonymous' });

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.include(codePropertyValueJson('ccc', 'cs'));
      expect(sql).to.include('JOIN contributor_codeset cs');
      expect(sql).to.include('ON cs.contributor_codeset_id = ccc.contributor_codeset_id');
      expect(sql).to.not.include('to_jsonb(ccc.label)');
      // ...and hides end-dated codes, so search and feature detail agree on which rows exist
      expect(sql).to.include('ccc.record_end_date IS NULL');
    });

    it('should hydrate feature-valued properties as structured values carrying the referenced urn', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      await repository.searchFeaturesByExpressionTree('survey', null, undefined, { type: 'anonymous' });

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.include(featureReferencePropertyValueJson('referenced_sf'));
      expect(sql).to.not.include('to_jsonb(referenced_sf.urn)');
    });
  });

  describe('unrestricted security context', () => {
    it('passes unrestricted visibility to the feature query builder', async () => {
      const query = getKnex()('submission_feature').select('submission_feature_id');
      const broad = Sinon.stub(expressionEvaluation, 'buildBroadFeatureTypeSubquery').returns(query);
      const repository = new SearchFeatureRepository(
        getMockDBConnection({
          knex: Sinon.stub().resolves({ rows: [], rowCount: 0 })
        })
      );

      await repository.searchFeaturesByExpressionTree('survey', null, undefined, { type: 'unrestricted' });

      expect(broad.firstCall.args[1]).to.be.undefined;
    });

    it('uses the unrestricted builder for counts rather than the public count path', async () => {
      const query = getKnex()('submission_feature').select('submission_feature_id');
      const broad = Sinon.stub(expressionEvaluation, 'buildBroadFeatureTypeSubquery').returns(query);
      const publicCount = Sinon.stub(expressionEvaluation, 'buildBroadFeatureTypeCountSubquery');
      const repository = new SearchFeatureRepository(
        getMockDBConnection({
          knex: Sinon.stub().resolves({ rows: [{ count: 3 }], rowCount: 1 })
        })
      );

      const count = await repository.countFeaturesByExpressionTree('survey', null, { type: 'unrestricted' });

      expect(count).to.equal(3);
      expect(broad.firstCall.args).to.deep.equal(['survey', undefined]);
      expect(publicCount.called).to.equal(false);
    });

    it('reports no inaccessible features without querying for unrestricted callers', async () => {
      const query = Sinon.stub();
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: query }));

      const hidden = await repository.hasInaccessibleSecuredFeaturesByExpressionTree('survey', null, {
        type: 'unrestricted'
      });

      expect(hidden).to.equal(false);
      expect(query.called).to.equal(false);
    });
  });

  describe('countFeaturesByExpressionTree', () => {
    it('should count exact anchor feature IDs from the count query', async () => {
      const knexSpy = Sinon.stub().resolves({
        rowCount: 1,
        rows: [{ count: 42_000 }]
      });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));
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
          }
        ]
      };
      const subqueryStub = Sinon.stub(expressionEvaluation, 'buildExpressionTreeCountFeatureIdsSubquery').returns(
        getKnex()('any_table').select('submission_feature_id').where('value', 'moose')
      );

      const total = await repository.countFeaturesByExpressionTree('survey', expressionTree, {
        type: 'user',
        systemUserId: 42
      });

      expect(total).to.equal(42_000);
      expect(subqueryStub.firstCall.args).to.deep.equal(['survey', expressionTree, 42]);
      expect(knexSpy.callCount).to.equal(1);
      expect(knexSpy.firstCall.args[1]).to.equal(CountResult);

      const nativeQuery = knexSpy.firstCall.args[0].toSQL().toNative();
      expect(nativeQuery.sql).to.match(/^select count\(\*\)::integer as count from \(select /);
      expect(nativeQuery.sql).to.include('as "matching_features"');
      expect(nativeQuery.sql).to.not.include('moose');
      expect(nativeQuery.bindings).to.deep.equal(['moose']);
    });

    it('should use the security-filtered broad query when the expression is omitted', async () => {
      const knexSpy = Sinon.stub().resolves({
        rowCount: 1,
        rows: [{ count: 5_000_000 }]
      });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));
      const broadStub = Sinon.stub(expressionEvaluation, 'buildBroadFeatureTypeCountSubquery').returns(
        getKnex()('any_table').select('submission_feature_id')
      );

      const total = await repository.countFeaturesByExpressionTree('survey', null);

      expect(total).to.equal(5_000_000);
      expect(broadStub.firstCall.args).to.deep.equal(['survey', null]);
      expect(knexSpy.callCount).to.equal(1);
    });
  });

  describe('hasInaccessibleSecuredFeaturesByExpressionTree', () => {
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
        }
      ]
    };

    it('should build the candidate set from the UNFILTERED expression subquery (no access filter pre-applied)', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      const unfilteredStub = Sinon.stub(
        expressionEvaluation,
        'buildUnfilteredExpressionTreeFeatureIdsSubquery'
      ).returns(getKnex()('unfiltered_table').select('submission_feature_id'));
      const filteredStub = Sinon.stub(expressionEvaluation, 'buildExpressionTreeFeatureIdsSubquery');

      await repository.hasInaccessibleSecuredFeaturesByExpressionTree('telemetry', expressionTree, {
        type: 'user',
        systemUserId: 42
      });

      // The hidden-secured check must use the unfiltered candidate set, never the access-filtered one.
      expect(unfilteredStub.calledOnce).to.equal(true);
      expect(unfilteredStub.getCall(0).args).to.deep.equal(['telemetry', expressionTree]);
      expect(filteredStub.notCalled).to.equal(true);

      const sql = knexSpy.getCall(0).args[0].toString();
      // The unfiltered subquery is still applied to the secured candidate set, because the banner
      // must consider expression matches before caller access filtering.
      expect(sql).to.include('unfiltered_table');
      expect(sql).to.include('as "expression_matches"');
      // The probe starts from the expression's matches and tests each against the denied bitmap, held as one row:
      // the bitmap is never turned into rows, so the cost does not grow with the number of covered ids.
      expect(sql).to.include(
        'from (select "submission_feature_id" from "unfiltered_table") as "expression_matches" where rb_contains((SELECT feature_ids FROM denied), expression_matches.submission_feature_id)'
      );
      expect(sql).to.not.include('rb_iterate');
      expect(sql).to.not.include('"hidden"');
      // denied is the active coverage minus the caller's grants, each loaded once, declared in the order read
      expect(sql).to.match(
        /^with "caller_grants" as materialized \([\s\S]*\), "active_security_coverage" as materialized \([\s\S]*\), "denied" as materialized \(SELECT rb_andnot\(\s*\(SELECT feature_ids FROM active_security_coverage\),\s*COALESCE\(\(SELECT feature_ids FROM caller_grants\), rb_build\('\{\}'::integer\[\]\)\)\s*\) AS feature_ids\) select 1 from/
      );
      expect(sql.match(/"active_security_coverage" as materialized \(/g)).to.have.length(1);
      expect(sql).to.include('caller_tm.system_user_id = 42');
      expect(sql).to.not.include('submission_feature_security');
      expect(sql).to.match(/limit 1$/);
    });

    it('with an expression, an anonymous caller is denied the whole active coverage and no grants are read', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 1, rows: [{ '?column?': 1 }] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));
      Sinon.stub(expressionEvaluation, 'buildUnfilteredExpressionTreeFeatureIdsSubquery').returns(
        getKnex()('unfiltered_table').select('submission_feature_id')
      );

      const result = await repository.hasInaccessibleSecuredFeaturesByExpressionTree('telemetry', expressionTree, {
        type: 'anonymous'
      });

      expect(result).to.equal(true);

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.match(
        /^with "active_security_coverage" as materialized \([\s\S]*\), "denied" as materialized \(SELECT feature_ids FROM active_security_coverage\) select 1 from/
      );
      expect(sql).to.include('rb_contains((SELECT feature_ids FROM denied), expression_matches.submission_feature_id)');
      expect(sql).to.not.include('caller_grants');
      expect(sql).to.not.include('team_member');
      expect(sql).to.not.include('rb_iterate');
    });

    it('with an expression, every match is a current feature of the type with its closure self-loop, and the submission filter applies to the matches', async () => {
      // The probe does not repeat the eligibility checks; it relies on the expression subquery making them. This
      // runs the real subquery, so a change that drops one of them from it fails here.
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));

      await repository.hasInaccessibleSecuredFeaturesByExpressionTree(
        'telemetry',
        expressionTree,
        { type: 'anonymous' },
        { submissionIds: [7] }
      );

      const sql = knexSpy.getCall(0).args[0].toString();
      const matches = sql.slice(sql.indexOf('select 1 from ('), sql.indexOf('as "expression_matches"'));
      // a current feature
      expect(matches).to.include(
        'anchor_sf.record_effective_date <= now() AND (anchor_sf.record_end_date IS NULL OR now() < anchor_sf.record_end_date) AND anchor_sf.successor_submission_feature_id IS NULL'
      );
      // of the searched type
      expect(matches).to.match(
        /"anchor_sf"\."feature_type_id" = \(select "anchor_ft"\."feature_type_id" from "feature_type" as "anchor_ft" where "anchor_ft"\."name" = 'telemetry'\)/
      );
      // with its closure self-loop
      expect(matches).to.match(
        /anchor_self\.source_submission_feature_id = anchor_sf\.submission_feature_id\s+AND anchor_self\.target_submission_feature_id = anchor_sf\.submission_feature_id/
      );
      // and no access filter inside the matches: the denied bitmap is tested once, outside
      expect(matches).to.not.include('rb_contains');
      expect(matches).to.not.include('active_security_coverage');
      expect(sql.match(/rb_contains/g)).to.have.length(1);
      // the submission filter narrows the matches
      expect(sql).to.match(
        /"expression_matches"\."submission_feature_id" in \(select "submission_feature_id" from "submission_feature" where "submission_id" in \(7\)/
      );
    });

    it('with no expression, the submission filter applies to the hidden candidates', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const repository = new SearchFeatureRepository(getMockDBConnection({ knex: knexSpy }));

      await repository.hasInaccessibleSecuredFeaturesByExpressionTree(
        'telemetry',
        null,
        { type: 'anonymous' },
        { submissionIds: [7] }
      );

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.include('from "hidden"');
      expect(sql).to.match(
        /"sf"\."submission_feature_id" in \(select "submission_feature_id" from "submission_feature" where "submission_id" in \(7\)/
      );
    });

    it('should check effectively-secured and not-accessible (bitmap-only) for authenticated users', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 1, rows: [{ '?column?': 1 }] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      const result = await repository.hasInaccessibleSecuredFeaturesByExpressionTree('telemetry', null, {
        type: 'user',
        systemUserId: 42
      });

      expect(result).to.equal(true);

      const sql = knexSpy.getCall(0).args[0].toString();
      // security-first probe that starts from the hidden ids, not a broad scan of every matched feature
      expect(sql).to.include('from "hidden"');
      expect(sql).to.include('"sf"."submission_feature_id" = "hidden"."submission_feature_id"');
      expect(sql).to.include('submission_feature_closure');
      expect(sql).to.not.include('submission_feature_security');
      // the hidden ids are the active coverage minus the caller's grants (team_member bound to the caller),
      // each loaded once and declared in the order they are read
      expect(sql).to.match(
        /^with "caller_grants" as materialized \([\s\S]*\), "active_security_coverage" as materialized \([\s\S]*\), "hidden" as materialized \(/
      );
      expect(sql).to.match(
        /"hidden" as materialized \(SELECT rb_iterate\(denied\.feature_ids\) AS submission_feature_id FROM \(SELECT rb_andnot\(\s*\(SELECT feature_ids FROM active_security_coverage\),\s*COALESCE\(\(SELECT feature_ids FROM caller_grants\), rb_build\('\{\}'::integer\[\]\)\)\s*\) AS feature_ids\) AS denied\)/
      );
      expect(sql).to.include('team_member');
      expect(sql.match(/rb_or_agg\(caller_scope\.feature_ids\)/g)).to.have.length(1);
      // The caller's union and active coverage, and no other union in the statement.
      expect(sql.match(/rb_or_agg/g)).to.have.length(2);
      expect(sql).to.include('caller_tm.system_user_id = 42');
      expect(sql.match(/"active_security_coverage" as materialized \(/g)).to.have.length(1);
      // no stored bitmap is probed per candidate
      expect(sql).to.not.include('rb_contains');
      // "unfiltered" drops only the access/security filter, never search-result eligibility.
      expect(sql).to.include('sfc.source_submission_feature_id = sf.submission_feature_id');
      expect(sql).to.include('sfc.target_submission_feature_id = sf.submission_feature_id');
    });

    it('should check only effectively-secured for anonymous users (no accessibility probe)', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      const result = await repository.hasInaccessibleSecuredFeaturesByExpressionTree('telemetry', null, {
        type: 'anonymous'
      });

      expect(result).to.equal(false);

      const sql = knexSpy.getCall(0).args[0].toString();
      // anonymous: every covered match is hidden, so the hidden ids are the coverage itself and no grants are read
      expect(sql).to.match(/^with "active_security_coverage" as materialized \(/);
      expect(sql).to.include(
        '"hidden" as materialized (SELECT rb_iterate(denied.feature_ids) AS submission_feature_id FROM (SELECT feature_ids FROM active_security_coverage) AS denied)'
      );
      expect(sql).to.include('from "hidden"');
      expect(sql).to.not.include('submission_feature_security');
      expect(sql).to.not.include('caller_grants');
      expect(sql).to.not.include('team_member');
      // "unfiltered" drops only the access/security filter, never search-result eligibility.
      expect(sql).to.include('sfc.source_submission_feature_id = sf.submission_feature_id');
      expect(sql).to.include('sfc.target_submission_feature_id = sf.submission_feature_id');
    });

    it('should return true when the EXISTS probe yields a row and false otherwise', async () => {
      const truthyKnex = Sinon.stub().resolves({ rowCount: 1, rows: [{ '?column?': 1 }] });
      const trueRepo = new SearchFeatureRepository(getMockDBConnection({ knex: truthyKnex }));
      expect(
        await trueRepo.hasInaccessibleSecuredFeaturesByExpressionTree('telemetry', null, {
          type: 'user',
          systemUserId: 42
        })
      ).to.equal(true);

      const emptyKnex = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const falseRepo = new SearchFeatureRepository(getMockDBConnection({ knex: emptyKnex }));
      expect(
        await falseRepo.hasInaccessibleSecuredFeaturesByExpressionTree('telemetry', null, {
          type: 'user',
          systemUserId: 42
        })
      ).to.equal(false);
    });
  });

  describe('getFeatureTypeProperties', () => {
    it('lists one column per property assigned to the anchor type under any Blueprint', async () => {
      const knexSpy = Sinon.stub().resolves({ rowCount: 0, rows: [] });
      const mockDBConnection = getMockDBConnection({ knex: knexSpy });
      const repository = new SearchFeatureRepository(mockDBConnection);

      await repository.getFeatureTypeProperties('survey');

      const sql = knexSpy.getCall(0).args[0].toString();
      expect(sql).to.include('from "feature_type" as "ft"');
      expect(sql).to.not.include('"blueprint" as "b"');
      expect(sql).to.not.include('is_default');
      expect(sql).to.not.include('"bftp"."record_end_date"');
      expect(sql).to.not.include('"bft"."record_end_date"');
      expect(sql).to.include('"ft"."name" = \'survey\'');
      expect(sql).to.include('"fpt"."name" as "type_name"');
      expect(sql).to.include('BOOL_OR(bftp.allow_multiple) AS allow_multiple');
      expect(sql).to.include('group by "fp"."feature_property_id"');
      expect(sql).to.include('order by MIN(bftp.sort) ASC NULLS LAST');
      expect(sql).to.not.include('submission_feature_property_');
      expect(sql).to.not.include('expression_match');
      expect(sql).to.not.include('exists');
      expect(sql).to.not.include('union');
      expect(sql).to.not.include('materialized');
      expect(sql).to.not.include(' offset ');
    });
  });
});
