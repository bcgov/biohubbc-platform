import type { Knex } from 'knex';

/**
 * Moves every data request onto a draft download that owns its policy.
 *
 * A data request is fulfilled through a download, never through search access. Each request gets a
 * `download` row holding the policy the request had (`download.policy_id`), with the request's
 * requester as `download.requested_by`, linked to the requesting team (`data_request.team_id`)
 * through `download_team`. No `download_version` is created: a draft download has no version until
 * the request is approved. `data_request.download_id` replaces `data_request.policy_id`, which is
 * dropped with its foreign key, unique constraint and index; the policy is reached through the
 * download from here on.
 *
 * The `team_policy` rows of requests that are not yet approved are ended, so approving one later
 * grants nothing in search. Those of approved requests are left: the access they already gave is
 * not revoked here.
 *
 * Every statement is set-based and bounded by the size of `data_request`.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    --------------------------------------------------------------------------------
    -- 1. ADD THE COLUMN
    --------------------------------------------------------------------------------
    ALTER TABLE data_request ADD COLUMN download_id uuid;

    --------------------------------------------------------------------------------
    -- 2. END TEAM POLICY ROWS OF REQUESTS NOT YET APPROVED
    --------------------------------------------------------------------------------
    -- A request that is not approved has granted nothing through its team_policy rows. End them.
    UPDATE team_policy tp
    SET record_end_date = now()
    FROM data_request dr
    JOIN policy p ON p.policy_id = dr.policy_id
    WHERE tp.policy_id = dr.policy_id
      AND tp.record_end_date IS NULL
      AND p.status <> 'approved';

    --------------------------------------------------------------------------------
    -- 3. BACKFILL A DRAFT DOWNLOAD PER REQUEST
    --------------------------------------------------------------------------------
    -- One draft download per data request, ended requests included (download_id becomes NOT NULL).
    INSERT INTO download (policy_id, format, requested_by, create_user)
    SELECT dr.policy_id, 'parquet', dr.requested_by, dr.create_user
    FROM data_request dr;

    -- download.policy_id is unique, so each request matches exactly one download.
    UPDATE data_request dr
    SET download_id = d.download_id
    FROM download d
    WHERE d.policy_id = dr.policy_id;

    INSERT INTO download_team (download_id, team_id, create_user)
    SELECT dr.download_id, dr.team_id, dr.create_user
    FROM data_request dr;

    --------------------------------------------------------------------------------
    -- 4. ENFORCE
    --------------------------------------------------------------------------------
    ALTER TABLE data_request ALTER COLUMN download_id SET NOT NULL;

    ALTER TABLE data_request ADD CONSTRAINT data_request_download_fk
      FOREIGN KEY (download_id) REFERENCES download(download_id);

    -- The unique constraint's index also serves the join to download.
    ALTER TABLE data_request ADD CONSTRAINT data_request_download_unique UNIQUE (download_id);

    COMMENT ON COLUMN data_request.download_id IS 'Foreign key to the download that owns this data request''s policy and holds its releases.';

    --------------------------------------------------------------------------------
    -- 5. DROP THE OLD COLUMN
    --------------------------------------------------------------------------------
    -- The foreign key, unique constraint and index on policy_id go with the column.
    ALTER TABLE data_request DROP COLUMN policy_id;
  `);
}

/**
 * Reverses {@link up}: restores `data_request.policy_id` from each request's download (with its
 * foreign key, unique constraint, index and NOT NULL), then drops `download_id` and deletes the
 * `download_team` and `download` rows the requests pointed to.
 *
 * It does not restore the `team_policy` rows that `up` ended: which rows it ended is not recorded.
 * It fails if a request's download has a version, since a version cannot outlive its download.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    --------------------------------------------------------------------------------
    -- 1. ADD THE OLD COLUMN BACK
    --------------------------------------------------------------------------------
    ALTER TABLE data_request ADD COLUMN policy_id uuid;

    --------------------------------------------------------------------------------
    -- 2. BACKFILL THE POLICY FROM EACH REQUEST'S DOWNLOAD
    --------------------------------------------------------------------------------
    UPDATE data_request dr
    SET policy_id = d.policy_id
    FROM download d
    WHERE d.download_id = dr.download_id;

    --------------------------------------------------------------------------------
    -- 3. ENFORCE
    --------------------------------------------------------------------------------
    ALTER TABLE data_request ADD CONSTRAINT data_request_policy_fk
      FOREIGN KEY (policy_id) REFERENCES policy(policy_id);

    ALTER TABLE data_request ADD CONSTRAINT data_request_policy_unique UNIQUE (policy_id);

    CREATE INDEX idx_data_request_policy_id ON data_request(policy_id);

    ALTER TABLE data_request ALTER COLUMN policy_id SET NOT NULL;

    COMMENT ON COLUMN data_request.policy_id IS 'Foreign key to the policy associated with this data request.';

    --------------------------------------------------------------------------------
    -- 4. DELETE THE REQUESTS' DOWNLOADS AND DROP THE NEW COLUMN
    --------------------------------------------------------------------------------
    -- Release the downloads from the requests, delete them while download_id still names them,
    -- then drop the column.
    ALTER TABLE data_request DROP CONSTRAINT data_request_download_fk;

    DELETE FROM download_team
    WHERE download_id IN (SELECT download_id FROM data_request);

    DELETE FROM download
    WHERE download_id IN (SELECT download_id FROM data_request);

    ALTER TABLE data_request DROP COLUMN download_id;
  `);
}
