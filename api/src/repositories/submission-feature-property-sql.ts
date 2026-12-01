import { Knex } from 'knex';
import { getKnex } from '../database/db';
import { codePropertyValueJson, featureReferencePropertyValueJson, taxonPropertyValueJson } from './sql-fragments';

/**
 * Builds a lateral join that hydrates the public `properties` JSON object from indexed
 * typed property tables. Multiple rows for the same property, or properties configured
 * as allow_multiple, are surfaced as JSON arrays.
 *
 * Scalar-typed values are emitted as JSON scalars. Reference-typed values are emitted as
 * structured objects carrying a display `label` plus stable identifiers, built by the shared
 * `sql-fragments` builders so search rows and the feature-detail properties list agree:
 * - taxon: `{ taxon_id, tsn, rank, label }`
 * - code: `{ codeset_key, codeset_label, code_key, code_label, label }`
 * - feature: `{ urn, label }`
 *
 * @param {string} featureAlias Trusted alias of the rows hydrated, exposing `submission_feature_id`.
 * @param {Knex.Raw} referenceScope Eligibility of referenced features for the owning workflow.
 * @return {Knex.Raw} Parameterized LEFT JOIN LATERAL SQL fragment
 */
export function buildTypedPropertiesLateralJoinSql(featureAlias: string, referenceScope: Knex.Raw): Knex.Raw {
  const knex = getKnex();
  return knex.raw(
    `
    LEFT JOIN LATERAL (
      SELECT jsonb_object_agg(grouped_properties.name, grouped_properties.value ORDER BY grouped_properties.sort, grouped_properties.name) AS properties
      FROM (
        SELECT
          property_values.name,
          MIN(property_values.sort) AS sort,
          CASE
            WHEN BOOL_OR(property_values.allow_multiple) OR COUNT(*) > 1
              THEN jsonb_agg(property_values.value ORDER BY property_values.ordinal)
            ELSE (array_agg(property_values.value ORDER BY property_values.ordinal))[1]
          END AS value
        FROM (
          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_string_id AS ordinal,
            to_jsonb(p.value) AS value
          FROM submission_feature_property_string p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          JOIN feature_property_type fpt
            ON fpt.feature_property_type_id = fp.feature_property_type_id
           AND fpt.name IN ('string', 'number')
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_paragraph_id AS ordinal,
            to_jsonb(p.value) AS value
          FROM submission_feature_property_paragraph p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_number_id AS ordinal,
            to_jsonb(p.value) AS value
          FROM submission_feature_property_number p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_boolean_id AS ordinal,
            to_jsonb(p.value) AS value
          FROM submission_feature_property_boolean p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_timestamp_id AS ordinal,
            to_jsonb(
              CASE
                WHEN p.date_value IS NOT NULL AND p.time_value IS NOT NULL
                  THEN to_char(p.date_value, 'YYYY-MM-DD') || 'T' || to_char(p.time_value, 'HH24:MI:SS')
                WHEN p.date_value IS NOT NULL
                  THEN to_char(p.date_value, 'YYYY-MM-DD')
                ELSE to_char(p.time_value, 'HH24:MI:SS')
              END
            ) AS value
          FROM submission_feature_property_timestamp p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_code_id AS ordinal,
            ${codePropertyValueJson('ccc', 'cs')} AS value
          FROM submission_feature_property_code p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          JOIN contributor_codeset_code ccc
            ON ccc.contributor_codeset_code_id = p.contributor_codeset_code_id
           AND ccc.record_end_date IS NULL
          JOIN contributor_codeset cs
            ON cs.contributor_codeset_id = ccc.contributor_codeset_id
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_taxon_id AS ordinal,
            ${taxonPropertyValueJson('t')} AS value
          FROM submission_feature_property_taxon p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          JOIN feature_property_type fpt
            ON fpt.feature_property_type_id = fp.feature_property_type_id
           AND fpt.name = 'taxon'
          JOIN taxon t
            ON t.taxon_id = p.taxon_id
           AND t.record_end_date IS NULL
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_geometry_id AS ordinal,
            public.ST_AsGeoJSON(p.value)::jsonb AS value
          FROM submission_feature_property_geometry p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_artifact_id AS ordinal,
            to_jsonb(a.object_key::text) AS value
          FROM submission_feature_property_artifact p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          JOIN artifact a ON a.artifact_id = p.artifact_id AND a.artifact_status = 'uploaded'
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id

          UNION ALL

          SELECT
            fp.name,
            bftp.sort,
            bftp.allow_multiple,
            p.submission_feature_property_feature_id AS ordinal,
            ${featureReferencePropertyValueJson('referenced_sf')} AS value
          FROM submission_feature_property_feature p
          JOIN blueprint_feature_type_property bftp
            ON bftp.blueprint_feature_type_property_id = p.blueprint_feature_type_property_id
          JOIN feature_property fp
            ON fp.feature_property_id = bftp.feature_property_id
          JOIN submission_feature referenced_sf
            ON referenced_sf.submission_feature_id = p.referenced_submission_feature_id
           AND ?
          WHERE p.submission_feature_id = ${featureAlias}.submission_feature_id
        ) AS property_values
        GROUP BY property_values.name
      ) AS grouped_properties
    ) AS typed_properties ON true
  `,
    [referenceScope]
  );
}
