-- SIMSBIOHUB-1218, 1222 and 1223 (security bitmaps) post-deploy check. READ-ONLY: every statement is a SELECT.
-- Statements 5 to 8 stop working once SIMSBIOHUB-1269 is released: it drops submission_feature_security.
-- Run against DEV, TEST and PROD after the database-setup Job has finished and every api and queue pod runs the new image.
-- Statements are schema-qualified, so each can be run by itself in DBeaver.
-- Every query states what it should return. Anything else: do not approve uploads or change rules until it is resolved,
-- and tell the lead. The new readers are already live: a row in 4, a row in 5 marked 'missing from coverage', or a row
-- in 6 under in_rows_not_in_bitmap, is a feature the old readers hid and the new ones may show. Scale the api to zero
-- while it is fixed.
-- Check in OpenShift that no api or queue pod of the old release is running before reading the results.
-- Runtime: 4 and 5 read every assigned feature's closure and every security row. On a laptop copy with 3M features
-- and 5M security rows they took 4 s and 11 s; production is unmeasured.

-- 1. The five migrations are recorded. Expected: 5 rows.
SELECT name, migration_time FROM public.migration
WHERE name IN (
  '20261215120000_submission_upload_security_assignment.ts',
  '20261216120000_security_assignment_coverage.ts',
  '20261217120000_submission_feature_published_index.ts',
  '20261218120000_security_assignment_coverage_not_null.ts',
  '20261219120000_submission_feature_replaced_index.ts'
) ORDER BY name;

-- 2. What the readers depend on is in place. Expected: one row, every column true.
SELECT
  (SELECT attnotnull FROM pg_attribute
   WHERE attrelid = 'biohub.submission_upload_security_assignment'::regclass AND attname = 'coverage_feature_ids') AS coverage_not_null,
  to_regclass('biohub.submission_feature_idx12') IS NOT NULL AS replaced_index_exists;

-- 3. Coverage can be read. Expected: one row; secured_features is 0 only if no rule is assigned anywhere, or no
--    closure has been built yet for the submissions that have rules.
SELECT count(*) AS active_assignment_rows, COALESCE(rb_cardinality(rb_or_agg(coverage_feature_ids)), 0) AS secured_features
FROM biohub.submission_upload_security_assignment
WHERE record_effective_date <= now() AND (record_end_date IS NULL OR now() < record_end_date);

-- 4. CHECK A, stored coverage is what the closure says it should be. Expected: 0 rows.
--    A submission whose closure job has not finished can appear: let the job finish and run it again.
SELECT r.submission_upload_security_assignment_id, su.submission_id, r.submission_upload_id, r.security_rule_id,
  r.coverage_feature_ids IS NULL AS is_null,
  rb_cardinality(r.coverage_feature_ids) AS stored_count,
  rb_cardinality(fresh.ids) AS expected_count
FROM biohub.submission_upload_security_assignment r
JOIN biohub.submission_upload su ON su.submission_upload_id = r.submission_upload_id
CROSS JOIN LATERAL (
  SELECT COALESCE(rb_build_agg(c.source_submission_feature_id), rb_build('{}'::integer[])) AS ids
  FROM rb_iterate(r.assigned_feature_ids) AS assigned(submission_feature_id)
  JOIN biohub.submission_feature_closure c
    ON c.target_submission_feature_id = assigned.submission_feature_id
   AND c.is_ancestor = true
) fresh
WHERE r.coverage_feature_ids IS NULL OR NOT rb_equals(r.coverage_feature_ids, fresh.ids);

-- 5. CHECK B, the bitmaps and the old rows secure the same available features. Expected: 0 rows.
--    'missing from coverage' is the serious one: the new readers show a feature the old readers hid.
WITH active_coverage AS MATERIALIZED (
  SELECT rb_iterate(rb_or_agg(a.coverage_feature_ids)) AS submission_feature_id
  FROM biohub.submission_upload_security_assignment a
  WHERE a.record_effective_date <= now() AND (a.record_end_date IS NULL OR now() < a.record_end_date)
),
secured AS MATERIALIZED (
  SELECT DISTINCT c.source_submission_feature_id AS submission_feature_id
  FROM biohub.submission_feature_security sfs
  JOIN biohub.submission_feature_closure c
    ON c.target_submission_feature_id = sfs.submission_feature_id AND c.is_ancestor = true
  WHERE sfs.record_effective_date <= now() AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
)
SELECT sf.submission_id, sf.submission_feature_id,
  CASE WHEN ac.submission_feature_id IS NULL THEN 'missing from coverage' ELSE 'wrongly covered' END AS problem
FROM biohub.submission_feature sf
JOIN biohub.submission_feature_closure self
  ON self.source_submission_feature_id = sf.submission_feature_id
 AND self.target_submission_feature_id = sf.submission_feature_id
LEFT JOIN active_coverage ac ON ac.submission_feature_id = sf.submission_feature_id
LEFT JOIN secured s ON s.submission_feature_id = sf.submission_feature_id
WHERE sf.record_effective_date <= now() AND (sf.record_end_date IS NULL OR now() < sf.record_end_date)
  AND sf.successor_submission_feature_id IS NULL
  AND (ac.submission_feature_id IS NULL) <> (s.submission_feature_id IS NULL);

-- 6. CHECK C, assigned bitmaps against rows. Expected: 0 rows.
--    in_rows_not_in_bitmap > 0: a rule saved by a pod of the old release during the rollout. Repair before anything else.
WITH w_rows AS (
  SELECT sf.submission_upload_id, sfs.security_rule_id, sfs.submission_upload_review_id,
    sfs.submission_upload_security_id, rb_build_agg(sfs.submission_feature_id) AS feature_ids
  FROM biohub.submission_feature_security sfs
  JOIN biohub.submission_feature sf ON sf.submission_feature_id = sfs.submission_feature_id
  GROUP BY 1, 2, 3, 4
)
SELECT
  COALESCE(a.submission_upload_id, r.submission_upload_id) AS submission_upload_id,
  COALESCE(a.security_rule_id, r.security_rule_id) AS security_rule_id,
  COALESCE(a.submission_upload_review_id, r.submission_upload_review_id) AS submission_upload_review_id,
  COALESCE(a.submission_upload_security_id, r.submission_upload_security_id) AS submission_upload_security_id,
  rb_andnot_cardinality(COALESCE(r.feature_ids, rb_build('{}'::integer[])), COALESCE(a.assigned_feature_ids, rb_build('{}'::integer[]))) AS in_rows_not_in_bitmap,
  rb_andnot_cardinality(COALESCE(a.assigned_feature_ids, rb_build('{}'::integer[])), COALESCE(r.feature_ids, rb_build('{}'::integer[]))) AS in_bitmap_not_in_rows
FROM biohub.submission_upload_security_assignment a
FULL JOIN w_rows r
  ON r.submission_upload_id = a.submission_upload_id
  AND r.security_rule_id = a.security_rule_id
  AND COALESCE(r.submission_upload_review_id::text, '') = COALESCE(a.submission_upload_review_id::text, '')
  AND COALESCE(r.submission_upload_security_id, -1) = COALESCE(a.submission_upload_security_id, -1)
WHERE NOT rb_equals(COALESCE(a.assigned_feature_ids, rb_build('{}'::integer[])), COALESCE(r.feature_ids, rb_build('{}'::integer[])));

-- 7. CHECK D, rows whose dates their bitmap row cannot stand for. Expected: 0 rows.
SELECT sfs.submission_feature_security_id, sfs.submission_feature_id, sfs.security_rule_id,
  sfs.record_effective_date AS row_effective, sfs.record_end_date AS row_end,
  a.submission_upload_security_assignment_id, a.record_effective_date AS bitmap_effective, a.record_end_date AS bitmap_end
FROM biohub.submission_feature_security sfs
JOIN biohub.submission_feature sf ON sf.submission_feature_id = sfs.submission_feature_id
JOIN biohub.submission_upload_security_assignment a
  ON a.submission_upload_id = sf.submission_upload_id
  AND a.security_rule_id = sfs.security_rule_id
  AND a.submission_upload_review_id IS NOT DISTINCT FROM sfs.submission_upload_review_id
  AND a.submission_upload_security_id IS NOT DISTINCT FROM sfs.submission_upload_security_id
WHERE (
    sfs.record_end_date IS DISTINCT FROM a.record_end_date
    AND (sfs.record_end_date IS NULL OR a.record_end_date IS NULL OR sfs.record_end_date > now() OR a.record_end_date > now())
  )
  OR (
    sfs.record_effective_date <> a.record_effective_date
    AND (sfs.record_effective_date > now() OR a.record_effective_date > now())
  )
ORDER BY a.submission_upload_security_assignment_id, sfs.submission_feature_security_id;

-- 8. The submissions list reads the same from bitmaps as from rows. Expected: differing = 0.
--    A submission in differences is one to look at with the lead; with 6 and 7 empty it is not by itself a failed deploy.
WITH old_status AS (
  SELECT s.submission_id,
    CASE
      WHEN COUNT(sf.submission_feature_id) = 0 OR s.security_review_timestamp IS NULL THEN 'PENDING'
      WHEN COUNT(sfs.submission_feature_security_id) = 0 THEN 'UNSECURED'
      WHEN COUNT(sfs.submission_feature_security_id) = COUNT(sf.submission_feature_id) THEN 'SECURED'
      ELSE 'PARTIALLY_SECURED'
    END AS security
  FROM biohub.submission s
  LEFT JOIN biohub.submission_feature sf
    ON sf.submission_id = s.submission_id
   AND sf.record_effective_date <= now() AND (sf.record_end_date IS NULL OR now() < sf.record_end_date)
      AND sf.successor_submission_feature_id IS NULL
  LEFT JOIN biohub.submission_feature_security sfs
    ON sfs.submission_feature_id = sf.submission_feature_id
   AND sfs.record_effective_date <= now()
   AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
  LEFT JOIN biohub.submission_regions sr ON sr.submission_id = s.submission_id
  LEFT JOIN biohub.region_lookup rl ON rl.region_id = sr.region_id
  WHERE s.record_end_date IS NULL
  GROUP BY s.submission_id, s.security_review_timestamp
), new_status AS (
  SELECT s.submission_id,
    CASE
      WHEN feature_security.feature_count = 0 OR s.security_review_timestamp IS NULL THEN 'PENDING'
      WHEN feature_security.assigned_feature_count = 0 THEN 'UNSECURED'
      WHEN feature_security.assigned_feature_count = feature_security.feature_count THEN 'SECURED'
      ELSE 'PARTIALLY_SECURED'
    END AS security
  FROM biohub.submission s
  LEFT JOIN LATERAL (
    SELECT
      count(*) AS feature_count,
      count(*) FILTER (
        WHERE rb_contains(
          (
            SELECT rb_or_agg(assignment.assigned_feature_ids)
            FROM biohub.submission_upload su
            JOIN biohub.submission_upload_security_assignment assignment
              ON assignment.submission_upload_id = su.submission_upload_id
            WHERE su.submission_id = s.submission_id
              AND assignment.record_effective_date <= now()
              AND (assignment.record_end_date IS NULL OR now() < assignment.record_end_date)
          ),
          sf.submission_feature_id
        )
      ) AS assigned_feature_count
    FROM biohub.submission_feature sf
    WHERE sf.submission_id = s.submission_id
      AND sf.record_effective_date <= now() AND (sf.record_end_date IS NULL OR now() < sf.record_end_date)
      AND sf.successor_submission_feature_id IS NULL
  ) feature_security ON true
  WHERE s.record_end_date IS NULL
)
SELECT
  count(*) AS submissions,
  count(*) FILTER (WHERE old_status.security IS DISTINCT FROM new_status.security) AS differing,
  COALESCE(
    jsonb_agg(
      jsonb_build_object('submission_id', submission_id, 'old', old_status.security, 'new', new_status.security)
      ORDER BY submission_id
    ) FILTER (WHERE old_status.security IS DISTINCT FROM new_status.security),
    '[]'::jsonb
  ) AS differences,
  count(*) FILTER (WHERE new_status.security = 'PENDING') AS pending,
  count(*) FILTER (WHERE new_status.security = 'UNSECURED') AS unsecured,
  count(*) FILTER (WHERE new_status.security = 'PARTIALLY_SECURED') AS partially_secured,
  count(*) FILTER (WHERE new_status.security = 'SECURED') AS secured
FROM old_status
FULL JOIN new_status USING (submission_id);
