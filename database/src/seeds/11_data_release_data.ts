import { Knex } from 'knex';

const DB_SCHEMA = process.env.DB_SCHEMA;

/**
 * Seed one data release for the admin ticket timeline, wherever the seeds run (local, pull request
 * previews and deployed dev): a download named "Seeded data release" whose single ready version is
 * pending a decision on the oldest data request ticket in the database. Nothing in the application
 * links a version to a ticket yet, so this is the only Data Release card a tester can open.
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

const DATA_RELEASE_NAME = 'Seeded data release';

// The feature types the seeded release holds. Two keep the Data Release card short.
const DATA_RELEASE_FEATURE_TYPE_NAMES = ['animal', 'telemetry'];

/**
 * Create one data release: a download (outside the gallery) whose single ready version is linked
 * to the oldest data request ticket in the database with a pending decision, so the admin ticket timeline shows
 * a Data Release card to approve or deny. Nothing in the application links a version to a ticket
 * yet.
 *
 * The version stores a feature set holding every active animal and telemetry feature, as a build
 * would, and has one artifact per feature type in that set, each carrying the count the card shows. So the
 * version page lists its features. The artifact rows point at object keys shaped like the build's,
 * but no file is written to the object store: an export of this version cannot be built.
 *
 * Idempotent: returns without inserting when a policy named "Seeded data release" already exists.
 * Skipped when the database has no data request ticket or no feature of those types.
 */
const seedDataRelease = async (trx: Knex.Transaction, createUser: number): Promise<void> => {
  const existingPolicy = await trx('policy')
    .select('policy_id')
    .where({ name: DATA_RELEASE_NAME })
    .whereNull('record_end_date')
    .first();

  if (existingPolicy) {
    return;
  }

  // A release belongs on a data request's ticket, not a submission upload's. Tickets seeded in one
  // transaction share a create_date; ticket_id makes the pick stable.
  const ticket = await trx('ticket as t')
    .innerJoin('data_request as dr', 'dr.ticket_id', 't.ticket_id')
    .select('t.ticket_id')
    .whereNull('t.record_end_date')
    .whereNull('dr.record_end_date')
    .orderBy(['t.create_date', 't.ticket_id'])
    .first();

  if (!ticket) {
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

  const [policy] = await trx('policy')
    .insert({
      name: DATA_RELEASE_NAME,
      description: 'A built download version awaiting a system administrator decision on its ticket',
      status: 'approved',
      create_user: createUser
    })
    .returning(['policy_id']);

  const [download] = await trx('download')
    .insert({
      policy_id: policy.policy_id,
      format: 'parquet',
      requested_by: null,
      create_user: createUser
    })
    .returning(['download_id']);

  const [downloadVersion] = await trx('download_version')
    .insert({
      download_id: download.download_id,
      ticket_id: ticket.ticket_id,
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
        object_key: `downloads/${download.download_id}/versions/${downloadVersion.download_version_id}/${featureType.feature_type_name}/data.parquet`,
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
