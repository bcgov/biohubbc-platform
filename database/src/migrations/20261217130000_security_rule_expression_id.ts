import type { Knex } from 'knex';
import { securityRuleExpressionBackfillSql } from '../utils/security-rule-expression';

/**
 * Stores a security rule's expression on the rule, as `tag_rule.expression_id` does, and drops
 * `security_rule_expression`.
 *
 * A rule with one active expression keeps it. A rule with several gets one `OR` expression of exactly those, because
 * screening applied a rule when any of them matched. A rule with only ended links or ended expressions gets none,
 * because screening ignored those.
 *
 * Inactive and ended rules are moved too, so a rule that is turned back on still has its expression.
 *
 * Steps 2 to 8 are `securityRuleExpressionBackfillSql`, kept in `../utils/security-rule-expression.ts` so the api's
 * backfill integration test can run the same text. If step 4 or step 8 stops the migration, nothing has changed: the
 * message names the expression or the rules to correct before running it again.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ----------------------------------------------------------------------------------------
    -- 1. Add the optional expression reference to security_rule.
    --
    -- No delete action: a cascade or a set null would silently stop a rule securing.
    ----------------------------------------------------------------------------------------
    ALTER TABLE security_rule
      ADD COLUMN expression_id UUID;

    ALTER TABLE security_rule
      ADD CONSTRAINT security_rule_expression_fk FOREIGN KEY (expression_id) REFERENCES expression(expression_id);

    CREATE INDEX security_rule_expression_id_idx ON security_rule(expression_id);

    COMMENT ON COLUMN security_rule.expression_id IS 'Optional foreign key to the root expression that selects the features this rule secures during automatic screening. Null for a rule that is only applied by hand.';

    ----------------------------------------------------------------------------------------
    -- 2 to 8. Give each rule its one expression, and stop if a rule would lose it.
    ----------------------------------------------------------------------------------------
    ${securityRuleExpressionBackfillSql}

    ----------------------------------------------------------------------------------------
    -- 9. Drop the link table.
    ----------------------------------------------------------------------------------------
    DROP TABLE security_rule_expression;
  `);
}

/**
 * Recreates `security_rule_expression`, with the definition from 20260420160000_property_conditions.ts, and links each
 * rule to the expression it holds.
 *
 * Expressions that were combined stay combined, so such a rule gets one link to its `OR` expression. Ended links are
 * not restored.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    ----------------------------------------------------------------------------------------
    -- 1. Recreate the link table.
    ----------------------------------------------------------------------------------------
    CREATE TABLE security_rule_expression (
      security_rule_expression_id uuid DEFAULT public.gen_random_uuid() NOT NULL,
      security_rule_id integer NOT NULL,
      expression_id uuid NOT NULL,
      record_end_date timestamptz(6),
      create_date timestamptz(6) DEFAULT now() NOT NULL,
      create_user integer NOT NULL,
      update_date timestamptz(6),
      update_user integer,
      revision_count integer DEFAULT 0 NOT NULL,
      CONSTRAINT security_rule_expression_pk PRIMARY KEY (security_rule_expression_id),
      CONSTRAINT security_rule_expression_fk1
        FOREIGN KEY (security_rule_id)
        REFERENCES security_rule(security_rule_id)
        ON DELETE CASCADE,
      CONSTRAINT security_rule_expression_fk2
        FOREIGN KEY (expression_id)
        REFERENCES expression(expression_id)
        ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX security_rule_expression_nuk1
      ON security_rule_expression(security_rule_id, expression_id)
      WHERE record_end_date IS NULL;

    CREATE INDEX security_rule_expression_idx1 ON security_rule_expression(security_rule_id);
    CREATE INDEX security_rule_expression_idx2 ON security_rule_expression(expression_id);
    CREATE INDEX security_rule_expression_idx3
      ON security_rule_expression(expression_id)
      WHERE record_end_date IS NULL;
    CREATE INDEX security_rule_expression_idx4
      ON security_rule_expression(security_rule_id)
      WHERE record_end_date IS NULL;

    COMMENT ON TABLE security_rule_expression IS 'Join table linking a security rule to a root expression. Only active root expressions (no active parent) are allowed.';
    COMMENT ON COLUMN security_rule_expression.security_rule_expression_id IS 'System generated UUID surrogate primary key identifier.';
    COMMENT ON COLUMN security_rule_expression.security_rule_id IS 'Foreign key to security_rule.';
    COMMENT ON COLUMN security_rule_expression.expression_id IS 'Foreign key to root expression.';
    COMMENT ON COLUMN security_rule_expression.record_end_date IS 'Timestamp for soft delete; null when record is active.';
    COMMENT ON COLUMN security_rule_expression.create_date IS 'The datetime the record was created.';
    COMMENT ON COLUMN security_rule_expression.create_user IS 'The id of the user who created the record.';
    COMMENT ON COLUMN security_rule_expression.update_date IS 'The datetime the record was last updated.';
    COMMENT ON COLUMN security_rule_expression.update_user IS 'The id of the user who last updated the record.';
    COMMENT ON COLUMN security_rule_expression.revision_count IS 'Revision count used for concurrency control.';

    CREATE TRIGGER audit_security_rule_expression
      BEFORE INSERT OR UPDATE OR DELETE ON security_rule_expression
      FOR EACH ROW EXECUTE PROCEDURE biohub.tr_audit_trigger();
    CREATE TRIGGER journal_security_rule_expression
      AFTER INSERT OR UPDATE OR DELETE ON security_rule_expression
      FOR EACH ROW EXECUTE PROCEDURE biohub.tr_journal_trigger();

    ----------------------------------------------------------------------------------------
    -- 2. Link each rule to its expression.
    ----------------------------------------------------------------------------------------
    INSERT INTO security_rule_expression (security_rule_id, expression_id)
    SELECT sr.security_rule_id, sr.expression_id
    FROM security_rule sr
    WHERE sr.expression_id IS NOT NULL;

    ----------------------------------------------------------------------------------------
    -- 3. Remove the reference from security_rule.
    ----------------------------------------------------------------------------------------
    DROP INDEX IF EXISTS security_rule_expression_id_idx;

    ALTER TABLE security_rule
      DROP CONSTRAINT IF EXISTS security_rule_expression_fk,
      DROP COLUMN IF EXISTS expression_id;
  `);
}
