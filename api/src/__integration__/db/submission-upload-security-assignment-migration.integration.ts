import { expect } from 'chai';
import SQL from 'sql-template-strings';
import { defaultPoolConfig, getAPIUserDBConnection, IDBConnection, initDBPool } from '../../database/db';
import { ApiExecuteSQLError } from '../../errors/api-error';
import { createTestUpload } from '../helpers/test-feature-property-helpers';
import { createTestSubmission } from '../helpers/test-submission-helpers';

/**
 * Acceptance coverage for the shape of `submission_upload_security_assignment`: one bitmap row per
 * upload, rule and source. Every fixture and write is rolled back.
 */
describe('AC1 submission upload security assignment migration (integration)', function () {
  this.timeout(15000);

  const TABLE = 'submission_upload_security_assignment';

  let connection: IDBConnection;
  let submissionUploadId: string;
  let securityRuleId: number;
  let reviewId: string;
  let screeningEventId: number;

  interface AssignmentSource {
    submissionUploadReviewId: string | null;
    submissionUploadSecurityId: number | null;
  }

  /**
   * Insert one assignment row for the fixture upload and rule as the API user.
   * @param {AssignmentSource} source The review or screening event the row names, or neither.
   * @param {number[]} featureIds Feature ids to store in the bitmap.
   * @returns {Promise<void>} Resolves once the row is inserted.
   */
  async function insertAssignment(source: AssignmentSource, featureIds: number[]): Promise<void> {
    await connection.sql(SQL`
      INSERT INTO submission_upload_security_assignment (
        submission_upload_id,
        security_rule_id,
        submission_upload_review_id,
        submission_upload_security_id,
        assigned_feature_ids,
        coverage_feature_ids,
        record_effective_date
      )
      VALUES (
        ${submissionUploadId}::uuid,
        ${securityRuleId},
        ${source.submissionUploadReviewId}::uuid,
        ${source.submissionUploadSecurityId}::integer,
        rb_build(${featureIds}::integer[]),
        rb_build('{}'::integer[]),
        now()
      );
    `);
  }

  before(() => {
    initDBPool(defaultPoolConfig);
  });

  beforeEach(async () => {
    connection = getAPIUserDBConnection();
    await connection.open();

    const submissionId = await createTestSubmission(connection);
    submissionUploadId = await createTestUpload(connection, submissionId);

    const rule = await connection.sql(SQL`
      SELECT security_rule_id
      FROM security_rule
      WHERE record_end_date IS NULL
      ORDER BY security_rule_id
      LIMIT 1;
    `);
    securityRuleId = rule.rows[0].security_rule_id;

    const review = await connection.sql(SQL`
      INSERT INTO submission_upload_review (submission_upload_id, scope, status, name)
      VALUES (${submissionUploadId}::uuid, 'security', 'in_progress', 'AC1 review')
      RETURNING submission_upload_review_id;
    `);
    reviewId = review.rows[0].submission_upload_review_id;

    const screeningEvent = await connection.sql(SQL`
      INSERT INTO submission_upload_security (submission_upload_id, submission_upload_review_id, status)
      VALUES (${submissionUploadId}::uuid, ${reviewId}::uuid, 'completed')
      RETURNING submission_upload_security_id;
    `);
    screeningEventId = screeningEvent.rows[0].submission_upload_security_id;
  });

  afterEach(async () => {
    await connection.rollback();
    connection.release();
  });

  it('AC1 has the upload, rule, source, bitmap, date and audit columns with their types', async () => {
    const response = await connection.sql(SQL`
      SELECT column_name, udt_name, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'biohub'
        AND table_name = ${TABLE};
    `);

    const types = Object.fromEntries(response.rows.map((row) => [row.column_name, row.udt_name]));
    const nullable = Object.fromEntries(response.rows.map((row) => [row.column_name, row.is_nullable]));

    expect(types).to.include({
      submission_upload_id: 'uuid',
      security_rule_id: 'int4',
      submission_upload_review_id: 'uuid',
      submission_upload_security_id: 'int4',
      assigned_feature_ids: 'roaringbitmap',
      record_effective_date: 'date',
      record_end_date: 'date',
      create_date: 'timestamptz',
      create_user: 'int4',
      update_date: 'timestamptz',
      update_user: 'int4',
      revision_count: 'int4'
    });
    expect(nullable).to.include({
      submission_upload_review_id: 'YES',
      submission_upload_security_id: 'YES'
    });
  });

  it('AC1 stores a run-optimised range of 100,000 feature ids in under 1 KB', async () => {
    const response = await connection.sql(SQL`
      INSERT INTO submission_upload_security_assignment (
        submission_upload_id,
        security_rule_id,
        submission_upload_review_id,
        assigned_feature_ids,
        coverage_feature_ids,
        record_effective_date
      )
      SELECT
        ${submissionUploadId}::uuid,
        ${securityRuleId},
        ${reviewId}::uuid,
        rb_runoptimize(rb_build_agg(feature_id)),
        rb_build('{}'::integer[]),
        now()
      FROM generate_series(1, 100000) AS feature_id
      RETURNING
        rb_cardinality(assigned_feature_ids)::integer AS feature_count,
        pg_column_size(assigned_feature_ids) AS byte_size;
    `);

    expect(response.rows[0].feature_count).to.equal(100000);
    expect(response.rows[0].byte_size).to.be.lessThan(1024);
  });

  const sourceCases: { name: string; source: () => AssignmentSource }[] = [
    {
      name: 'a review',
      source: () => ({ submissionUploadReviewId: reviewId, submissionUploadSecurityId: null })
    },
    {
      name: 'a screening event',
      source: () => ({ submissionUploadReviewId: null, submissionUploadSecurityId: screeningEventId })
    },
    {
      name: 'neither source',
      source: () => ({ submissionUploadReviewId: null, submissionUploadSecurityId: null })
    }
  ];

  for (const sourceCase of sourceCases) {
    it(`AC1 rejects a second row for the same upload, rule and source with ${sourceCase.name}`, async () => {
      const source = sourceCase.source();
      await insertAssignment(source, [1, 2, 3]);

      await connection.sql(SQL`SAVEPOINT duplicate_assignment`);
      let caught: unknown;
      try {
        await insertAssignment(source, [4, 5, 6]);
      } catch (error) {
        caught = error;
      }
      await connection.sql(SQL`ROLLBACK TO SAVEPOINT duplicate_assignment`);

      expect(caught).to.be.instanceOf(ApiExecuteSQLError);
      expect(JSON.stringify((caught as ApiExecuteSQLError).errors)).to.include('duplicate key value');

      const rows = await connection.sql(SQL`
        SELECT rb_to_array(assigned_feature_ids) AS feature_ids
        FROM submission_upload_security_assignment
        WHERE submission_upload_id = ${submissionUploadId}::uuid
          AND security_rule_id = ${securityRuleId};
      `);
      expect(rows.rows).to.deep.equal([{ feature_ids: [1, 2, 3] }]);
    });
  }

  it('AC1 keeps one row per source for the same upload and rule', async () => {
    for (const sourceCase of sourceCases) {
      await insertAssignment(sourceCase.source(), [1, 2, 3]);
    }

    const rows = await connection.sql(SQL`
      SELECT COUNT(*)::integer AS row_count
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND security_rule_id = ${securityRuleId};
    `);
    expect(rows.rows[0].row_count).to.equal(3);
  });

  it('AC1 sets create_user on insert, and update_user and revision_count on update', async () => {
    await insertAssignment({ submissionUploadReviewId: reviewId, submissionUploadSecurityId: null }, [1, 2, 3]);

    const inserted = await connection.sql(SQL`
      SELECT create_user, create_date, update_user, revision_count
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND security_rule_id = ${securityRuleId};
    `);
    expect(inserted.rows[0].create_user).to.equal(connection.systemUserId());
    expect(inserted.rows[0].create_date).to.be.a('string');
    expect(inserted.rows[0].update_user).to.be.null;

    await connection.sql(SQL`
      UPDATE submission_upload_security_assignment
      SET assigned_feature_ids = rb_build(ARRAY[1, 2, 3, 4])
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND security_rule_id = ${securityRuleId};
    `);

    const updated = await connection.sql(SQL`
      SELECT update_user, update_date, revision_count, rb_to_array(assigned_feature_ids) AS feature_ids
      FROM submission_upload_security_assignment
      WHERE submission_upload_id = ${submissionUploadId}::uuid
        AND security_rule_id = ${securityRuleId};
    `);
    expect(updated.rows[0].update_user).to.equal(connection.systemUserId());
    expect(updated.rows[0].update_date).to.be.a('string');
    expect(updated.rows[0].revision_count).to.equal(inserted.rows[0].revision_count + 1);
    expect(updated.rows[0].feature_ids).to.deep.equal([1, 2, 3, 4]);
  });

  it('AC1 has the audit trigger and no journal trigger', async () => {
    const response = await connection.sql(SQL`
      SELECT tgname
      FROM pg_trigger
      WHERE tgrelid = to_regclass('biohub.submission_upload_security_assignment')
        AND NOT tgisinternal;
    `);
    const triggerNames: string[] = response.rows.map((row) => row.tgname);

    expect(triggerNames).to.include('audit_submission_upload_security_assignment');
    expect(triggerNames.filter((name) => name.startsWith('journal_'))).to.deep.equal([]);
  });
});
