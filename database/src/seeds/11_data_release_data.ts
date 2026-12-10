import { Knex } from 'knex';

const DB_SCHEMA = process.env.DB_SCHEMA;

/**
 * Seed one data release for the admin ticket timeline, wherever the seeds run (local, pull request
 * previews and deployed dev): the newest data request is approved, and its own download gets a
 * single ready version pending a decision on the request's ticket, as approving the request in the
 * app would stage. The request's "View Release" links open it.
 *
 * Runs after the ticket and submission seeds, which it reads from.
 */
export async function seed(knex: Knex): Promise<void> {
  await knex.transaction(async (trx) => {
    await trx.raw('set search_path = ??;', [DB_SCHEMA]);

    // Resolve create_user for inserts (audit trigger may set it; fallback for environments where it does not)
    const createUserRow = await trx('system_user')
      .whereNull('record_end_date')
      .orderBy('system_user_id')
      .select('system_user_id')
      .first();
    const createUser = createUserRow?.system_user_id ?? 1;

    await seedDataRelease(trx, createUser);
  });
}

// The feature types the seeded release holds. Two keep the Data Release card short.
const DATA_RELEASE_FEATURE_TYPE_NAMES = ['animal', 'telemetry'];

/**
 * Stage one data release on the newest active data request: its policy is set to approved and its
 * own download gets one ready version, linked to the request's ticket with a pending decision, so
 * the admin ticket timeline shows a Data Release card to approve or deny and the request shows
 * "View Release". The oldest request is left reviewed, for a tester to approve in the app.
 *
 * The version stores a feature set holding every active animal and telemetry feature, as a build
 * would, and has one artifact per feature type in that set, each carrying the count the card shows. So the
 * version page lists its features. The artifact rows point at object keys shaped like the build's,
 * but no file is written to the object store: an export of this version cannot be built.
 *
 * Idempotent: returns without inserting when the request's download already has a version.
 * Skipped when the database has fewer than two data requests or no feature of those types.
 */
const seedDataRelease = async (trx: Knex.Transaction, createUser: number): Promise<void> => {
  // Requests seeded in one transaction share a create_date; ticket_id makes the pick stable.
  const dataRequests: { ticket_id: string; download_id: string; policy_id: string }[] = await trx('data_request as dr')
    .innerJoin('download as d', 'd.download_id', 'dr.download_id')
    .whereNull('dr.record_end_date')
    .orderBy([
      { column: 'dr.create_date', order: 'desc' },
      { column: 'dr.ticket_id', order: 'desc' }
    ])
    .select('dr.ticket_id', 'dr.download_id', 'd.policy_id');

  if (dataRequests.length < 2) {
    return;
  }

  const dataRequest = dataRequests[0];

  const existingVersion = await trx('download_version')
    .select('download_version_id')
    .where({ download_id: dataRequest.download_id })
    .whereNull('record_end_date')
    .first();

  if (existingVersion) {
    return;
  }

  // The feature types in the set, with the count the build would store on each type's file.
  const featureTypes: { feature_type_name: string; feature_count: number }[] = await trx('submission_feature as sf')
    .innerJoin('feature_type as ft', 'ft.feature_type_id', 'sf.feature_type_id')
    .whereNull('sf.record_end_date')
    .whereIn('ft.name', DATA_RELEASE_FEATURE_TYPE_NAMES)
    .groupBy('ft.name')
    .orderBy('ft.name')
    .select('ft.name as feature_type_name', trx.raw('count(*)::integer as feature_count'));

  if (featureTypes.length === 0) {
    return;
  }

  // A request's status is its policy's status.
  await trx('policy').where({ policy_id: dataRequest.policy_id }).update({ status: 'approved' });

  const [downloadVersion] = await trx('download_version')
    .insert({
      download_id: dataRequest.download_id,
      ticket_id: dataRequest.ticket_id,
      status: 'ready',
      decision: 'pending',
      feature_ids: trx.raw(
        `(
          SELECT public.rb_build_agg(sf.submission_feature_id)
          FROM submission_feature sf
          INNER JOIN feature_type ft ON ft.feature_type_id = sf.feature_type_id
          WHERE sf.record_end_date IS NULL
            AND ft.name = ANY(?)
        )`,
        [DATA_RELEASE_FEATURE_TYPE_NAMES]
      ),
      feature_count: featureTypes.reduce((total, featureType) => total + featureType.feature_count, 0),
      completed_at: trx.fn.now(),
      materialized_at: trx.fn.now(),
      create_user: createUser
    })
    .returning(['download_version_id']);

  const bucket = process.env.OBJECT_STORE_BUCKET_NAME ?? 'local';

  for (const featureType of featureTypes) {
    const [artifact] = await trx('artifact')
      .insert({
        bucket,
        object_key: `downloads/${dataRequest.download_id}/versions/${downloadVersion.download_version_id}/${featureType.feature_type_name}/data.parquet`,
        artifact_status: 'uploaded',
        uploaded_at: trx.fn.now(),
        format: 'parquet',
        create_user: createUser
      })
      .returning(['artifact_id']);

    await trx('download_version_artifact').insert({
      download_version_id: downloadVersion.download_version_id,
      artifact_id: artifact.artifact_id,
      feature_type_name: featureType.feature_type_name,
      feature_count: featureType.feature_count,
      create_user: createUser
    });
  }
};
