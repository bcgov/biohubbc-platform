import type { Knex } from 'knex';

const sharedComments = {
  feature_id: 'System generated surrogate primary key identifier',
  taxon_id: 'Taxonomic identifier of the observed species',
  scientific_name: 'Scientific name of the observed species',
  common_name: 'Common name of the observed species',
  submission_id: 'Submission identifier under which the feature was submitted',
  submission_name: 'Submission name under which the feature was submitted',
  secured: 'Whether the feature is secured (true) or not (false)',
  source: 'A hyperlink to the source feature in the Biodiversity Hub portal'
};

const observationComments = {
  ...sharedComments,
  sign: 'Sign used to make the observation',
  group_id: 'Group identifier shared by species observations collected together',
  sex: 'Sex label from contributor codeset',
  life_stage: 'Life stage label from contributor codeset',
  count: 'Count value for the observation',
  date: 'The date portion of the observation timestamp',
  time: 'The time portion of the observation timestamp',
  year: 'The year of the observation',
  latitude: 'The latitude of the observation location',
  longitude: 'The longitude of the observation location'
};

const telemetryComments = {
  ...sharedComments,
  animal_id: 'The identifier of the animal wearing the telemetry device',
  sex: 'Sex label from contributor codeset',
  eco_unit: 'Ecological unit type and value linked to the animal',
  device_key: 'The vendor and device serial',
  date: 'The date portion of the GPS location timestamp',
  time: 'The time portion of the GPS location timestamp',
  year: 'The year that the GPS location was recorded',
  latitude: 'The latitude of the GPS location',
  longitude: 'The longitude of the GPS location',
  dop: 'The dilution of precision of the GPS location'
};

/**
 * Create the BCGW reader role and export views.
 *
 * Feature properties are stored as rows (one per feature/property). Each `bcgw_internal` view transposes the
 * relevant properties of one domain into columns (one row per feature). The `bcgw` export views filter those rows
 * and are the only objects the reader role is granted. All views are ordinary (not materialized) views over current
 * base data, so no refresh is required.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  const { DB_USER_BCGW, DB_USER_BCGW_PASS } = process.env;
  if (!DB_USER_BCGW || !DB_USER_BCGW_PASS) {
    throw new Error('DB_USER_BCGW and DB_USER_BCGW_PASS are required for BCGW setup.');
  }
  const role = knex.ref(DB_USER_BCGW).toQuery();

  const observationColumns = `feature_id, taxon_id, scientific_name, common_name, sign, group_id, sex, life_stage,
    count, date, time, year, latitude, longitude, submission_id, submission_name, secured, source`;
  const telemetryColumns = `feature_id, taxon_id, scientific_name, common_name, animal_id, sex, eco_unit, device_key,
    date, time, year, latitude, longitude, dop, submission_id, submission_name, secured, source`;

  const views = {
    wld_observations_public: observationComments,
    wld_observations_all: observationComments,
    wld_incidental_public: observationComments,
    wld_incidental_all: observationComments,
    wld_telemetry_public: telemetryComments,
    wld_telemetry_all: telemetryComments
  };
  const comments = Object.entries(views).flatMap(([view, columns]) =>
    Object.entries(columns).map(([column, comment]) => `COMMENT ON COLUMN bcgw.${view}.${column} IS '${comment}';`)
  );

  await knex.raw(`--sql
    CREATE SCHEMA bcgw;
    CREATE SCHEMA bcgw_internal;
    REVOKE ALL ON SCHEMA bcgw_internal FROM PUBLIC;

    CREATE ROLE ${role} LOGIN PASSWORD '${DB_USER_BCGW_PASS.replace(/'/g, "''")}';
    GRANT USAGE ON SCHEMA bcgw TO ${role};
    ALTER ROLE ${role} SET search_path TO bcgw;

    -- Active, closure-backed features, with ancestry-propagated security (a missing self-link fails closed).
    CREATE VIEW bcgw_internal.feature AS
    SELECT sf.submission_feature_id, sf.submission_id, sf.submission_upload_id, sf.parent_submission_feature_id,
      ft.name AS feature_type,
      NOT EXISTS (
        SELECT 1 FROM biohub.submission_feature_closure c
        WHERE c.source_submission_feature_id = sf.submission_feature_id
          AND c.target_submission_feature_id = sf.submission_feature_id
      ) OR EXISTS (
        SELECT 1 FROM biohub.submission_feature_closure c
        JOIN biohub.submission_feature_security sfs ON sfs.submission_feature_id = c.target_submission_feature_id
        JOIN biohub.submission_feature secured ON secured.submission_feature_id = c.target_submission_feature_id
        WHERE c.source_submission_feature_id = sf.submission_feature_id AND c.is_ancestor
          AND sfs.record_end_date IS NULL AND secured.record_effective_date <= NOW()
      ) AS secured
    FROM biohub.submission_feature sf
    JOIN biohub.feature_type ft ON ft.feature_type_id = sf.feature_type_id AND ft.record_end_date IS NULL
    WHERE EXISTS (
      SELECT 1 FROM biohub.submission_feature_closure c WHERE c.source_submission_feature_id = sf.submission_feature_id
    ) AND sf.record_effective_date <= NOW() AND (sf.record_end_date IS NULL OR NOW() < sf.record_end_date);

    -- Active property assignments: (feature type, property name, property kind) -> feature_type_property_id.
    CREATE VIEW bcgw_internal.property AS
    SELECT ftp.feature_type_property_id, ft.name AS feature_type, fp.name, fpt.name AS kind
    FROM biohub.feature_type_property ftp
    JOIN biohub.feature_type ft ON ft.feature_type_id = ftp.feature_type_id AND ft.record_end_date IS NULL
    JOIN biohub.feature_property fp ON fp.feature_property_id = ftp.feature_property_id AND fp.record_end_date IS NULL
    JOIN biohub.feature_property_type fpt ON fpt.feature_property_type_id = fp.feature_property_type_id
      AND fpt.record_end_date IS NULL
    WHERE ftp.record_end_date IS NULL;

    -- String and code-label property values as text, in property-row order.
    CREATE VIEW bcgw_internal.label AS
    SELECT p.submission_feature_id, d.feature_type, d.name, p.submission_feature_property_string_id AS ordinal,
      p.value::text AS value
    FROM biohub.submission_feature_property_string p
    JOIN bcgw_internal.property d ON d.feature_type_property_id = p.feature_type_property_id AND d.kind = 'string'
    UNION ALL
    SELECT p.submission_feature_id, d.feature_type, d.name, p.submission_feature_property_code_id, code.label::text
    FROM biohub.submission_feature_property_code p
    JOIN bcgw_internal.property d ON d.feature_type_property_id = p.feature_type_property_id AND d.kind = 'code'
    JOIN biohub.contributor_codeset_code code ON code.contributor_codeset_code_id = p.contributor_codeset_code_id
      AND code.record_end_date IS NULL
    JOIN biohub.contributor_codeset cs ON cs.contributor_codeset_id = code.contributor_codeset_id
      AND cs.record_end_date IS NULL;

    -- Taxa that are not fish: Actinopterygii, Chondrichthyes, Agnatha, or Sarcopterygii outside Tetrapoda.
    -- UNION terminates cycles.
    CREATE VIEW bcgw_internal.allowed_taxon AS
    WITH RECURSIVE ancestors AS (
      SELECT t.taxon_id AS root_taxon_id, t.itis_tsn, t.parent_taxon_id
      FROM biohub.taxon t WHERE t.record_end_date IS NULL
      UNION
      SELECT a.root_taxon_id, p.itis_tsn, p.parent_taxon_id
      FROM ancestors a JOIN biohub.taxon p ON p.taxon_id = a.parent_taxon_id AND p.record_end_date IS NULL
    )
    SELECT t.taxon_id, t.itis_tsn, t.itis_scientific_name, t.common_name
    FROM biohub.taxon t
    JOIN ancestors a ON a.root_taxon_id = t.taxon_id
    GROUP BY t.taxon_id, t.itis_tsn, t.itis_scientific_name, t.common_name
    HAVING NOT (bool_or(a.itis_tsn IN (161061, 159785, 914178))
      OR (bool_or(a.itis_tsn = 161048) AND NOT bool_or(a.itis_tsn = 914181)));

    -- Taxon properties per feature. Fish values are dropped; a feature with only fish values is excluded.
    CREATE VIEW bcgw_internal.feature_taxon AS
    SELECT p.submission_feature_id,
      string_agg(t.itis_tsn::text, ';' ORDER BY p.submission_feature_property_taxon_id) AS taxon_id,
      string_agg(t.itis_scientific_name, ';' ORDER BY p.submission_feature_property_taxon_id) AS scientific_name,
      string_agg(t.common_name, ';' ORDER BY p.submission_feature_property_taxon_id) AS common_name,
      bool_or(t.taxon_id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM biohub.taxon active WHERE active.taxon_id = p.taxon_id AND active.record_end_date IS NULL
      )) AS allowed
    FROM biohub.submission_feature_property_taxon p
    JOIN bcgw_internal.property d ON d.feature_type_property_id = p.feature_type_property_id
      AND d.name = 'taxon_id' AND d.kind = 'taxon'
    LEFT JOIN bcgw_internal.allowed_taxon t ON t.taxon_id = p.taxon_id
    GROUP BY p.submission_feature_id;

    CREATE VIEW bcgw_internal.observation AS
    WITH ids AS (
      -- Scalar subqueries make a duplicate assignment an error rather than a silent choice.
      SELECT
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'sample_period' AND name = 'start_date' AND kind = 'datetime') AS period_start,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'species_observation' AND name = 'observation_id' AND kind = 'string') AS identifier,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'species_observation' AND name = 'subcount_count' AND kind = 'number') AS subcount,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'species_observation' AND name = 'count' AND kind = 'number') AS count,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'species_observation' AND name = 'latitude' AND kind = 'number') AS latitude,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'species_observation' AND name = 'longitude' AND kind = 'number') AS longitude,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'species_observation' AND name = 'timestamp' AND kind = 'datetime') AS timestamp,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'species_observation' AND name = 'geometry' AND kind = 'spatial') AS geometry,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'sample_site' AND name = 'geometry' AND kind = 'spatial') AS site_geometry
    ), locations AS (
      -- Representative point: the point itself, a line's start, or a centroid.
      SELECT f.submission_feature_id, g.submission_feature_property_geometry_id,
        CASE public.ST_GeometryType(g.value)
          WHEN 'ST_Point' THEN g.value
          WHEN 'ST_LineString' THEN public.ST_StartPoint(g.value)
          WHEN 'ST_MultiLineString' THEN public.ST_StartPoint(public.ST_GeometryN(g.value, 1))
          ELSE public.ST_Centroid(g.value)
        END AS point
      FROM bcgw_internal.feature f CROSS JOIN ids
      JOIN biohub.submission_feature_property_geometry g ON g.submission_feature_id = f.submission_feature_id
        AND ((f.feature_type = 'species_observation' AND g.feature_type_property_id = ids.geometry)
          OR (f.feature_type = 'sample_site' AND g.feature_type_property_id = ids.site_geometry))
    ), sites AS (
      -- Prefer a site with usable geometry, then direct ancestors, then the lowest id.
      SELECT DISTINCT ON (c.source_submission_feature_id) c.source_submission_feature_id, l.point
      FROM biohub.submission_feature_closure c
      JOIN bcgw_internal.feature s ON s.submission_feature_id = c.target_submission_feature_id
        AND s.feature_type = 'sample_site'
      LEFT JOIN locations l ON l.submission_feature_id = s.submission_feature_id
      ORDER BY c.source_submission_feature_id, l.point IS NULL, c.is_ancestor DESC,
        s.submission_feature_id, l.submission_feature_property_geometry_id
    ), periods AS (
      SELECT DISTINCT ON (c.source_submission_feature_id) c.source_submission_feature_id, t.date_value, t.time_value
      FROM biohub.submission_feature_closure c CROSS JOIN ids
      JOIN bcgw_internal.feature p ON p.submission_feature_id = c.target_submission_feature_id
        AND p.feature_type = 'sample_period'
      JOIN biohub.submission_feature_property_timestamp t ON t.submission_feature_id = p.submission_feature_id
        AND t.feature_type_property_id = ids.period_start
      WHERE t.date_value IS NOT NULL
      ORDER BY c.source_submission_feature_id, c.is_ancestor DESC, p.submission_feature_id,
        t.submission_feature_property_timestamp_id
    ), labels AS (
      SELECT submission_feature_id,
        string_agg(value, ';' ORDER BY ordinal) FILTER (WHERE name = 'sign') AS sign,
        string_agg(value, ';' ORDER BY ordinal) FILTER (WHERE name = 'sex') AS sex,
        string_agg(value, ';' ORDER BY ordinal) FILTER (WHERE name = 'life_stage') AS life_stage
      FROM bcgw_internal.label
      WHERE feature_type = 'species_observation' AND name IN ('sign', 'sex', 'life_stage')
      GROUP BY submission_feature_id
    ), observations AS (
      SELECT f.submission_feature_id, f.submission_id, sub.submission_id AS upload_submission_id,
        sub.name AS submission_name, f.secured,
        taxon.taxon_id, taxon.scientific_name, taxon.common_name, labels.sign, labels.sex, labels.life_stage,
        site.source_submission_feature_id IS NOT NULL AS has_sample_site, site.point AS site_point,
        (SELECT string_agg(LOWER(contributor.client_id) || '::' || NULLIF(p.value, ''), ';'
            ORDER BY p.submission_feature_property_string_id)
          FROM biohub.submission_feature_property_string p
          WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.identifier
        ) AS group_id,
        COALESCE(
          (SELECT p.value::integer FROM biohub.submission_feature_property_number p
            WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.subcount),
          (SELECT p.value::integer FROM biohub.submission_feature_property_number p
            WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.count)
        ) AS count,
        (SELECT p.value::double precision FROM biohub.submission_feature_property_number p
          WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.latitude
        ) AS latitude,
        (SELECT p.value::double precision FROM biohub.submission_feature_property_number p
          WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.longitude
        ) AS longitude,
        EXISTS (SELECT 1 FROM biohub.submission_feature_property_timestamp p
          WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.timestamp
        ) AS has_timestamp,
        (SELECT p.date_value FROM biohub.submission_feature_property_timestamp p
          WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.timestamp
        ) AS date,
        (SELECT p.time_value FROM biohub.submission_feature_property_timestamp p
          WHERE p.submission_feature_id = f.submission_feature_id AND p.feature_type_property_id = ids.timestamp
        ) AS time,
        (SELECT l.point FROM locations l WHERE l.submission_feature_id = f.submission_feature_id) AS point,
        period.date_value AS period_date, period.time_value AS period_time
      FROM bcgw_internal.feature f CROSS JOIN ids
      LEFT JOIN bcgw_internal.feature_taxon taxon ON taxon.submission_feature_id = f.submission_feature_id
      LEFT JOIN labels ON labels.submission_feature_id = f.submission_feature_id
      LEFT JOIN sites site ON site.source_submission_feature_id = f.submission_feature_id
      LEFT JOIN periods period ON period.source_submission_feature_id = f.submission_feature_id
      LEFT JOIN (
        biohub.submission_upload su
        JOIN biohub.submission sub ON sub.submission_id = su.submission_id
        JOIN biohub.contributor contributor ON contributor.contributor_id = sub.contributor_id
          AND contributor.record_end_date IS NULL
      ) ON su.submission_upload_id = f.submission_upload_id AND su.record_end_date IS NULL
      WHERE f.feature_type = 'species_observation' AND COALESCE(taxon.allowed, true)
    )
    -- Explicit coordinates win, then the observation's own geometry, then its sample site.
    -- The observation timestamp wins over its sample period start.
    SELECT o.submission_feature_id AS feature_id, o.taxon_id, o.scientific_name, o.common_name, o.sign,
      o.group_id, o.sex, o.life_stage, o.count,
      CASE WHEN o.has_timestamp THEN o.date ELSE o.period_date END AS date,
      CASE WHEN o.has_timestamp THEN o.time ELSE o.period_time END AS time,
      EXTRACT(YEAR FROM CASE WHEN o.has_timestamp THEN o.date ELSE o.period_date END)::int AS year,
      CASE WHEN o.latitude IS NOT NULL AND o.longitude IS NOT NULL THEN o.latitude
        ELSE public.ST_Y(COALESCE(o.point, o.site_point))::double precision END AS latitude,
      CASE WHEN o.latitude IS NOT NULL AND o.longitude IS NOT NULL THEN o.longitude
        ELSE public.ST_X(COALESCE(o.point, o.site_point))::double precision END AS longitude,
      o.upload_submission_id AS submission_id, o.submission_name, o.secured,
      'https://biodiversityhub.gov.bc.ca/submission/' || o.submission_id || '/feature/' || o.submission_feature_id
        AS source,
      o.has_sample_site
    FROM observations o;

    CREATE VIEW bcgw_internal.telemetry AS
    WITH ids AS (
      SELECT
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'telemetry_deployment' AND name = 'animal_identifier' AND kind = 'string')
          AS deployment_animal,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'telemetry_deployment' AND name = 'device_key' AND kind = 'string') AS device_key,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'animal' AND name = 'animal_identifier' AND kind = 'string') AS animal,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'ecological_unit' AND name = 'ecological_unit_type' AND kind = 'string') AS unit_type,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'ecological_unit' AND name = 'ecological_unit_value' AND kind = 'string') AS unit_value,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'telemetry' AND name = 'timestamp' AND kind = 'datetime') AS timestamp,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'telemetry' AND name = 'geometry' AND kind = 'spatial') AS geometry,
        (SELECT feature_type_property_id FROM bcgw_internal.property
          WHERE feature_type = 'telemetry' AND name = 'dop' AND kind = 'number') AS dop
    ), deployments AS (
      SELECT d.submission_feature_id, d.submission_upload_id, d.parent_submission_feature_id,
        array_agg(p.value) FILTER (WHERE p.feature_type_property_id = ids.deployment_animal) AS animal_identifiers,
        string_agg(p.value, ';' ORDER BY p.submission_feature_property_string_id)
          FILTER (WHERE p.feature_type_property_id = ids.deployment_animal) AS animal_id,
        string_agg(p.value, ';' ORDER BY p.submission_feature_property_string_id)
          FILTER (WHERE p.feature_type_property_id = ids.device_key) AS device_key
      FROM bcgw_internal.feature d CROSS JOIN ids
      LEFT JOIN biohub.submission_feature_property_string p ON p.submission_feature_id = d.submission_feature_id
        AND p.feature_type_property_id IN (ids.deployment_animal, ids.device_key)
      WHERE d.feature_type = 'telemetry_deployment'
      GROUP BY d.submission_feature_id, d.submission_upload_id, d.parent_submission_feature_id
    ), animals AS (
      -- Animals in the same upload and parent whose identifier is referenced by the deployment.
      SELECT d.submission_feature_id AS deployment_id, a.submission_feature_id AS animal_feature_id,
        taxon.taxon_id, taxon.scientific_name, taxon.common_name, COALESCE(taxon.allowed, true) AS allowed,
        (SELECT string_agg(l.value, ';' ORDER BY l.ordinal) FROM bcgw_internal.label l
          WHERE l.submission_feature_id = a.submission_feature_id AND l.feature_type = 'animal' AND l.name = 'sex'
        ) AS sex
      FROM deployments d CROSS JOIN ids
      JOIN bcgw_internal.feature a ON a.feature_type = 'animal' AND a.submission_upload_id = d.submission_upload_id
        AND a.parent_submission_feature_id = d.parent_submission_feature_id
      LEFT JOIN bcgw_internal.feature_taxon taxon ON taxon.submission_feature_id = a.submission_feature_id
      WHERE EXISTS (
        SELECT 1 FROM biohub.submission_feature_property_string p
        WHERE p.submission_feature_id = a.submission_feature_id AND p.feature_type_property_id = ids.animal
          AND p.value = ANY(d.animal_identifiers)
      )
    ), deployment_animals AS (
      SELECT deployment_id,
        string_agg(taxon_id, ';' ORDER BY animal_feature_id) FILTER (WHERE allowed) AS taxon_id,
        string_agg(scientific_name, ';' ORDER BY animal_feature_id) FILTER (WHERE allowed) AS scientific_name,
        string_agg(common_name, ';' ORDER BY animal_feature_id) FILTER (WHERE allowed) AS common_name,
        string_agg(sex, ';' ORDER BY animal_feature_id) FILTER (WHERE allowed) AS sex,
        bool_or(allowed) AS allowed
      FROM animals GROUP BY deployment_id
    ), ecological_units AS (
      -- Units linked to an animal in either relation direction, or as its child.
      SELECT links.deployment_id,
        string_agg(DISTINCT unit_type.value || '::' || unit_value.value, ';'
          ORDER BY unit_type.value || '::' || unit_value.value) AS value
      FROM (
        SELECT a.deployment_id, CASE WHEN edge.source_feature_id = a.animal_feature_id
          THEN edge.target_feature_id ELSE edge.source_feature_id END AS feature_id
        FROM animals a JOIN biohub.submission_feature_feature edge
          ON a.animal_feature_id IN (edge.source_feature_id, edge.target_feature_id)
        WHERE edge.source_feature_id <> edge.target_feature_id
        UNION ALL
        SELECT a.deployment_id, child.submission_feature_id
        FROM animals a JOIN bcgw_internal.feature child ON child.parent_submission_feature_id = a.animal_feature_id
      ) links
      CROSS JOIN ids
      JOIN bcgw_internal.feature eu ON eu.submission_feature_id = links.feature_id
        AND eu.feature_type = 'ecological_unit'
      JOIN biohub.submission_feature_property_string unit_type ON unit_type.submission_feature_id = eu.submission_feature_id
        AND unit_type.feature_type_property_id = ids.unit_type
      JOIN biohub.submission_feature_property_string unit_value ON unit_value.submission_feature_id = eu.submission_feature_id
        AND unit_value.feature_type_property_id = ids.unit_value
      GROUP BY links.deployment_id
    )
    -- Only fixes at least three months old are exported. Telemetry geometry is a Point or GeometryCollection.
    SELECT t.submission_feature_id AS feature_id, a.taxon_id, a.scientific_name, a.common_name,
      d.animal_id, a.sex, eu.value AS eco_unit, d.device_key,
      ts.date_value AS date, ts.time_value AS time, EXTRACT(YEAR FROM ts.date_value)::int AS year,
      (SELECT public.ST_Y(public.ST_GeometryN(public.ST_CollectionExtract(p.value, 1), 1))::double precision
        FROM biohub.submission_feature_property_geometry p
        WHERE p.submission_feature_id = t.submission_feature_id AND p.feature_type_property_id = ids.geometry
      ) AS latitude,
      (SELECT public.ST_X(public.ST_GeometryN(public.ST_CollectionExtract(p.value, 1), 1))::double precision
        FROM biohub.submission_feature_property_geometry p
        WHERE p.submission_feature_id = t.submission_feature_id AND p.feature_type_property_id = ids.geometry
      ) AS longitude,
      (SELECT p.value::numeric FROM biohub.submission_feature_property_number p
        WHERE p.submission_feature_id = t.submission_feature_id AND p.feature_type_property_id = ids.dop
        ORDER BY p.submission_feature_property_number_id LIMIT 1
      ) AS dop,
      sub.submission_id, sub.name AS submission_name, t.secured,
      'https://biodiversityhub.gov.bc.ca/submission/' || t.submission_id || '/feature/' || t.submission_feature_id
        AS source
    FROM bcgw_internal.feature t CROSS JOIN ids
    JOIN biohub.submission_feature_property_timestamp ts ON ts.submission_feature_id = t.submission_feature_id
      AND ts.feature_type_property_id = ids.timestamp
      AND ts.date_value + COALESCE(ts.time_value, TIME '00:00') <= LOCALTIMESTAMP - INTERVAL '3 months'
    LEFT JOIN deployments d ON d.submission_feature_id = t.parent_submission_feature_id
    LEFT JOIN deployment_animals a ON a.deployment_id = d.submission_feature_id
    LEFT JOIN ecological_units eu ON eu.deployment_id = d.submission_feature_id
    LEFT JOIN (
      biohub.submission_upload su JOIN biohub.submission sub ON sub.submission_id = su.submission_id
    ) ON su.submission_upload_id = t.submission_upload_id AND su.record_end_date IS NULL
    WHERE t.feature_type = 'telemetry' AND COALESCE(a.allowed, true);

    CREATE VIEW bcgw.wld_observations_public AS SELECT ${observationColumns}
      FROM bcgw_internal.observation WHERE has_sample_site AND NOT secured;
    CREATE VIEW bcgw.wld_observations_all AS SELECT ${observationColumns}
      FROM bcgw_internal.observation WHERE has_sample_site;
    CREATE VIEW bcgw.wld_incidental_public AS SELECT ${observationColumns}
      FROM bcgw_internal.observation WHERE NOT has_sample_site AND NOT secured;
    CREATE VIEW bcgw.wld_incidental_all AS SELECT ${observationColumns}
      FROM bcgw_internal.observation WHERE NOT has_sample_site;
    CREATE VIEW bcgw.wld_telemetry_public AS SELECT ${telemetryColumns}
      FROM bcgw_internal.telemetry WHERE NOT secured;
    CREATE VIEW bcgw.wld_telemetry_all AS SELECT ${telemetryColumns}
      FROM bcgw_internal.telemetry;
    ${comments.join('\n')}
    GRANT SELECT ON ${Object.keys(views)
      .map((view) => `bcgw.${view}`)
      .join(', ')} TO ${role};
  `);
}

/**
 * Drop the BCGW views, schemas and reader role.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  const { DB_USER_BCGW } = process.env;
  if (!DB_USER_BCGW) {
    throw new Error('DB_USER_BCGW is required for BCGW rollback.');
  }
  const role = knex.ref(DB_USER_BCGW).toQuery();

  await knex.raw(`--sql
    DROP SCHEMA bcgw CASCADE;
    DROP SCHEMA bcgw_internal CASCADE;
    DROP ROLE ${role};
  `);
}
