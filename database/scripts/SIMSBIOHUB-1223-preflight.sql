-- SIMSBIOHUB-1218, 1222 and 1223 (security bitmaps) pre-flight. READ-ONLY: every statement is a SELECT.
-- Stops working once SIMSBIOHUB-1269 is released: it drops submission_feature_security.
-- Run against DEV, TEST and PROD before the release is promoted.
-- Statements are schema-qualified, so each can be run by itself in DBeaver.
-- Record the results on the PR.

-- 1. Security rows that are ended, ending later or future-dated.
--    Expected: not_open = 0. No API sets these dates, so a row here was dated by hand. One bitmap row holds one pair of
--    dates for all its features, so such a row may not be carried over as it is: the lead decides about each before the
--    deploy. Nothing in the deploy stops on it.
SELECT count(*) AS not_open,
  count(*) FILTER (WHERE record_end_date <= now()) AS ended,
  count(*) FILTER (WHERE record_end_date > now()) AS ending_later,
  count(*) FILTER (WHERE record_effective_date > now()) AS future_dated,
  (SELECT count(*) FROM biohub.submission_feature_security) AS all_rows
FROM biohub.submission_feature_security
WHERE record_effective_date > now() OR record_end_date IS NOT NULL;

-- 2. Features that may already be published without a rule they should have (the approval problem this release fixes).
--    Expected: 0 rows. Each row is a submission and rule to check by hand; the repair is to add the rule to the current feature.
SELECT successor.submission_id, sfs.security_rule_id, count(*) AS features_missing_the_rule,
  min(sfs.create_date) AS first_rule_added, max(sfs.create_date) AS last_rule_added
FROM biohub.submission_feature_security sfs
JOIN biohub.submission_feature retired ON retired.submission_feature_id = sfs.submission_feature_id
JOIN biohub.submission_feature successor ON successor.submission_feature_id = retired.successor_submission_feature_id
WHERE sfs.record_effective_date <= now() AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
  AND sfs.create_date > successor.create_date
  AND successor.record_effective_date IS NOT NULL AND successor.record_end_date IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM biohub.submission_feature_security kept
    WHERE kept.submission_feature_id = successor.submission_feature_id AND kept.security_rule_id = sfs.security_rule_id
  )
GROUP BY 1, 2 ORDER BY 1, 2;
