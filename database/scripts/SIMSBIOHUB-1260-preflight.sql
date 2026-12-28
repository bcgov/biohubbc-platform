-- SIMSBIOHUB-1260 pre-flight. Read-only. Run against DEV, TEST and PROD before the deploy, and keep the output.
--
-- Migration 20261217130000 moves each rule's expression from security_rule_expression onto security_rule and drops
-- that table, so these queries only work before it runs. Nothing here stops the deploy.
-- Query 0 says whether to export the table first. The migration handles every result of queries 1 and 2, which say
-- what to check afterwards.
SET search_path = biohub, public;

-- 0. Every link in the table, ended ones included. Expected: 0 and 0.
--    Ended links are not carried over by the migration and cannot be restored by rolling it back, and queries 1 and 2
--    leave them out. If all_links is not 0, export the table before the deploy.
SELECT
  COUNT(*) AS all_links,
  COUNT(*) FILTER (WHERE record_end_date IS NOT NULL) AS ended_links
FROM security_rule_expression;

-- 1. Rules by how many active expressions they have. Expected: 0 and 0, because the api has never written this table.
--    rules_with_one: after the migration, that many rules have security_rule.expression_id set to the same expression.
--    rules_with_several: each gets one new OR expression. Check those rules against query 2 after the migration.
SELECT
  COUNT(*) FILTER (WHERE n = 1) AS rules_with_one,
  COUNT(*) FILTER (WHERE n > 1) AS rules_with_several
FROM (
  SELECT sre.security_rule_id, COUNT(DISTINCT sre.expression_id) AS n
  FROM security_rule_expression sre
  JOIN expression e ON e.expression_id = sre.expression_id AND e.record_end_date IS NULL
  WHERE sre.record_end_date IS NULL
  GROUP BY sre.security_rule_id
) active_links;

-- 2. Each rule's active expressions. Expected: 0 rows. After the migration, a rule listed here with one expression
--    holds that expression, and a rule with several holds an OR expression whose children are exactly these.
SELECT sre.security_rule_id, ARRAY_AGG(DISTINCT sre.expression_id ORDER BY sre.expression_id) AS expression_ids
FROM security_rule_expression sre
JOIN expression e ON e.expression_id = sre.expression_id AND e.record_end_date IS NULL
WHERE sre.record_end_date IS NULL
GROUP BY sre.security_rule_id
ORDER BY sre.security_rule_id;
