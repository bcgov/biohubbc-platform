import type { Knex } from 'knex';

/**
 * Adds feature property rules: how the value of a calculated feature property is worked out.
 *
 * - feature_property_rule: one rule in a property's ordered list, saying which value to set and when. The value is an
 *   Equals predicate, so it is stored and validated the same way as the values in expressions, and the property is the
 *   one that predicate refers to. There is no property column, because it could disagree with the predicate.
 *
 * A property's list is always replaced as a whole while a lock is held. No unique index protects the position: it would
 * have to cover the property, which is not a column here.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    --------------------------------------------------------------------------------
    -- FEATURE PROPERTY RULE
    --------------------------------------------------------------------------------

    CREATE TABLE feature_property_rule (
      feature_property_rule_id uuid DEFAULT gen_random_uuid() NOT NULL,
      predicate_id uuid NOT NULL,
      expression_id uuid NOT NULL,
      expression_result boolean DEFAULT true NOT NULL,
      sort integer NOT NULL,
      record_end_date timestamptz(6),
      create_date timestamptz(6) DEFAULT now() NOT NULL,
      create_user integer NOT NULL,
      update_date timestamptz(6),
      update_user integer,
      revision_count integer DEFAULT 0 NOT NULL,
      CONSTRAINT feature_property_rule_pk PRIMARY KEY (feature_property_rule_id),
      CONSTRAINT feature_property_rule_predicate_fk FOREIGN KEY (predicate_id) REFERENCES predicate(predicate_id),
      CONSTRAINT feature_property_rule_expression_fk FOREIGN KEY (expression_id) REFERENCES expression(expression_id),
      CONSTRAINT feature_property_rule_sort_chk CHECK (sort > 0)
    );

    CREATE INDEX feature_property_rule_predicate_idx
      ON feature_property_rule(predicate_id)
      WHERE record_end_date IS NULL;

    COMMENT ON TABLE feature_property_rule IS 'Ordered rules that say how the value of a calculated feature property is worked out: the value to set, and the expression that decides when. The property is the one the predicate refers to.';
    COMMENT ON COLUMN feature_property_rule.feature_property_rule_id IS 'System generated surrogate primary key identifier.';
    COMMENT ON COLUMN feature_property_rule.predicate_id IS 'Foreign key to the Equals predicate that holds the calculated property and the value the rule sets.';
    COMMENT ON COLUMN feature_property_rule.expression_id IS 'Foreign key to the expression that decides when the rule applies.';
    COMMENT ON COLUMN feature_property_rule.expression_result IS 'The result the expression must have for the rule to apply: true when it must match, false when it must not.';
    COMMENT ON COLUMN feature_property_rule.sort IS 'Position of the rule in the list of its property, starting at 1.';
    COMMENT ON COLUMN feature_property_rule.record_end_date IS 'Timestamp for soft delete; null when record is active.';
    COMMENT ON COLUMN feature_property_rule.create_date IS 'The datetime the record was created.';
    COMMENT ON COLUMN feature_property_rule.create_user IS 'The id of the user who created the record.';
    COMMENT ON COLUMN feature_property_rule.update_date IS 'The datetime the record was last updated.';
    COMMENT ON COLUMN feature_property_rule.update_user IS 'The id of the user who last updated the record.';
    COMMENT ON COLUMN feature_property_rule.revision_count IS 'Revision count used for concurrency control.';
    COMMENT ON INDEX feature_property_rule_predicate_idx IS 'Finds the active rules of a feature property through the predicates of that property.';

    CREATE TRIGGER audit_feature_property_rule
      BEFORE INSERT OR UPDATE OR DELETE ON feature_property_rule
      FOR EACH ROW EXECUTE PROCEDURE biohub.tr_audit_trigger();

    CREATE TRIGGER journal_feature_property_rule
      AFTER INSERT OR UPDATE OR DELETE ON feature_property_rule
      FOR EACH ROW EXECUTE PROCEDURE biohub.tr_journal_trigger();
  `);
}

/**
 * Removes the table. The rules in it are lost; the predicates and expressions they used stay stored.
 *
 * @export
 * @param {Knex} knex
 * @return {*}  {Promise<void>}
 */
export async function down(knex: Knex): Promise<void> {
  await knex.raw(`--sql
    SET SEARCH_PATH = biohub, public;

    DROP TABLE IF EXISTS feature_property_rule;
  `);
}
