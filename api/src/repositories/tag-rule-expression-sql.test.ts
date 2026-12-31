import { expect } from 'chai';
import { describe } from 'mocha';
import { getKnex } from '../database/db';
import { orWhereDataRequestReferencesExpression } from './tag-rule-expression-sql';

const RULE_EXPRESSION_ID = '00000000-0000-0000-0000-000000000001';

/**
 * Render a ticket query restricted to tickets with a data request that refers to what the rule expression refers to.
 *
 * @returns {{ sql: string; bindings: readonly unknown[] }} Native SQL and bindings.
 */
function render(): { sql: string; bindings: readonly unknown[] } {
  return getKnex()('ticket as t')
    .select('t.ticket_id')
    .where((builder) => {
      builder.where('t.ticket_id', 'other-condition');
      orWhereDataRequestReferencesExpression(builder, RULE_EXPRESSION_ID);
    })
    .toSQL()
    .toNative();
}

describe('orWhereDataRequestReferencesExpression', () => {
  it('starts one side from the rule expression and the other from the requests of the ticket being matched', () => {
    // Verifies: the rule id is bound rather than inlined, and requests are limited to the outer ticket row

    // Step 1: Render the condition as an alternative to another condition
    const { sql, bindings } = render();
    const [ruleSide, requestSide] = sql.split('request_predicate AS (');

    // Step 2: Verify it widens the other condition, and the rule id is the only value it binds
    expect(sql).to.match(/"t"\."ticket_id" = \$1 or EXISTS \(/);
    expect(bindings).to.eql(['other-condition', RULE_EXPRESSION_ID]);

    // Step 3: Verify each side starts from its own expressions
    expect(ruleSide).to.include('$2::uuid AS expression_id');
    expect(ruleSide).not.to.include('"data_request"');
    expect(requestSide).to.include('"dr"."ticket_id" = "t"."ticket_id"');
  });

  it('ignores ended requests, downloads, policy statements and policy expressions', () => {
    // Verifies: a request that no longer applies cannot tag the ticket

    // Step 1: Render the condition
    const { sql } = render();

    // Step 2: Verify every table between the ticket and its request expressions is limited to active rows
    for (const alias of ['dr', 'd', 'ps', 'pe']) {
      expect(sql).to.include(`"${alias}"."record_end_date" is null`);
    }
  });
});
