import { expect } from 'chai';
import sinon from 'sinon';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiConflictError } from '../errors/api-error';
import { ExpressionTree } from '../models/expression-tree';
import { NormalizedExpressionTree } from '../models/expression-tree-internal';
import { SubmissionFeatureSecurityService } from './submission-feature-security-service';

/**
 * Stub one of the request writers' repository writes.
 *
 * @param {SubmissionFeatureSecurityService} service Service whose repository is stubbed.
 * @param {string} method Write to stub.
 * @param {{ security_rule_id: number }[]} [resetRules] Rules a reset reports as changed. An add reports no refused
 *   rule, and a remove reports nothing.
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

  if (method === 'insertSubmissionFeatureSecurity') {
    return sinon.stub(repository, method).resolves([]);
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
          sinon
            .stub(service.submissionFeatureSecurityRepository, 'getSubmissionFeatureSecurityReplacedState')
            .resolves({ upload_ended: false, selection_replaced: false });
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
      sinon
        .stub(service.submissionFeatureSecurityRepository, 'getSubmissionFeatureSecurityReplacedState')
        .resolves({ upload_ended: false, selection_replaced: false });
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
        uploadLock: sinon.stub(repository, 'lockSecurityAssignmentUpload').resolves(),
        replacedState: sinon
          .stub(repository, 'getSubmissionFeatureSecurityReplacedState')
          .resolves({ upload_ended: false, selection_replaced: false }),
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
      it(`${method} limits its wait and takes the coverage lock, then the upload lock, before the write, then recomputes its rules`, async () => {
        // Verifies: call order, and which rules limit the recompute

        // Step 1: Stub the collaborators and the write
        const { service, normalize, setTimeout, lock, uploadLock, deleteEmpty, updateCoverage } =
          createStubbedService();
        const write = stubAssignmentWrite(service, method, [{ security_rule_id: 21 }, { security_rule_id: 34 }]);

        // Step 2: Run the writer
        await service[method](input);

        // Step 3: Verify the order and the arguments
        sinon.assert.callOrder(normalize, setTimeout, lock, uploadLock, write, deleteEmpty, updateCoverage);
        sinon.assert.calledOnce(setTimeout);
        sinon.assert.calledOnceWithExactly(lock, 7, 'shared');
        sinon.assert.calledOnceWithExactly(uploadLock, 'upload');
        expect(updateCoverage.args).to.deep.equal([
          [7, { submissionUploadId: 'upload', securityRuleIds: recomputedRuleIds }]
        ]);
      });

      for (const refused of ['coverage', 'upload'] as const) {
        it(`${method} writes nothing when the ${refused} lock is refused`, async () => {
          // Verifies: a refused lock reaches the caller before any assignment changes

          // Step 1: Stub the collaborators, with the lock refused
          const { service, lock, uploadLock, deleteEmpty, updateCoverage } = createStubbedService();
          const refusal = new Error('lock refused');
          (refused === 'coverage' ? lock : uploadLock).rejects(refusal);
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
    }

    it('copySubmissionFeatureSecurityToSuccessors takes the coverage lock, then the lock of each upload the copy reads or writes in the order given, before the copy, recomputes the upload and waits without a limit', async () => {
      // Verifies: call order, the baseline uploads' locks, every rule of the successor upload recomputed, and no
      // lock timeout in a job

      // Step 1: Stub the collaborators and the copy. The successor sorts between its two baseline uploads.
      const { service, setTimeout, lock, uploadLock, deleteEmpty, updateCoverage } = createStubbedService();
      const lockUploads = sinon
        .stub(service.submissionFeatureSecurityRepository, 'getSubmissionFeatureSecurityCopyLockUploads')
        .resolves([
          { submission_upload_id: 'baseline-a' },
          { submission_upload_id: 'successor' },
          { submission_upload_id: 'baseline-z' }
        ]);
      const copy = sinon
        .stub(service.submissionFeatureSecurityRepository, 'copySubmissionFeatureSecurityToSuccessors')
        .resolves([]);

      // Step 2: Copy to the successor upload
      await service.copySubmissionFeatureSecurityToSuccessors(7, 'successor', 'baseline');

      // Step 3: Verify the order and the arguments
      sinon.assert.callOrder(lock, lockUploads, uploadLock, copy, deleteEmpty, updateCoverage);
      sinon.assert.calledOnceWithExactly(deleteEmpty, 'successor');
      sinon.assert.calledOnceWithExactly(lock, 7, 'shared');
      sinon.assert.calledOnceWithExactly(lockUploads, 'successor', 'baseline');
      expect(uploadLock.args).to.deep.equal([['baseline-a'], ['successor'], ['baseline-z']]);
      expect(uploadLock.lastCall.calledBefore(copy.firstCall)).to.equal(true);
      sinon.assert.calledOnceWithExactly(copy, 'successor', 'baseline');
      sinon.assert.calledOnceWithExactly(updateCoverage, 7, { submissionUploadId: 'successor' });
      sinon.assert.notCalled(setTimeout);
    });

    it('copySubmissionFeatureSecurityToSuccessors from the published features locks and copies by the published features', async () => {
      // Verifies: approval's copy names the same source to the lock query and to the copy

      // Step 1: Stub the collaborators and the copy
      const { service, lock, uploadLock, updateCoverage } = createStubbedService();
      const lockUploads = sinon
        .stub(service.submissionFeatureSecurityRepository, 'getSubmissionFeatureSecurityCopyLockUploads')
        .resolves([{ submission_upload_id: 'published' }, { submission_upload_id: 'successor' }]);
      const copy = sinon
        .stub(service.submissionFeatureSecurityRepository, 'copySubmissionFeatureSecurityToSuccessors')
        .resolves([]);

      // Step 2: Copy to the successor upload from the published features
      await service.copySubmissionFeatureSecurityToSuccessors(7, 'successor', 'published');

      // Step 3: Verify the order and the source
      sinon.assert.callOrder(lock, lockUploads, uploadLock, copy, updateCoverage);
      sinon.assert.calledOnceWithExactly(lockUploads, 'successor', 'published');
      expect(uploadLock.args).to.deep.equal([['published'], ['successor']]);
      sinon.assert.calledOnceWithExactly(copy, 'successor', 'published');
    });

    it('copySubmissionFeatureSecurityToSuccessors copies nothing when the lock of a baseline upload is refused', async () => {
      // Verifies: a refused baseline lock reaches the caller before the copy reads anything

      // Step 1: Stub the collaborators, with the second upload lock refused
      const { service, uploadLock, updateCoverage } = createStubbedService();
      sinon
        .stub(service.submissionFeatureSecurityRepository, 'getSubmissionFeatureSecurityCopyLockUploads')
        .resolves([{ submission_upload_id: 'baseline-a' }, { submission_upload_id: 'successor' }]);
      const refusal = new Error('lock refused');
      uploadLock.onSecondCall().rejects(refusal);
      const copy = sinon
        .stub(service.submissionFeatureSecurityRepository, 'copySubmissionFeatureSecurityToSuccessors')
        .resolves([]);

      // Step 2: Run the copy
      let thrown: unknown;
      try {
        await service.copySubmissionFeatureSecurityToSuccessors(7, 'successor', 'baseline');
      } catch (error) {
        thrown = error;
      }

      // Step 3: Verify the error and that nothing was copied
      expect(thrown).to.equal(refusal);
      sinon.assert.notCalled(copy);
      sinon.assert.notCalled(updateCoverage);
    });

    it('insertScreenedSubmissionFeatureSecurity takes the coverage lock, then the upload lock, before the write, deletes empty rows, recomputes the upload and waits without a limit', async () => {
      // Verifies: call order, every rule of the upload recomputed, no lock timeout in a job, and the write's counts

      // Step 1: Stub the collaborators and the write
      const { service, setTimeout, lock, uploadLock, deleteEmpty, updateCoverage } = createStubbedService();
      const counts = { matched_feature_count: 3, inserted_count: 2 };
      const write = sinon
        .stub(service.submissionFeatureSecurityRepository, 'insertScreenedSubmissionFeatureSecurity')
        .resolves({ ...counts, refused_rule_ids: [] });
      const screened = {
        submissionId: 7,
        submissionUploadId: 'upload',
        rules: [{ securityRuleId: 8, expression: normalizedExpression }],
        submissionUploadSecurityId: 99
      };

      // Step 2: Assign the screened rules
      const result = await service.insertScreenedSubmissionFeatureSecurity(screened);

      // Step 3: Verify the order, the arguments and the counts, which later steps do not replace
      sinon.assert.callOrder(lock, uploadLock, write, deleteEmpty, updateCoverage);
      sinon.assert.calledOnceWithExactly(lock, 7, 'shared');
      sinon.assert.calledOnceWithExactly(uploadLock, 'upload');
      sinon.assert.calledOnceWithExactly(write, screened);
      sinon.assert.calledOnceWithExactly(deleteEmpty, 'upload');
      sinon.assert.calledOnceWithExactly(updateCoverage, 7, { submissionUploadId: 'upload' });
      sinon.assert.notCalled(setTimeout);
      expect(result).to.deep.equal(counts);
    });

    describe('a write the repository refuses because an assignment row would need two date pairs', () => {
      /** Run a writer and return what it throws. */
      async function catchError(run: () => Promise<unknown>): Promise<unknown> {
        try {
          await run();
        } catch (error) {
          return error;
        }
        return undefined;
      }

      for (const { title, featureScope, state } of [
        {
          title: 'features named by identifier that a newer upload replaced',
          featureScope: { submissionFeatureIds: [12, 13, 14] },
          state: { upload_ended: false, selection_replaced: true }
        },
        {
          title: 'a selection by expression on an upload a newer upload replaced part of',
          featureScope: { expression },
          state: { upload_ended: false, selection_replaced: true }
        },
        {
          title: 'a selection by expression on an upload whose features have all ended',
          featureScope: { expression },
          state: { upload_ended: true, selection_replaced: false }
        }
      ]) {
        it(`insertSubmissionFeatureSecurity refuses ${title}, under the upload lock and before the write`, async () => {
          // Verifies: an add a newer upload has overtaken is a 409, not a success that saved nothing

          // Step 1: Stub the collaborators, with the replaced state under test
          const { service, uploadLock, replacedState, deleteEmpty, updateCoverage } = createStubbedService();
          replacedState.resolves(state);
          const write = sinon.stub(service.submissionFeatureSecurityRepository, 'insertSubmissionFeatureSecurity');

          // Step 2: Run the add
          const thrown = await catchError(() => service.insertSubmissionFeatureSecurity({ ...input, featureScope }));

          // Step 3: Verify the error, that the state was read under the lock, and that nothing was written
          expect(thrown).to.be.instanceOf(ApiConflictError);
          expect((thrown as ApiConflictError).errors).to.deep.equal([
            { uploadEnded: state.upload_ended, selectionReplaced: state.selection_replaced }
          ]);
          sinon.assert.calledOnceWithExactly(
            replacedState,
            'upload',
            'submissionFeatureIds' in featureScope ? featureScope.submissionFeatureIds : undefined
          );
          sinon.assert.callOrder(uploadLock, replacedState);
          sinon.assert.notCalled(write);
          sinon.assert.notCalled(deleteEmpty);
          sinon.assert.notCalled(updateCoverage);
        });
      }

      it('insertSubmissionFeatureSecurity throws a conflict naming the rules once each, and recomputes nothing', async () => {
        // Verifies: the refusal is a 409 and no later step of the writer runs

        // Step 1: Stub the collaborators, with the write refusing rule 9 twice and rule 8 once
        const { service, deleteEmpty, updateCoverage } = createStubbedService();
        sinon
          .stub(service.submissionFeatureSecurityRepository, 'insertSubmissionFeatureSecurity')
          .resolves([{ security_rule_id: 9 }, { security_rule_id: 8 }, { security_rule_id: 9 }]);

        // Step 2: Run the add
        const thrown = await catchError(() => service.insertSubmissionFeatureSecurity(input));

        // Step 3: Verify the error and that nothing followed the write
        expect(thrown).to.be.instanceOf(ApiConflictError);
        expect((thrown as ApiConflictError).errors).to.deep.equal([{ securityRuleIds: [8, 9] }]);
        sinon.assert.notCalled(deleteEmpty);
        sinon.assert.notCalled(updateCoverage);
      });

      it('insertScreenedSubmissionFeatureSecurity throws a conflict and recomputes nothing', async () => {
        // Verifies: the screening job fails when the write is refused

        // Step 1: Stub the collaborators, with the write refusing rule 8
        const { service, deleteEmpty, updateCoverage } = createStubbedService();
        sinon
          .stub(service.submissionFeatureSecurityRepository, 'insertScreenedSubmissionFeatureSecurity')
          .resolves({ matched_feature_count: 3, inserted_count: 2, refused_rule_ids: [8] });

        // Step 2: Run the screening write
        const thrown = await catchError(() =>
          service.insertScreenedSubmissionFeatureSecurity({
            submissionId: 7,
            submissionUploadId: 'upload',
            rules: [{ securityRuleId: 8, expression: normalizedExpression }],
            submissionUploadSecurityId: 99
          })
        );

        // Step 3: Verify the error and that nothing followed the write
        expect(thrown).to.be.instanceOf(ApiConflictError);
        expect((thrown as ApiConflictError).errors).to.deep.equal([{ securityRuleIds: [8] }]);
        sinon.assert.notCalled(deleteEmpty);
        sinon.assert.notCalled(updateCoverage);
      });

      it('copySubmissionFeatureSecurityToSuccessors throws a conflict and recomputes nothing', async () => {
        // Verifies: the reconciliation job fails when the copy is refused

        // Step 1: Stub the collaborators, with the copy refusing rule 8
        const { service, updateCoverage } = createStubbedService();
        sinon
          .stub(service.submissionFeatureSecurityRepository, 'getSubmissionFeatureSecurityCopyLockUploads')
          .resolves([{ submission_upload_id: 'successor' }]);
        sinon
          .stub(service.submissionFeatureSecurityRepository, 'copySubmissionFeatureSecurityToSuccessors')
          .resolves([{ security_rule_id: 8 }]);

        // Step 2: Run the copy
        const thrown = await catchError(() =>
          service.copySubmissionFeatureSecurityToSuccessors(7, 'successor', 'baseline')
        );

        // Step 3: Verify the error and that nothing followed the copy
        expect(thrown).to.be.instanceOf(ApiConflictError);
        expect((thrown as ApiConflictError).errors).to.deep.equal([{ securityRuleIds: [8] }]);
        sinon.assert.notCalled(updateCoverage);
      });
    });

    it('lockSubmissionFeatureSecurityForFeatureDelete takes only the upload lock, without a limit, then reads the rules', async () => {
      // Verifies: call order, no coverage lock, which could deadlock with a writer, and no lock timeout in a job

      // Step 1: Stub the collaborators, with no rule on the features
      const { service, setTimeout, lock, uploadLock } = createStubbedService();
      const readRules = sinon
        .stub(service.submissionFeatureSecurityRepository, 'getUnpublishedSubmissionFeatureSecurityRules')
        .resolves([]);

      // Step 2: Run the guard
      await service.lockSubmissionFeatureSecurityForFeatureDelete('upload');

      // Step 3: Verify the order and the arguments
      sinon.assert.callOrder(uploadLock, readRules);
      sinon.assert.calledOnceWithExactly(uploadLock, 'upload');
      sinon.assert.calledOnceWithExactly(readRules, 'upload');
      sinon.assert.notCalled(lock);
      sinon.assert.notCalled(setTimeout);
    });

    it('lockSubmissionFeatureSecurityForFeatureDelete throws a conflict that names each rule once', async () => {
      // Verifies: a rule on a feature refuses the delete, and a rule from two sources is reported once

      // Step 1: Stub the collaborators, with rule 9 assigned by two sources
      const { service } = createStubbedService();
      sinon
        .stub(service.submissionFeatureSecurityRepository, 'getUnpublishedSubmissionFeatureSecurityRules')
        .resolves([{ security_rule_id: 9 }, { security_rule_id: 8 }, { security_rule_id: 9 }]);

      // Step 2: Run the guard
      let thrown: unknown;
      try {
        await service.lockSubmissionFeatureSecurityForFeatureDelete('upload');
      } catch (error) {
        thrown = error;
      }

      // Step 3: Verify the error
      expect(thrown).to.be.instanceOf(ApiConflictError);
      expect((thrown as ApiConflictError).errors).to.deep.equal([{ securityRuleIds: [8, 9] }]);
    });

    it('recomputeSecurityCoverageForSubmission locks exclusively, then recomputes every row, and waits without a limit', async () => {
      // Verifies: call order, the lock mode, a recompute limited to no upload or rule, and no lock timeout in a job

      // Step 1: Stub the collaborators
      const { service, setTimeout, lock, uploadLock, updateCoverage } = createStubbedService();

      // Step 2: Recompute the submission
      await service.recomputeSecurityCoverageForSubmission(7);

      // Step 3: Verify the order and the arguments
      sinon.assert.callOrder(lock, updateCoverage);
      sinon.assert.calledOnceWithExactly(lock, 7, 'exclusive');
      sinon.assert.calledOnceWithExactly(updateCoverage, 7);
      // The exclusive coverage lock keeps every writer out, so the job needs no upload's assignment lock.
      sinon.assert.notCalled(uploadLock);
      sinon.assert.notCalled(setTimeout);
    });
  });
});
