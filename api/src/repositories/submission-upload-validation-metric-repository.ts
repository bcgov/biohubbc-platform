import SQL from 'sql-template-strings';
import { BaseRepository } from './base-repository';

export class SubmissionUploadValidationMetricRepository extends BaseRepository {
  async computeSubmissionUploadValidationMetrics(submissionUploadId: string): Promise<void> {
    await this.connection.sql(SQL`
      DELETE FROM submission_upload_validation_metric
      WHERE submission_upload_id = ${submissionUploadId}::uuid;
    `);

    await this.connection.sql(SQL`
      WITH cte_statistics AS (
        SELECT
          sf.submission_upload_id,
          sfpn.blueprint_feature_type_property_id,
          fp.feature_property_id,
          fp.display_name AS property_name,
          sfpn.value
        FROM biohub.submission_feature_property_number sfpn
        INNER JOIN biohub.blueprint_feature_type_property bftp
          ON bftp.blueprint_feature_type_property_id = sfpn.blueprint_feature_type_property_id
        INNER JOIN biohub.feature_property fp
          ON fp.feature_property_id = bftp.feature_property_id
        INNER JOIN biohub.submission_feature sf
          ON sf.submission_feature_id = sfpn.submission_feature_id
        WHERE sf.submission_upload_id = ${submissionUploadId}::uuid
      ),
      cte_stats2 AS (
        SELECT
          submission_upload_id,
          feature_property_id,
          blueprint_feature_type_property_id,
          property_name,
          MIN(value) AS min_value,
          MAX(value) AS max_value,
          ROUND(AVG(value), 2) AS avg_value,
          (PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY value))::numeric AS q1_value,
          (PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY value))::numeric AS median_value,
          (PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY value))::numeric AS q3_value,
          COUNT(*)::numeric AS total_count
        FROM cte_statistics
        GROUP BY
          submission_upload_id,
          feature_property_id,
          blueprint_feature_type_property_id,
          property_name
      )
      INSERT INTO submission_upload_validation_metric (
        submission_upload_id,
        blueprint_feature_type_property_id,
        validation_metric_id,
        metric_value
      )
      SELECT
        statistics.submission_upload_id,
        statistics.blueprint_feature_type_property_id,
        vm.validation_metric_id,
        CASE vm.name
          WHEN 'Minimum' THEN statistics.min_value
          WHEN 'Third Quartile' THEN statistics.q3_value
          WHEN 'Maximum' THEN statistics.max_value
          WHEN 'Average' THEN statistics.avg_value
          WHEN 'First Quartile' THEN statistics.q1_value
          WHEN 'Second Quartile' THEN statistics.median_value
          WHEN 'Total Count' THEN statistics.total_count
        END
      FROM cte_stats2 statistics
      CROSS JOIN biohub.validation_metric vm
      WHERE vm.record_end_date IS NULL;
      `);
  }
}
