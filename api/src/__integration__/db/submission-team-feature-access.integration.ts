import { expect } from 'chai';
import { randomUUID } from 'crypto';
import sinon from 'sinon';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { SubmissionFeaturePage } from '../../models/submission';
import { TeamAuthorizationRepository } from '../../repositories/authorization/team-authorization-repository';
import { SubmissionFeaturePropertyRepository } from '../../repositories/submission-feature-property-repository';
import { SubmissionFeatureRepository } from '../../repositories/submission-feature-repository';
import { SecurityScopeService } from '../../services/access-policy/security-scope-service';
import { SubmissionFeatureClosureService } from '../../services/submission-feature-closure-service';
import { SubmissionFeatureService } from '../../services/submission-feature-service';
import { SubmissionService } from '../../services/submission-service';
import { decodeSearchFeatureCursor } from '../../utils/pagination';
import {
  createBlueprintFeatureTypeProperty,
  insertSubmissionFeaturePropertyFeature
} from '../helpers/test-feature-property-helpers';
import { createTestFeature } from '../helpers/test-submission-helpers';

const PAGINATION = { limit: 25, sort: 'submission_feature_id', order: 'asc' as const };

/**
 * A submission's team reads every feature of the submission by membership, whatever its lifecycle or security. The
 * access policy created with the submission is for search and downloads. Fixtures roll back per test.
 */
describe('Submission team feature access (integration)', function () {
  this.timeout(20000);
  let connection: IDBConnection;
  let submissionId: number;
  let teamId: string;

  before(() => initDBPool(defaultPoolConfig));

  beforeEach(async () => {
    sinon
      .stub(SecurityScopeService.dependencies, 'publishComputeScopeAnchorsJob')
      .resolves({ status: 'published', jobId: 'stub-job-id' });

    connection = getAPIUserDBConnection();
    await connection.open();

    await connection.sql(SQL`
      INSERT INTO contributor (client_id, description)
      SELECT 'SIMS', 'Integration test contributor'
      WHERE NOT EXISTS (SELECT 1 FROM contributor WHERE client_id = 'SIMS' AND record_end_date IS NULL);
    `);
    const contributor = await connection.sql(SQL`
      SELECT contributor_id FROM contributor WHERE client_id = 'SIMS' AND record_end_date IS NULL LIMIT 1;
    `);

    const created = await new SubmissionService(connection).insertSubmissionRecord({
      uuid: randomUUID(),
      system_user_id: connection.systemUserId(),
      contributor_id: contributor.rows[0].contributor_id,
      name: 'Team Access Submission',
      description: 'description',
      comment: 'comment',
      default_blueprint_id: null
    });
    submissionId = created.submission_id;

    const submission = await connection.sql(SQL`SELECT team_id FROM submission WHERE submission_id = ${submissionId};`);
    teamId = submission.rows[0].team_id;
  });

  afterEach(async () => {
    sinon.restore();
    await connection.rollback();
    connection.release();
  });

  /**
   * Create a published feature and return its id and upload.
   */
  const createFeature = async (featureTypeName = 'survey') => {
    const submissionFeatureId = await createTestFeature(connection, submissionId, featureTypeName, {});
    const row = await connection.sql(SQL`
      SELECT submission_upload_id FROM submission_feature WHERE submission_feature_id = ${submissionFeatureId};
    `);
    return { submissionFeatureId, submissionUploadId: row.rows[0].submission_upload_id as string };
  };

  it("grants the new submission's team an approved policy over the whole submission", async () => {
    const grant = await connection.sql(SQL`
      SELECT p.status, ss.urn_submission_id, ss.urn_feature_type, ss.urn_feature_id
      FROM team_policy tp
      JOIN policy p ON p.policy_id = tp.policy_id
      JOIN policy_statement ps ON ps.policy_id = p.policy_id
      JOIN security_scope ss ON ss.security_scope_id = ps.security_scope_id
      JOIN team_security_scope tss ON tss.team_id = tp.team_id AND tss.security_scope_id = ss.security_scope_id
      WHERE tp.team_id = ${teamId} AND tp.record_end_date IS NULL;
    `);

    expect(grant.rows).to.eql([
      { status: 'approved', urn_submission_id: String(submissionId), urn_feature_type: '*', urn_feature_id: '*' }
    ]);
  });

  it('lists published features by lifecycle and unreviewed features only through their upload', async () => {
    const current = await createFeature();
    const superseded = await createFeature();
    const unreviewed = await createFeature();

    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${current.submissionFeatureId}, record_end_date = now()
      WHERE submission_feature_id = ${superseded.submissionFeatureId};
    `);
    await connection.sql(SQL`
      UPDATE submission_feature SET record_effective_date = NULL
      WHERE submission_feature_id = ${unreviewed.submissionFeatureId};
    `);

    const repository = new SubmissionFeatureRepository(connection);
    const ids = (rows: { submission_feature_id: number }[]) => rows.map((row) => row.submission_feature_id);

    expect(
      ids(
        await repository.getSubmissionFeatures(
          submissionId,
          { lifecycle: 'current', featureTypeName: 'survey' },
          PAGINATION
        )
      )
    ).to.eql([current.submissionFeatureId]);
    expect(
      ids(
        await repository.getSubmissionFeatures(
          submissionId,
          { lifecycle: 'superseded', featureTypeName: 'survey' },
          PAGINATION
        )
      )
    ).to.eql([superseded.submissionFeatureId]);
    expect(
      ids(
        await repository.getSubmissionFeatures(
          submissionId,
          { lifecycle: 'all', featureTypeName: 'survey' },
          PAGINATION
        )
      ).sort((a, b) => a - b)
    ).to.eql([current.submissionFeatureId, superseded.submissionFeatureId].sort((a, b) => a - b));

    expect(
      ids(
        await repository.getSubmissionUploadFeatures(
          submissionId,
          unreviewed.submissionUploadId,
          { featureTypeName: 'survey' },
          PAGINATION
        )
      )
    ).to.eql([unreviewed.submissionFeatureId]);
    expect(
      ids(
        await repository.getSubmissionUploadFeatures(
          submissionId,
          superseded.submissionUploadId,
          { featureTypeName: 'survey' },
          PAGINATION
        )
      )
    ).to.eql([superseded.submissionFeatureId]);
  });

  it('filters each list and its count by feature type, and lists the types each list holds', async () => {
    const survey = await createFeature('survey');
    const observation = await createFeature('species_observation');
    const unreviewed = await createFeature('animal');

    // Secured and without a policy grant: neither may hide a type from the team's lists.
    await connection.sql(SQL`
      INSERT INTO submission_feature_security (submission_feature_id, security_rule_id, record_effective_date)
      SELECT ${observation.submissionFeatureId}, security_rule_id, now()
      FROM security_rule WHERE record_end_date IS NULL LIMIT 1;
    `);
    await connection.sql(SQL`DELETE FROM team_security_scope WHERE team_id = ${teamId};`);
    await connection.sql(SQL`
      UPDATE submission_feature
      SET record_effective_date = NULL, submission_upload_id = ${observation.submissionUploadId}
      WHERE submission_feature_id = ${unreviewed.submissionFeatureId};
    `);

    const repository = new SubmissionFeatureRepository(connection);
    const ids = (rows: { submission_feature_id: number }[]) => rows.map((row) => row.submission_feature_id);
    const observations = { lifecycle: 'current' as const, featureTypeName: 'species_observation' };

    expect(ids(await repository.getSubmissionFeatures(submissionId, observations, PAGINATION))).to.eql([
      observation.submissionFeatureId
    ]);

    // Published and current only: the unreviewed animal is not a type of the submission's list.
    expect(await repository.getSubmissionFeatureTypes(submissionId, 'current')).to.eql([
      { feature_type_name: 'species_observation', count: 1 },
      { feature_type_name: 'survey', count: 1 }
    ]);

    // Every lifecycle stage: the upload's list holds its published observation and its unreviewed animal.
    const uploadId = observation.submissionUploadId;
    expect(await repository.getSubmissionUploadFeatureTypes(submissionId, uploadId)).to.eql([
      { feature_type_name: 'animal', count: 1 },
      { feature_type_name: 'species_observation', count: 1 }
    ]);
    expect(
      ids(
        await repository.getSubmissionUploadFeatures(submissionId, uploadId, { featureTypeName: 'animal' }, PAGINATION)
      )
    ).to.eql([unreviewed.submissionFeatureId]);

    expect(await repository.getSubmissionUploadFeatureTypes(submissionId + 100000, uploadId)).to.eql([]);
    expect(await repository.getSubmissionUploadFeatureTypes(submissionId, survey.submissionUploadId)).to.eql([
      { feature_type_name: 'survey', count: 1 }
    ]);
  });

  it('authorizes members of the submission team, and no longer once their membership ends', async () => {
    const repository = new TeamAuthorizationRepository(connection);
    const userId = connection.systemUserId();

    expect(await repository.findTeamMembershipBySubmissionId(userId, submissionId)).not.to.be.null;
    expect(await repository.findTeamMembershipBySubmissionId(userId + 100000, submissionId)).to.be.null;

    await connection.sql(SQL`UPDATE team_member SET record_end_date = now() WHERE team_id = ${teamId};`);

    expect(await repository.findTeamMembershipBySubmissionId(userId, submissionId)).to.be.null;
  });

  it('does not authorize a holder of a policy over every submission who is not in the team', async () => {
    const scope = await connection.sql(SQL`
      INSERT INTO security_scope (scope_hash, urn_submission_id, urn_feature_type, urn_feature_id)
      VALUES (encode(sha256('urn:*:*:*'::bytea), 'hex'), '*', '*', '*')
      ON CONFLICT (scope_hash) DO UPDATE SET scope_hash = EXCLUDED.scope_hash
      RETURNING security_scope_id;
    `);
    await connection.sql(SQL`
      INSERT INTO team_security_scope (team_id, security_scope_id)
      VALUES (${teamId}, ${scope.rows[0].security_scope_id});
    `);
    const otherTeam = await connection.sql(SQL`
      INSERT INTO team (name, description, create_user)
      VALUES (${`Other Team ${randomUUID()}`}, 'Not the submission team', ${connection.systemUserId()})
      RETURNING team_id;
    `);
    await connection.sql(SQL`
      UPDATE submission SET team_id = ${otherTeam.rows[0].team_id} WHERE submission_id = ${submissionId};
    `);

    const membership = await new TeamAuthorizationRepository(connection).findTeamMembershipBySubmissionId(
      connection.systemUserId(),
      submissionId
    );

    expect(membership).to.be.null;
  });

  it("keeps listing secured features after the team's policy grant is revoked", async () => {
    const current = await createFeature();
    await connection.sql(SQL`
      INSERT INTO submission_feature_security (submission_feature_id, security_rule_id, record_effective_date)
      SELECT ${current.submissionFeatureId}, security_rule_id, now()
      FROM security_rule WHERE record_end_date IS NULL LIMIT 1;
    `);
    await connection.sql(SQL`DELETE FROM team_security_scope WHERE team_id = ${teamId};`);

    const repository = new SubmissionFeatureRepository(connection);
    const listed = await repository.getSubmissionFeatures(
      submissionId,
      { lifecycle: 'all', featureTypeName: 'survey' },
      PAGINATION
    );
    const uploadListed = await repository.getSubmissionUploadFeatures(
      submissionId,
      current.submissionUploadId,
      { featureTypeName: 'survey' },
      PAGINATION
    );

    expect(listed.map((row) => row.submission_feature_id)).to.eql([current.submissionFeatureId]);
    expect(uploadListed.map((row) => row.submission_feature_id)).to.eql([current.submissionFeatureId]);
  });

  it('pages features of one type forward and back through their cursors', async () => {
    const created = [];
    for (let index = 0; index < 5; index++) {
      created.push((await createFeature()).submissionFeatureId);
    }
    await createFeature('animal');

    const service = new SubmissionFeatureService(connection);
    const filters = { lifecycle: 'current' as const, featureTypeName: 'survey' };
    const read = async (order: 'asc' | 'desc', sort: string, cursor?: string | null) => {
      const boundary = cursor ? decodeSearchFeatureCursor(cursor) : undefined;
      return service.getSubmissionFeaturePage(submissionId, filters, { limit: 2, sort, order, boundary });
    };
    const ids = (page: SubmissionFeaturePage) => page.features.map((feature) => feature.submission_feature_id);

    // Every fixture shares the transaction's creation date, so date sorting also proves the ID tie-breaker.
    for (const sort of ['submission_feature_id', 'create_date']) {
      for (const order of ['asc', 'desc'] as const) {
        const expected = order === 'asc' ? created : [...created].reverse();
        const first = await read(order, sort);
        const second = await read(order, sort, first.pagination.next_cursor);
        const third = await read(order, sort, second.pagination.next_cursor);
        expect([...ids(first), ...ids(second), ...ids(third)]).to.eql(expected);
        expect(first.pagination.previous_cursor).to.be.null;
        expect(third.pagination.next_cursor).to.be.null;

        const back = await read(order, sort, third.pagination.previous_cursor);
        expect(ids(back)).to.eql(expected.slice(2, 4));
        const start = await read(order, sort, back.pagination.previous_cursor);
        expect(ids(start)).to.eql(expected.slice(0, 2));
        expect(start.pagination.previous_cursor).to.be.null;
      }
    }
  });

  it('returns property values and columns, including references to unreviewed features', async () => {
    const { blueprintFeatureTypePropertyId } = await createBlueprintFeatureTypeProperty(
      connection,
      'sample_period',
      'sample_site'
    );
    const target = await createFeature('sample_site');
    const source = await createFeature('sample_period');
    await insertSubmissionFeaturePropertyFeature(
      connection,
      source.submissionFeatureId,
      blueprintFeatureTypePropertyId,
      target.submissionFeatureId
    );
    await connection.sql(SQL`
      UPDATE submission_feature SET record_effective_date = NULL
      WHERE submission_feature_id IN (${source.submissionFeatureId}, ${target.submissionFeatureId});
    `);
    const urn = await connection.sql<{ urn: string }>(SQL`
      SELECT urn FROM submission_feature WHERE submission_feature_id = ${target.submissionFeatureId};
    `);

    const page = await new SubmissionFeatureService(connection).getSubmissionUploadFeaturePage(
      submissionId,
      source.submissionUploadId,
      { featureTypeName: 'sample_period' },
      PAGINATION
    );

    const names = page.properties.map((property) => property.name);
    const values = Object.entries(page.features[0].properties);
    expect(values).to.have.lengthOf(1);
    expect(names).to.include(values[0][0]);
    expect([values[0][1]].flat()).to.eql([{ urn: urn.rows[0].urn, label: urn.rows[0].urn }]);
  });

  it('reports the same security as the feature page, whatever the lifecycle', async () => {
    const parent = await createFeature();
    const unsecured = await createFeature();
    const child = await createFeature();
    const superseded = await createFeature();
    const current = await createFeature();
    await connection.sql(SQL`
      UPDATE submission_feature
      SET parent_submission_feature_id = ${parent.submissionFeatureId},
          submission_upload_id = ${parent.submissionUploadId}
      WHERE submission_feature_id = ${child.submissionFeatureId};
    `);
    await connection.sql(SQL`
      UPDATE submission_feature
      SET submission_upload_id = ${parent.submissionUploadId}
      WHERE submission_feature_id IN (
        ${unsecured.submissionFeatureId}, ${superseded.submissionFeatureId}, ${current.submissionFeatureId}
      );
    `);
    await connection.sql(SQL`
      UPDATE submission_feature
      SET record_effective_date = NULL
      WHERE submission_feature_id IN (
        ${parent.submissionFeatureId}, ${child.submissionFeatureId}, ${unsecured.submissionFeatureId}
      );
    `);
    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${current.submissionFeatureId}, record_end_date = now()
      WHERE submission_feature_id = ${superseded.submissionFeatureId};
    `);
    await connection.sql(SQL`
      INSERT INTO submission_feature_security (submission_feature_id, security_rule_id, record_effective_date)
      SELECT feature_id, (SELECT security_rule_id FROM security_rule WHERE record_end_date IS NULL LIMIT 1), now()
      FROM unnest(${[parent.submissionFeatureId, superseded.submissionFeatureId]}::integer[]) AS feature_id;
    `);
    const closureService = new SubmissionFeatureClosureService(connection);
    await closureService.computeClosureForUpload(parent.submissionUploadId);

    const repository = new SubmissionFeatureRepository(connection);
    const rows = await repository.getSubmissionUploadFeatures(
      submissionId,
      parent.submissionUploadId,
      { featureTypeName: 'survey' },
      PAGINATION
    );

    expect(rows.map((row) => [row.submission_feature_id, row.is_secured])).to.eql([
      [parent.submissionFeatureId, true],
      [unsecured.submissionFeatureId, false],
      [child.submissionFeatureId, true],
      [superseded.submissionFeatureId, true],
      [current.submissionFeatureId, false]
    ]);
    for (const row of rows) {
      const feature = await repository.getSubmissionFeatureBySubmissionId(submissionId, row.submission_feature_id);
      expect(row.is_secured).to.equal(feature.secured);
    }
  });

  it("does not list another submission's features", async () => {
    const current = await createFeature();
    const repository = new SubmissionFeatureRepository(connection);
    const otherSubmissionId = submissionId + 100000;

    expect(
      await repository.getSubmissionFeatures(
        otherSubmissionId,
        { lifecycle: 'all', featureTypeName: 'survey' },
        PAGINATION
      )
    ).to.eql([]);
    expect(
      await repository.getSubmissionUploadFeatures(
        otherSubmissionId,
        current.submissionUploadId,
        { featureTypeName: 'survey' },
        PAGINATION
      )
    ).to.eql([]);
  });

  it("does not read a deleted upload's unreviewed features, and still reads published ones", async () => {
    const { blueprintFeatureTypePropertyId } = await createBlueprintFeatureTypeProperty(
      connection,
      'sample_period',
      'sample_site'
    );
    const target = await createFeature('sample_site');
    const source = await createFeature('sample_period');
    await insertSubmissionFeaturePropertyFeature(
      connection,
      source.submissionFeatureId,
      blueprintFeatureTypePropertyId,
      target.submissionFeatureId
    );
    await connection.sql(SQL`
      UPDATE submission_upload SET record_end_date = now()
      WHERE submission_upload_id = ${source.submissionUploadId}::uuid;
    `);

    const repository = new SubmissionFeatureRepository(connection);
    const propertyRepository = new SubmissionFeaturePropertyRepository(connection);
    const countProperties = () =>
      propertyRepository.getSubmissionFeaturePropertiesCountBySubmissionId(submissionId, source.submissionFeatureId);

    const published = await repository.getSubmissionFeatureBySubmissionId(submissionId, source.submissionFeatureId);
    expect(published.submission_feature_id).to.equal(source.submissionFeatureId);
    expect(await countProperties()).to.be.greaterThan(0);

    await connection.sql(SQL`
      UPDATE submission_feature SET record_effective_date = NULL
      WHERE submission_feature_id = ${source.submissionFeatureId};
    `);

    expect(await countProperties()).to.equal(0);
    try {
      await repository.getSubmissionFeatureBySubmissionId(submissionId, source.submissionFeatureId);
      expect.fail('Expected not found for a deleted upload');
    } catch (error_) {
      expect((error_ as Error).message).to.equal('Submission feature not found');
    }
  });

  it('reads a feature through its submission at any lifecycle stage, and the public read only when published', async () => {
    const current = await createFeature();
    const superseded = await createFeature();
    const unreviewed = await createFeature();
    await connection.sql(SQL`
      UPDATE submission_feature
      SET successor_submission_feature_id = ${current.submissionFeatureId}, record_end_date = now()
      WHERE submission_feature_id = ${superseded.submissionFeatureId};
    `);
    await connection.sql(SQL`
      UPDATE submission_feature SET record_effective_date = NULL
      WHERE submission_feature_id = ${unreviewed.submissionFeatureId};
    `);

    const repository = new SubmissionFeatureRepository(connection);

    const currentRead = await repository.getSubmissionFeatureBySubmissionId(submissionId, current.submissionFeatureId);
    expect(currentRead.terminal_submission_feature_id).to.equal(current.submissionFeatureId);

    const supersededRead = await repository.getSubmissionFeatureBySubmissionId(
      submissionId,
      superseded.submissionFeatureId
    );
    expect(supersededRead.successor_submission_feature_id).to.equal(current.submissionFeatureId);
    expect(supersededRead.terminal_submission_feature_id).to.equal(current.submissionFeatureId);

    const unreviewedRead = await repository.getSubmissionFeatureBySubmissionId(
      submissionId,
      unreviewed.submissionFeatureId
    );
    expect(unreviewedRead.terminal_submission_feature_id).to.be.null;
    expect(unreviewedRead.successor_submission_feature_id).to.be.null;

    try {
      await repository.getSubmissionFeatureBySubmissionId(submissionId + 100000, current.submissionFeatureId);
      expect.fail('Expected not found for another submission');
    } catch (error_) {
      expect((error_ as Error).message).to.equal('Submission feature not found');
    }

    expect((await repository.getSubmissionFeatureById(current.submissionFeatureId)).submission_feature_id).to.equal(
      current.submissionFeatureId
    );
    try {
      await repository.getSubmissionFeatureById(unreviewed.submissionFeatureId);
      expect.fail('Expected the public read to refuse an unpublished feature');
    } catch (error_) {
      expect((error_ as Error).message).to.equal('Failed to get submission feature record');
    }
  });

  it('reports the security of an unreviewed feature, applied to it or to its parent', async () => {
    const parent = await createFeature();
    const child = await createFeature();
    const unsecured = await createFeature();

    await connection.sql(SQL`
      UPDATE submission_feature SET parent_submission_feature_id = ${parent.submissionFeatureId}
      WHERE submission_feature_id = ${child.submissionFeatureId};
    `);
    await connection.sql(SQL`
      UPDATE submission_feature SET record_effective_date = NULL
      WHERE submission_feature_id IN (
        ${parent.submissionFeatureId}, ${child.submissionFeatureId}, ${unsecured.submissionFeatureId}
      );
    `);

    const rule = await connection.sql(SQL`
      SELECT security_rule_id, name FROM security_rule WHERE record_end_date IS NULL LIMIT 1;
    `);
    await connection.sql(SQL`
      INSERT INTO submission_feature_security (submission_feature_id, security_rule_id, record_effective_date)
      VALUES (${parent.submissionFeatureId}, ${rule.rows[0].security_rule_id}, now());
    `);

    const repository = new SubmissionFeatureRepository(connection);

    for (const { submissionFeatureId } of [parent, child]) {
      const read = await repository.getSubmissionFeatureBySubmissionId(submissionId, submissionFeatureId);
      expect(read.secured).to.be.true;
      expect(read.security_reasons).to.eql([rule.rows[0].name]);
    }

    const unsecuredRead = await repository.getSubmissionFeatureBySubmissionId(
      submissionId,
      unsecured.submissionFeatureId
    );
    expect(unsecuredRead.secured).to.be.false;
    expect(unsecuredRead.security_reasons).to.eql([]);
  });

  it("returns an unreviewed feature's properties", async () => {
    const { blueprintFeatureTypePropertyId } = await createBlueprintFeatureTypeProperty(
      connection,
      'sample_period',
      'sample_site'
    );
    const target = await createFeature('sample_site');
    const source = await createFeature('sample_period');
    await insertSubmissionFeaturePropertyFeature(
      connection,
      source.submissionFeatureId,
      blueprintFeatureTypePropertyId,
      target.submissionFeatureId
    );
    await connection.sql(SQL`
      UPDATE submission_feature SET record_effective_date = NULL
      WHERE submission_feature_id = ${source.submissionFeatureId};
    `);

    const propertyRepository = new SubmissionFeaturePropertyRepository(connection);
    const rows = await propertyRepository.getSubmissionFeaturePropertiesBySubmissionId(
      submissionId,
      source.submissionFeatureId,
      { page: 1, limit: 25 }
    );

    expect(rows.some((row) => row.id.startsWith('feature:'))).to.be.true;
    expect(
      await propertyRepository.getSubmissionFeaturePropertiesCountBySubmissionId(
        submissionId,
        source.submissionFeatureId
      )
    ).to.be.greaterThan(0);
    expect(
      await propertyRepository.getSubmissionFeaturePropertiesBySubmissionId(
        submissionId + 100000,
        source.submissionFeatureId,
        { page: 1, limit: 25 }
      )
    ).to.eql([]);
    expect(
      await propertyRepository.getSubmissionFeatureProperties(source.submissionFeatureId, { page: 1, limit: 25 })
    ).to.eql([]);
  });
});
