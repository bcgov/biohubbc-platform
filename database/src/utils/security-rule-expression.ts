/**
 * The statements that move each security rule's active expressions from `security_rule_expression` to
 * `security_rule.expression_id`: steps 2 to 8 of migration 20261217130000. They expect `biohub` and `public` on the
 * search path, run in one transaction, and leave `security_rule_expression` in place.
 *
 * A rule with one active expression keeps it. A rule with several gets one `OR` expression of exactly those. A rule
 * with only ended links or ended expressions gets none. The statements stop the transaction when a rule would lose
 * its expression, or when an expression they would reuse is not the one its hash names.
 *
 * This is the migration's own text, so it is not changed once that migration has run in production. It is here and
 * not in the migration file because the api's integration tests can import only a file of the database package that
 * imports nothing itself, and `security-rule-expression-backfill.integration.ts` runs this text against rules with
 * no, one, several and ended expressions. Once the migration has run in production, move the text into the migration
 * and delete this file and that test: the table the statements read no longer exists.
 */
export const securityRuleExpressionBackfillSql = `
  ----------------------------------------------------------------------------------------
  -- 2. Stage the active links.
  --
  -- The lock holds until the migration commits, so a link changed after this read cannot be
  -- committed to a table that is about to be dropped.
  --
  -- Sequencing by hash gives rules with the same set of expressions the same combined hash.
  ----------------------------------------------------------------------------------------
  LOCK TABLE security_rule_expression IN ACCESS EXCLUSIVE MODE;

  CREATE TEMP TABLE tmp_security_rule_active_link ON COMMIT DROP AS
  SELECT
    sre.security_rule_id,
    sre.expression_id,
    e.expression_hash,
    row_number() OVER (PARTITION BY sre.security_rule_id ORDER BY e.expression_hash)::integer AS sequence
  FROM security_rule_expression sre
  JOIN expression e ON e.expression_id = sre.expression_id
  WHERE sre.record_end_date IS NULL
    AND e.record_end_date IS NULL;

  ----------------------------------------------------------------------------------------
  -- 3. Resolve the hash of each rule's one expression.
  --
  -- The combined hash is built to match ExpressionTreeService stableStringify({
  --   type: 'expression',
  --   operator: 'OR',
  --   clauses: [{ sequence, clause_type: 'expression', clause_hash }, ...]
  -- }).
  ----------------------------------------------------------------------------------------
  CREATE TEMP TABLE tmp_security_rule_expression_hash ON COMMIT DROP AS
  SELECT
    active_link.security_rule_id,
    count(*) > 1 AS is_combined,
    CASE
      WHEN count(*) = 1 THEN min(active_link.expression_hash)
      ELSE encode(
        sha256(
          convert_to(
            '{"clauses":[' ||
            string_agg(
              '{"clause_hash":' || to_json(active_link.expression_hash)::text ||
              ',"clause_type":"expression","sequence":' || active_link.sequence::text ||
              '}',
              ',' ORDER BY active_link.sequence
            ) ||
            '],"operator":"OR","type":"expression"}',
            'UTF8'
          )
        ),
        'hex'
      )
    END AS expression_hash
  FROM tmp_security_rule_active_link active_link
  GROUP BY active_link.security_rule_id;

  ----------------------------------------------------------------------------------------
  -- 4. Stop if a combined expression that already exists is not the one its hash names.
  --
  -- A stored hash is trusted only when the expression is an OR of exactly the rule's
  -- expressions. Its clauses can have been deleted or ended since it was written; adding
  -- them back would change what its other owners select, and using it as it is would
  -- change what the rule secures.
  ----------------------------------------------------------------------------------------
  CREATE TEMP TABLE tmp_security_rule_reused_expression ON COMMIT DROP AS
  SELECT DISTINCT
    e.expression_id,
    e.expression_hash,
    e.operator
  FROM tmp_security_rule_expression_hash rule_hash
  JOIN expression e
    ON e.expression_hash = rule_hash.expression_hash
    AND e.record_end_date IS NULL
  WHERE rule_hash.is_combined;

  DO $$
  DECLARE
    mismatched_expression_ids text;
  BEGIN
    WITH expected AS (
      SELECT DISTINCT
        reused.expression_id,
        active_link.sequence,
        active_link.expression_id AS child_expression_id
      FROM tmp_security_rule_reused_expression reused
      JOIN tmp_security_rule_expression_hash rule_hash
        ON rule_hash.expression_hash = reused.expression_hash
        AND rule_hash.is_combined
      JOIN tmp_security_rule_active_link active_link
        ON active_link.security_rule_id = rule_hash.security_rule_id
    ),
    actual AS (
      SELECT
        ec.expression_id,
        ec.sequence,
        ec.child_expression_id
      FROM expression_clause ec
      JOIN tmp_security_rule_reused_expression reused
        ON reused.expression_id = ec.expression_id
      WHERE ec.record_end_date IS NULL
    )
    SELECT string_agg(DISTINCT mismatched.expression_id::text, ', ')
    INTO mismatched_expression_ids
    FROM (
      SELECT expression_id FROM tmp_security_rule_reused_expression WHERE operator <> 'OR'
      UNION ALL
      SELECT expression_id FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual) missing
      UNION ALL
      SELECT expression_id FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected) unexpected
    ) mismatched;

    IF mismatched_expression_ids IS NOT NULL THEN
      RAISE EXCEPTION 'An active expression has the combined hash of a security rule''s expressions but is not an OR of exactly those expressions. expression_id: %', mismatched_expression_ids;
    END IF;
  END;
  $$;

  ----------------------------------------------------------------------------------------
  -- 5. Create or reuse the combined OR expressions.
  --
  -- DISTINCT because rules with the same set share one expression: expression_nuk_hash
  -- allows one active row per hash.
  ----------------------------------------------------------------------------------------
  INSERT INTO expression (operator, expression_hash)
  SELECT DISTINCT
    'OR'::logical_operator_type,
    rule_hash.expression_hash
  FROM tmp_security_rule_expression_hash rule_hash
  WHERE rule_hash.is_combined
    AND NOT EXISTS (
      SELECT 1
      FROM expression e
      WHERE e.expression_hash = rule_hash.expression_hash
        AND e.record_end_date IS NULL
    );

  ----------------------------------------------------------------------------------------
  -- 6. Attach the original expressions as children of the combined expressions created
  --    in step 5. One that already existed is left as it is.
  ----------------------------------------------------------------------------------------
  INSERT INTO expression_clause (expression_id, sequence, child_expression_id)
  SELECT DISTINCT
    combined.expression_id,
    active_link.sequence,
    active_link.expression_id
  FROM tmp_security_rule_expression_hash rule_hash
  JOIN tmp_security_rule_active_link active_link
    ON active_link.security_rule_id = rule_hash.security_rule_id
  JOIN expression combined
    ON combined.expression_hash = rule_hash.expression_hash
    AND combined.record_end_date IS NULL
  WHERE rule_hash.is_combined
    AND NOT EXISTS (
      SELECT 1
      FROM tmp_security_rule_reused_expression reused
      WHERE reused.expression_id = combined.expression_id
    );

  ----------------------------------------------------------------------------------------
  -- 7. Point each rule to its expression.
  ----------------------------------------------------------------------------------------
  UPDATE security_rule sr
  SET expression_id = e.expression_id
  FROM tmp_security_rule_expression_hash rule_hash
  JOIN expression e
    ON e.expression_hash = rule_hash.expression_hash
    AND e.record_end_date IS NULL
  WHERE sr.security_rule_id = rule_hash.security_rule_id;

  ----------------------------------------------------------------------------------------
  -- 8. Stop if a rule lost its expression: screening would skip it and leave its features
  --    unsecured.
  ----------------------------------------------------------------------------------------
  DO $$
  DECLARE
    unlinked_security_rule_ids text;
  BEGIN
    SELECT string_agg(sr.security_rule_id::text, ', ' ORDER BY sr.security_rule_id)
    INTO unlinked_security_rule_ids
    FROM tmp_security_rule_expression_hash rule_hash
    JOIN security_rule sr ON sr.security_rule_id = rule_hash.security_rule_id
    WHERE sr.expression_id IS NULL;

    IF unlinked_security_rule_ids IS NOT NULL THEN
      RAISE EXCEPTION 'Failed to backfill security_rule.expression_id for one or more rules with an active expression. security_rule_id: %', unlinked_security_rule_ids;
    END IF;
  END;
  $$;
`;
