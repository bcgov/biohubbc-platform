-- SIMSBIOHUB-1269 (drop biohub.submission_feature_security) preflight. READ-ONLY: every statement is a SELECT.
-- Run against DEV, TEST and PROD before the release that drops the table. Run it once ahead of the maintenance window, so
-- a finding does not stop the release halfway, and again inside the window, with the api and queue scaled to zero, so no
-- rule can change between the check and the drop.
-- Statements are schema-qualified, so each can be run by itself in DBeaver.
-- SIMSBIOHUB-1223 must already be released there: 4, 5 and 6 read the bitmap table it adds.
-- Expect 0 rows from every statement. Any row: stop, do not release, and tell the lead.
-- After the clean run inside the window, back up the table before the release.
-- Table and column comments that name the table are not reported: the migration corrects them.
-- Runtime: 4, 5 and 6 read every security row once.

-- 1. Functions and procedures, in any schema, that name the table. Expect 0 rows.
--    The drop does not stop for most of these: they would fail the next time they are called. A function that names the
--    table only in a comment inside its body is reported too.
SELECT n.nspname AS schema_name, p.oid::regprocedure AS function_name
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE p.prosrc ~* '\msubmission_feature_security\M'
  -- A BEGIN ATOMIC body is not in prosrc.
  OR pg_catalog.pg_get_function_sqlbody(p.oid) ~* '\msubmission_feature_security\M'
ORDER BY 1, 2;

-- 2. Views and materialized views, in any schema, that name the table. Expect 0 rows.
SELECT n.nspname AS schema_name, c.relname AS view_name,
  CASE c.relkind WHEN 'm' THEN 'materialized view' ELSE 'view' END AS kind
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('v', 'm')
  AND pg_catalog.pg_get_viewdef(c.oid) ~* '\msubmission_feature_security\M'
ORDER BY 1, 2;

-- 3. Everything else the drop would stop for: foreign keys to the table, and policies, rules or functions that depend on
--    it or on its row type. Expect 0 rows.
SELECT DISTINCT pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) AS dependent_object
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_type t ON t.oid = c.reltype
JOIN pg_catalog.pg_depend d
  ON (d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = c.oid)
  OR (d.refclassid = 'pg_catalog.pg_type'::regclass AND d.refobjid IN (t.oid, t.typarray))
WHERE c.oid = 'biohub.submission_feature_security'::regclass
  -- Automatic and internal dependents (its own keys, indexes, trigger and sequence) go with the table.
  AND d.deptype = 'n'
ORDER BY 1;

-- 4. Rows without their bitmap entry, and bitmap entries without their row, per upload, rule and source. Expect 0 rows.
--    A feature whose row and bitmap name different sources shows twice, once under each source.
--    One exception to "any row: stop". If the migration stopped after this release's pods started, a rule added since then
--    shows here as a bitmap entry without its row, because this release writes only the bitmaps. That does not block the
--    drop. For a rule removed since then, see 6. Do not go back to a release older than 1223 in that state: it reads the
--    rows, and would show the features of the added rules.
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

-- 5. Rows whose dates their bitmap entry cannot stand for. Expect 0 rows.
--    The backfill merged dates, so a difference counts only if one of the two is not yet in effect or not yet ended.
--    A row that ended while its bitmap entry is open hides more, not less. Still stop, and let the lead decide.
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

-- 6. The rows the migration stops for: rows whose feature is in no bitmap of its upload and rule. Expect 0 rows.
--    Such a row can be the only record that the feature is secured. If the migration stopped after this release's pods
--    started, a rule removed since then leaves its rows here: delete a row only when its rule was removed on purpose.
WITH assigned AS (
  SELECT submission_upload_id, security_rule_id, rb_or_agg(assigned_feature_ids) AS feature_ids
  FROM biohub.submission_upload_security_assignment
  GROUP BY submission_upload_id, security_rule_id
), feature_rows AS (
  SELECT sf.submission_upload_id, sfs.security_rule_id, rb_build_agg(sfs.submission_feature_id) AS feature_ids
  FROM biohub.submission_feature_security sfs
  JOIN biohub.submission_feature sf ON sf.submission_feature_id = sfs.submission_feature_id
  GROUP BY sf.submission_upload_id, sfs.security_rule_id
)
SELECT sfs.submission_feature_security_id, r.submission_upload_id, sfs.submission_feature_id, sfs.security_rule_id,
  sfs.submission_upload_review_id, sfs.submission_upload_security_id, sfs.record_effective_date, sfs.record_end_date
FROM feature_rows r
LEFT JOIN assigned a ON a.submission_upload_id = r.submission_upload_id AND a.security_rule_id = r.security_rule_id
CROSS JOIN LATERAL rb_iterate(rb_andnot(r.feature_ids, COALESCE(a.feature_ids, rb_build('{}'::integer[])))) AS missing(submission_feature_id)
JOIN biohub.submission_feature_security sfs
  ON sfs.submission_feature_id = missing.submission_feature_id AND sfs.security_rule_id = r.security_rule_id
ORDER BY sfs.submission_feature_security_id;
