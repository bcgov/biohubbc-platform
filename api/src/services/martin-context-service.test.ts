import chai, { expect } from 'chai';
import { Knex } from 'knex';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS } from '../constants/martin';
import { ExpressionTree } from '../models/expression-tree';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { ResolvedMartinContext } from '../models/martin-context';
import { dependencies as expressionEvaluation } from '../repositories/expression-evaluation';
import { MartinContextRepository } from '../repositories/martin-context-repository';
import { SearchFeatureRepository } from '../repositories/search-feature-repository';
import { SubmissionRepository } from '../repositories/submission-repository';
import { optimizeExpression } from '../utils/expression-optimization';
import { getMartinConfig } from '../utils/martin-config';
import { computeMartinContextHash } from '../utils/martin-context-hash';
import { ExpressionTreeNormalizationService } from './expression-tree-normalization-service';
import { ExpressionTreeService } from './expression-tree-service';
import { MartinContextService } from './martin-context-service';

chai.use(sinonChai);

const FEATURE_TYPE = 'species_observation';
const FEATURE_TYPE_ID = 21;
const EXPRESSION_ID = '11111111-1111-1111-1111-111111111111';
const CONTEXT_ID = '22222222-2222-2222-2222-222222222222';
const FEATURE_IDS_SQL = 'select sf.submission_feature_id from submission_feature sf where sf.feature_type_id = ?';

const expressionTree: ExpressionTree = {
  type: 'expression',
  operator: 'AND',
  clauses: [
    {
      type: 'predicate',
      feature_property_id: 47,
      blueprint_feature_type_property_id: null,
      operator: 'GreaterThan',
      value: 5
    }
  ]
};

const normalizedExpression = {
  type: 'expression',
  operator: 'AND',
  clauses: [
    {
      type: 'predicate',
      feature_property_id: 47,
      blueprint_feature_type_property_id: null,
      operator: 'GreaterThan',
      value: 5,
      feature_property_type_id: 2,
      feature_property_type_name: 'number',
      internal_predicate: { type: 'number', operator: 'GreaterThan', value: 5 }
    }
  ]
} as NormalizedExpressionTree;

/**
 * Build a resolved context row, as the repository returns it.
 *
 * @param {Partial<ResolvedMartinContext>} [overrides]
 * @return {ResolvedMartinContext}
 */
const resolvedContext = (overrides: Partial<ResolvedMartinContext> = {}): ResolvedMartinContext => ({
  martin_context_id: CONTEXT_ID,
  expires_in_seconds: 1800,
  feature_ids_expires_in_seconds: 300,
  inserted: true,
  rebuilt: false,
  ...overrides
});

/**
 * Stub every collaborator of a mint, resolving the context the repository is to return.
 *
 * @param {ResolvedMartinContext} context
 * @return {*} The stubs, for assertions.
 */
const stubMint = (context: ResolvedMartinContext) => ({
  getFeatureTypeIdByName: sinon
    .stub(SubmissionRepository.prototype, 'getFeatureTypeIdByName')
    .resolves({ feature_type_id: FEATURE_TYPE_ID }),
  normalize: sinon.stub(ExpressionTreeNormalizationService.prototype, 'normalize').resolves(normalizedExpression),
  writeNormalizedExpressionTree: sinon
    .stub(ExpressionTreeService.prototype, 'writeNormalizedExpressionTree')
    .resolves({ expression_id: EXPRESSION_ID }),
  deleteExpiredContextsByHash: sinon.stub(MartinContextRepository.prototype, 'deleteExpiredContextsByHash').resolves(0),
  hasInaccessibleSecuredFeaturesByExpressionTree: sinon
    .stub(SearchFeatureRepository.prototype, 'hasInaccessibleSecuredFeaturesByExpressionTree')
    .resolves(true),
  buildSearchFeatureIdsSubquery: sinon
    .stub(expressionEvaluation, 'buildSearchFeatureIdsSubquery')
    .returns({ toSQL: () => ({ sql: FEATURE_IDS_SQL, bindings: [FEATURE_TYPE_ID] }) } as unknown as Knex.QueryBuilder),
  ensureLiveContext: sinon.stub(MartinContextRepository.prototype, 'ensureLiveContext').resolves(context),
  enforceLiveContextCap: sinon.stub(MartinContextRepository.prototype, 'enforceLiveContextCap').resolves(0)
});

describe('MartinContextService', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('createOrReuseMartinContext', () => {
    it('creates an anonymous browse-all context whose feature set is the search list subquery', async () => {
      const stubs = stubMint(resolvedContext());
      const { tokenTtlSeconds, contextTtlSeconds, maxLiveContexts } = getMartinConfig();
      const contextHash = computeMartinContextHash({
        expressionId: null,
        featureTypeId: FEATURE_TYPE_ID,
        systemUserId: null,
        submissionIds: null
      });

      const result = await new MartinContextService(getMockDBConnection()).createOrReuseMartinContext(
        FEATURE_TYPE,
        undefined,
        null
      );

      expect(result).to.deep.equal({
        martinContextId: CONTEXT_ID,
        expiresInSeconds: 1800,
        featureIdsExpiresInSeconds: 300,
        hasInaccessibleSecuredFeatures: true
      });
      expect(stubs.getFeatureTypeIdByName).to.have.been.calledOnceWithExactly(FEATURE_TYPE);
      expect(stubs.normalize).not.to.have.been.called;
      expect(stubs.writeNormalizedExpressionTree).not.to.have.been.called;
      expect(stubs.deleteExpiredContextsByHash).to.have.been.calledOnceWithExactly(contextHash);
      expect(stubs.hasInaccessibleSecuredFeaturesByExpressionTree).to.have.been.calledOnceWithExactly(
        FEATURE_TYPE,
        null,
        { type: 'anonymous' },
        { submissionIds: undefined }
      );
      expect(stubs.buildSearchFeatureIdsSubquery).to.have.been.calledOnce;
      const [featureType, expression, systemUserId, filters] = stubs.buildSearchFeatureIdsSubquery.firstCall.args;
      expect(featureType).to.equal(FEATURE_TYPE);
      expect(expression).to.be.null;
      expect(systemUserId).to.be.null;
      expect(filters).to.deep.equal({ submissionIds: undefined });
      expect(stubs.ensureLiveContext).to.have.been.calledOnceWithExactly(
        {
          context_hash: contextHash,
          expression_id: null,
          feature_type_id: FEATURE_TYPE_ID,
          system_user_id: null,
          submission_ids: null
        },
        FEATURE_IDS_SQL,
        [FEATURE_TYPE_ID],
        tokenTtlSeconds,
        contextTtlSeconds,
        MARTIN_FEATURE_IDS_MIN_REMAINING_SECONDS
      );
      expect(stubs.enforceLiveContextCap).to.have.been.calledOnceWithExactly(maxLiveContexts, CONTEXT_ID);
    });

    it("resolves a signed-in user's filtered search within a submission scope", async () => {
      const stubs = stubMint(resolvedContext({ inserted: false, feature_ids_expires_in_seconds: 240 }));
      const optimizedExpression = optimizeExpression(normalizedExpression);
      const contextHash = computeMartinContextHash({
        expressionId: EXPRESSION_ID,
        featureTypeId: FEATURE_TYPE_ID,
        systemUserId: 7,
        submissionIds: [3, 5]
      });

      const result = await new MartinContextService(getMockDBConnection()).createOrReuseMartinContext(
        FEATURE_TYPE,
        expressionTree,
        7,
        [5, 3, 5]
      );

      expect(result.featureIdsExpiresInSeconds).to.equal(240);
      expect(stubs.normalize).to.have.been.calledOnceWithExactly(expressionTree);
      expect(stubs.writeNormalizedExpressionTree).to.have.been.calledOnceWithExactly(normalizedExpression);
      expect(stubs.hasInaccessibleSecuredFeaturesByExpressionTree).to.have.been.calledOnceWithExactly(
        FEATURE_TYPE,
        optimizedExpression,
        { type: 'user', systemUserId: 7 },
        { submissionIds: [3, 5] }
      );
      expect(stubs.buildSearchFeatureIdsSubquery).to.have.been.calledOnceWithExactly(
        FEATURE_TYPE,
        optimizedExpression,
        7,
        { submissionIds: [3, 5] }
      );
      expect(stubs.ensureLiveContext.firstCall.args[0]).to.deep.equal({
        context_hash: contextHash,
        expression_id: EXPRESSION_ID,
        feature_type_id: FEATURE_TYPE_ID,
        system_user_id: 7,
        submission_ids: [3, 5]
      });
    });

    it('leaves the live-context cap alone when a context is reused', async () => {
      const stubs = stubMint(resolvedContext({ inserted: false }));

      await new MartinContextService(getMockDBConnection()).createOrReuseMartinContext(FEATURE_TYPE, undefined, 7);

      expect(stubs.enforceLiveContextCap).not.to.have.been.called;
    });

    it('leaves the live-context cap alone when a reused context has its feature set rebuilt', async () => {
      const stubs = stubMint(resolvedContext({ inserted: false, rebuilt: true }));

      const result = await new MartinContextService(getMockDBConnection()).createOrReuseMartinContext(
        FEATURE_TYPE,
        undefined,
        7
      );

      expect(result.martinContextId).to.equal(CONTEXT_ID);
      expect(stubs.enforceLiveContextCap).not.to.have.been.called;
    });

    it('returns the created context when creating it evicted others at the cap', async () => {
      const stubs = stubMint(resolvedContext());
      stubs.enforceLiveContextCap.resolves(2);

      const result = await new MartinContextService(getMockDBConnection()).createOrReuseMartinContext(
        FEATURE_TYPE,
        undefined,
        null
      );

      expect(result.martinContextId).to.equal(CONTEXT_ID);
      expect(stubs.enforceLiveContextCap).to.have.been.calledOnce;
    });
  });

  describe('deleteExpiredMartinContexts', () => {
    it('returns how many expired contexts were deleted', async () => {
      sinon.stub(MartinContextRepository.prototype, 'deleteExpiredContexts').resolves(3);

      expect(await new MartinContextService(getMockDBConnection()).deleteExpiredMartinContexts()).to.equal(3);
    });

    it('returns 0 when there was nothing to delete', async () => {
      sinon.stub(MartinContextRepository.prototype, 'deleteExpiredContexts').resolves(0);

      expect(await new MartinContextService(getMockDBConnection()).deleteExpiredMartinContexts()).to.equal(0);
    });
  });
});
