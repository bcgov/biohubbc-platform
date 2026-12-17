import { expect } from 'chai';
import sinon from 'sinon';
import { getMockDBConnection } from '../__mocks__/db';
import { ExpressionTree } from '../models/expression-tree';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { SubmissionFeatureSecurityService } from './submission-feature-security-service';

/**
 * Stub one of the request writers' repository writes.
 *
 * @param {SubmissionFeatureSecurityService} service Service whose repository is stubbed.
 * @param {string} method Write to stub.
 * @param {{ security_rule_id: number }[]} [resetRules] Rules a reset reports as changed. The other writes report none.
 * @returns {sinon.SinonStub} The stubbed write.
 */
function stubAssignmentWrite(
  service: SubmissionFeatureSecurityService,
  method:
    | 'insertSubmissionFeatureSecurity'
    | 'deleteSubmissionFeatureSecurityRules'
    | 'deleteSubmissionFeatureSecurity',
  resetRules: { security_rule_id: number }[] = []
): sinon.SinonStub {
  const repository = service.submissionFeatureSecurityRepository;

  if (method === 'deleteSubmissionFeatureSecurity') {
    return sinon.stub(repository, method).resolves(resetRules);
  }

  return sinon.stub(repository, method).resolves();
}

describe('SubmissionFeatureSecurityService assignment-state scope', () => {
  afterEach(() => sinon.restore());

  const expression: ExpressionTree = {
    type: 'expression',
    operator: 'AND',
    clauses: [
      { type: 'predicate', feature_property_id: 1, blueprint_feature_type_property_id: null, operator: 'Exists' }
    ]
  };
  const normalizedExpression: NormalizedExpressionTree = {
    type: 'expression',
    operator: 'AND',
    clauses: []
  };
  const pagination = { page: 1, limit: 10 };

  for (const submissionFeatureIds of [undefined, [], [12]]) {
    for (const filterExpression of [undefined, expression]) {
      it(`resolves IDs ${JSON.stringify(submissionFeatureIds)} and expression ${Boolean(
        filterExpression
      )} before querying`, async () => {
        const service = new SubmissionFeatureSecurityService(getMockDBConnection());
        const normalize = sinon
          .stub(service.expressionTreeNormalizationService, 'normalize')
          .resolves(normalizedExpression);
        const query = sinon
          .stub(service.submissionFeatureSecurityRepository, 'getSubmissionFeatureSecuritySelectedRules')
          .resolves({ rules: [], total: 0 });

        await service.getSubmissionFeatureSecuritySelectedRules(
          7,
          'upload',
          {
            keyword: 'sensitive',
            submissionFeatureIds,
            expression: filterExpression
          },
          pagination
        );

        const explicitIds = submissionFeatureIds?.length ? submissionFeatureIds : undefined;
        const usesExpression = !explicitIds && Boolean(filterExpression);
        if (usesExpression) {
          sinon.assert.calledOnceWithExactly(normalize, expression);
        } else {
          sinon.assert.notCalled(normalize);
        }
        let featureScope = {};
        if (explicitIds) {
          featureScope = { submissionFeatureIds: explicitIds };
        } else if (usesExpression) {
          featureScope = { expression: normalizedExpression };
        }
        sinon.assert.calledOnceWithExactly(
          query,
          7,
          'upload',
          {
            ...featureScope,
            keyword: 'sensitive'
          },
          pagination
        );
        expect(query.firstCall.args[2].submissionFeatureIds).not.to.deep.equal([]);
      });
    }
  }
  for (const method of [
    'insertSubmissionFeatureSecurity',
    'deleteSubmissionFeatureSecurityRules',
    'deleteSubmissionFeatureSecurity'
  ] as const) {
    for (const submissionFeatureIds of [undefined, [], [12]]) {
      for (const scopeExpression of [undefined, expression]) {
        it(`${method} normalizes IDs ${JSON.stringify(submissionFeatureIds)} and expression ${Boolean(
          scopeExpression
        )}`, async () => {
          const service = new SubmissionFeatureSecurityService(getMockDBConnection());
          const normalize = sinon
            .stub(service.expressionTreeNormalizationService, 'normalize')
            .resolves(normalizedExpression);
          const mutate = stubAssignmentWrite(service, method);
          const deleteEmpty = sinon
            .stub(service.submissionFeatureSecurityRepository, 'deleteEmptySubmissionUploadSecurityAssignments')
            .resolves();
          const input = {
            submissionId: 7,
            submissionUploadId: 'upload',
            featureScope: { submissionFeatureIds, expression: scopeExpression },
            securityRuleIds: [8],
            submissionUploadReviewId: 'review'
          };

          await service[method](input);

          let featureScope = {};
          if (submissionFeatureIds?.length) {
            featureScope = { submissionFeatureIds };
            sinon.assert.notCalled(normalize);
          } else if (scopeExpression) {
            featureScope = { expression: normalizedExpression };
            sinon.assert.calledOnceWithExactly(normalize, expression);
          } else {
            sinon.assert.notCalled(normalize);
          }
          // The three repository methods take different inputs, so the stub is a union that sinon's
          // typed assertions cannot accept; compare the recorded call instead.
          expect(mutate.callCount).to.equal(1);
          expect(mutate.firstCall.args).to.deep.equal([{ ...input, featureScope }]);
          // The write can leave a bitmap row empty; the empty rows of the upload are deleted after it.
          sinon.assert.calledOnceWithExactly(deleteEmpty, 'upload');
          sinon.assert.callOrder(mutate, deleteEmpty);
        });
      }
    }

    it(`${method} deletes no bitmap row when the write fails`, async () => {
      const service = new SubmissionFeatureSecurityService(getMockDBConnection());
      sinon.stub(service.submissionFeatureSecurityRepository, method).rejects(new Error('write failed'));
      const deleteEmpty = sinon
        .stub(service.submissionFeatureSecurityRepository, 'deleteEmptySubmissionUploadSecurityAssignments')
        .resolves();

      let thrown: unknown;
      try {
        await service[method]({
          submissionId: 7,
          submissionUploadId: 'upload',
          featureScope: { submissionFeatureIds: [12] },
          securityRuleIds: [8],
          submissionUploadReviewId: 'review'
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.be.instanceOf(Error).with.property('message', 'write failed');
      sinon.assert.notCalled(deleteEmpty);
    });
  }

  describe('security coverage', () => {
    const input = {
      submissionId: 7,
      submissionUploadId: 'upload',
      featureScope: { expression },
      securityRuleIds: [8, 9],
      submissionUploadReviewId: 'review'
    };

    /** Create a service with every collaborator of the assignment writers stubbed. */
    function createStubbedService() {
      const service = new SubmissionFeatureSecurityService(getMockDBConnection());
      const repository = service.submissionFeatureSecurityRepository;
      return {
        service,
        normalize: sinon.stub(service.expressionTreeNormalizationService, 'normalize').resolves(normalizedExpression),
        setTimeout: sinon.stub(repository, 'setSecurityCoverageLockTimeout').resolves(),
        lock: sinon.stub(repository, 'lockSecurityCoverage').resolves(),
        deleteEmpty: sinon.stub(repository, 'deleteEmptySubmissionUploadSecurityAssignments').resolves(),
        updateCoverage: sinon.stub(repository, 'updateSecurityCoverage').resolves()
      };
    }

    // An add and a remove recompute the rules they were asked for, changed or not. A reset names no rules, so it
    // recomputes the ones the delete reports.
    const requestWriters = [
      { method: 'insertSubmissionFeatureSecurity', recomputedRuleIds: [8, 9] },
      { method: 'deleteSubmissionFeatureSecurityRules', recomputedRuleIds: [8, 9] },
      { method: 'deleteSubmissionFeatureSecurity', recomputedRuleIds: [21, 34] }
    ] as const;

    for (const { method, recomputedRuleIds } of requestWriters) {
      it(`${method} limits its wait and locks before the write, then recomputes its rules`, async () => {
        // Verifies: call order, and which rules limit the recompute

        // Step 1: Stub the collaborators and the write
        const { service, normalize, setTimeout, lock, deleteEmpty, updateCoverage } = createStubbedService();
        const write = stubAssignmentWrite(service, method, [{ security_rule_id: 21 }, { security_rule_id: 34 }]);

        // Step 2: Run the writer
        await service[method](input);

        // Step 3: Verify the order and the arguments
        sinon.assert.callOrder(normalize, setTimeout, lock, write, deleteEmpty, updateCoverage);
        sinon.assert.calledOnce(setTimeout);
        sinon.assert.calledOnceWithExactly(lock, 7, 'shared');
        expect(updateCoverage.args).to.deep.equal([
          [7, { submissionUploadId: 'upload', securityRuleIds: recomputedRuleIds }]
        ]);
      });

      it(`${method} writes nothing when the coverage lock is refused`, async () => {
        // Verifies: a refused lock reaches the caller before any assignment changes

        // Step 1: Stub the collaborators, with the lock refused
        const { service, lock, deleteEmpty, updateCoverage } = createStubbedService();
        const refusal = new Error('lock refused');
        lock.rejects(refusal);
        const write = stubAssignmentWrite(service, method);

        // Step 2: Run the writer
        let thrown: unknown;
        try {
          await service[method](input);
        } catch (error) {
          thrown = error;
        }

        // Step 3: Verify the error and that nothing was written
        expect(thrown).to.equal(refusal);
        sinon.assert.notCalled(write);
        sinon.assert.notCalled(deleteEmpty);
        sinon.assert.notCalled(updateCoverage);
      });
    }

    it('copySubmissionFeatureSecurityToSuccessors locks before the copy, recomputes the upload and waits without a limit', async () => {
      // Verifies: call order, every rule of the successor upload recomputed, and no lock timeout in a job

      // Step 1: Stub the collaborators and the copy
      const { service, setTimeout, lock, updateCoverage } = createStubbedService();
      const copy = sinon
        .stub(service.submissionFeatureSecurityRepository, 'copySubmissionFeatureSecurityToSuccessors')
        .resolves();

      // Step 2: Copy to the successor upload
      await service.copySubmissionFeatureSecurityToSuccessors(7, 'successor');

      // Step 3: Verify the order and the arguments
      sinon.assert.callOrder(lock, copy, updateCoverage);
      sinon.assert.calledOnceWithExactly(lock, 7, 'shared');
      sinon.assert.calledOnceWithExactly(copy, 'successor');
      sinon.assert.calledOnceWithExactly(updateCoverage, 7, { submissionUploadId: 'successor' });
      sinon.assert.notCalled(setTimeout);
    });

    it('insertScreenedSubmissionFeatureSecurity locks before the write, deletes empty rows, recomputes the upload and waits without a limit', async () => {
      // Verifies: call order, every rule of the upload recomputed, no lock timeout in a job, and the write's counts

      // Step 1: Stub the collaborators and the write
      const { service, setTimeout, lock, deleteEmpty, updateCoverage } = createStubbedService();
      const counts = { matched_feature_count: 3, inserted_count: 2 };
      const write = sinon
        .stub(service.submissionFeatureSecurityRepository, 'insertScreenedSubmissionFeatureSecurity')
        .resolves(counts);
      const screened = {
        submissionId: 7,
        submissionUploadId: 'upload',
        rules: [{ securityRuleId: 8, expression: normalizedExpression }],
        submissionUploadSecurityId: 99
      };

      // Step 2: Assign the screened rules
      const result = await service.insertScreenedSubmissionFeatureSecurity(screened);

      // Step 3: Verify the order, the arguments and the counts, which later steps do not replace
      sinon.assert.callOrder(lock, write, deleteEmpty, updateCoverage);
      sinon.assert.calledOnceWithExactly(lock, 7, 'shared');
      sinon.assert.calledOnceWithExactly(write, screened);
      sinon.assert.calledOnceWithExactly(deleteEmpty, 'upload');
      sinon.assert.calledOnceWithExactly(updateCoverage, 7, { submissionUploadId: 'upload' });
      sinon.assert.notCalled(setTimeout);
      expect(result).to.equal(counts);
    });

    it('recomputeSecurityCoverageForSubmission locks exclusively, then recomputes every row, and waits without a limit', async () => {
      // Verifies: call order, the lock mode, a recompute limited to no upload or rule, and no lock timeout in a job

      // Step 1: Stub the collaborators
      const { service, setTimeout, lock, updateCoverage } = createStubbedService();

      // Step 2: Recompute the submission
      await service.recomputeSecurityCoverageForSubmission(7);

      // Step 3: Verify the order and the arguments
      sinon.assert.callOrder(lock, updateCoverage);
      sinon.assert.calledOnceWithExactly(lock, 7, 'exclusive');
      sinon.assert.calledOnceWithExactly(updateCoverage, 7);
      sinon.assert.notCalled(setTimeout);
    });
  });
});
