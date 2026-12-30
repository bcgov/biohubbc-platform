/**
 * Reusable SQL fragment builders for repository queries.
 *
 * These return raw SQL strings intended for interpolation into larger queries.
 * They are NOT parameterized — callers must only pass trusted column references
 * (e.g. 'sf.submission_feature_id'), never user input.
 */

import { Knex } from 'knex';

/**
 * Predicate for a submission_feature row that has been published at least once.
 *
 * For submission features, `record_effective_date` is the publication date: approval sets it,
 * and NULL identifies a draft that has never been published. Superseding a feature does not
 * clear its publication date, so previously published features remain available to direct-ID reads.
 *
 * @param alias SQL alias for submission_feature.
 * @returns SQL predicate with zero placeholders.
 */
export function isSubmissionFeaturePublished(alias: string): string {
  return `${alias}.record_effective_date <= now()`;
}

/**
 * Predicate for a feature that has not been withdrawn: it is published, or the upload that holds it is active.
 *
 * Deleting an upload ends only the `submission_upload` row, so its unreviewed features must be excluded here.
 *
 * @param alias SQL alias for submission_feature.
 * @returns SQL predicate with zero placeholders.
 */
export function isSubmissionFeatureNotWithdrawn(alias: string): string {
  return `(${isSubmissionFeaturePublished(alias)} OR EXISTS (
    SELECT 1
    FROM submission_upload active_upload
    WHERE active_upload.submission_upload_id = ${alias}.submission_upload_id
      AND active_upload.record_end_date IS NULL
  ))`;
}

/**
 * Predicate for a current feature: published, not ended, and without a successor.
 *
 * Lifecycle by read scope:
 * - Submission collection, search, and download paths use this predicate to exclude superseded features. The closure
 *   holds only current features, so a closure self-loop is an equivalent check.
 * - Direct ID lookups use {@link isSubmissionFeaturePublished} instead so previously published features remain
 *   accessible.
 * - Upload-scoped reads apply no lifecycle predicate: every feature of an upload is viewable, including unpublished,
 *   ended, and superseded features.
 * - Reads of a download version's stored feature set apply no lifecycle predicate: the set was resolved under this
 *   predicate when the version was built, and its members stay listed after they are superseded.
 *
 * @param alias SQL alias for submission_feature.
 * @returns SQL predicate with zero placeholders.
 */
export function isSubmissionFeatureCurrent(alias: string): string {
  return `${isSubmissionFeaturePublished(
    alias
  )} AND (${alias}.record_end_date IS NULL OR now() < ${alias}.record_end_date) AND ${alias}.successor_submission_feature_id IS NULL`;
}

/**
 * Parent source id of a submission_feature row, read from its submitted payload. Empty strings mean no parent.
 *
 * @param alias SQL alias for submission_feature.
 * @returns SQL expression with zero placeholders.
 */
export function submissionFeatureParentSourceId(alias: string): string {
  return `NULLIF(${alias}.data->>'parent', '')`;
}

/**
 * Resolve a pending upload feature's parent source id to a parent submission_feature_id.
 *
 * Prefers a pending row from the child's own upload, falling back to the submission's current
 * published rows. Ties resolve to the newest row. Returns NULL when no parent matches.
 *
 * @param childAlias SQL alias for the child submission_feature row.
 * @returns Scalar subquery SQL with zero placeholders.
 */
export function resolveSubmissionFeatureParentId(childAlias: string): string {
  return `(
    SELECT parent.submission_feature_id
    FROM submission_feature AS parent
    WHERE parent.submission_id = ${childAlias}.submission_id
      AND parent.source_id = ${submissionFeatureParentSourceId(childAlias)}
      AND (
        (
          parent.submission_upload_id = ${childAlias}.submission_upload_id
          AND parent.record_effective_date IS NULL
          AND parent.record_end_date IS NULL
        )
        OR (${isSubmissionFeatureCurrent('parent')})
      )
    ORDER BY
      (parent.submission_upload_id = ${childAlias}.submission_upload_id) DESC,
      parent.submission_feature_id DESC
    LIMIT 1
  )`;
}

/**
 * Resolve a submission_feature row to its same-submission terminal current feature.
 *
 * This follows only `successor_submission_feature_id`, rejects cross-submission successor hops,
 * terminates safely on cycles, and returns no row unless the terminal feature is published, not
 * ended, and without a successor. The recursive projection contains only stable feature state, so
 * `UNION` naturally terminates a
 * malformed cycle without carrying and repeatedly copying a path array.
 *
 * @param submissionFeatureId Trusted SQL expression for the starting submission feature ID.
 * @returns Lateral subquery SQL with one `terminal_submission_feature_id` column and zero placeholders.
 */
export function buildSubmissionFeatureTerminalSubquery(submissionFeatureId: string): string {
  return `(WITH RECURSIVE successor_chain AS (
    SELECT
      source.submission_feature_id,
      source.submission_id,
      source.successor_submission_feature_id,
      source.record_effective_date,
      source.record_end_date
    FROM submission_feature source
    WHERE source.submission_feature_id = ${submissionFeatureId}

    UNION

    SELECT
      successor.submission_feature_id,
      successor.submission_id,
      successor.successor_submission_feature_id,
      successor.record_effective_date,
      successor.record_end_date
    FROM successor_chain chain
    JOIN submission_feature successor
      ON successor.submission_feature_id = chain.successor_submission_feature_id
     AND successor.submission_id = chain.submission_id
  )
  SELECT chain.submission_feature_id AS terminal_submission_feature_id
  FROM successor_chain chain
  WHERE ${isSubmissionFeatureCurrent('chain')}
  LIMIT 1)`;
}

/**
 * Body of the `active_security_coverage` CTE: every feature covered by a security assignment that is active now, as
 * a single row with one `feature_ids` column.
 *
 * A query that applies {@link isEffectivelySecured} (directly, or through {@link isAccessibleToUser} or
 * {@link buildSecurityFilter}) must declare this as `active_security_coverage AS MATERIALIZED (...)`, for every kind
 * of caller, anonymous included. The CTE is visible to every subquery nested in the query that declares it, so the
 * coverage is loaded once per query that declares it, however many candidates and however many places test it. A
 * query that applies the check without declaring the CTE fails with "relation active_security_coverage does not
 * exist"; it never reads a feature as unsecured.
 *
 * The body reads `submission_upload_security_assignment.coverage_feature_ids`, which is NOT NULL: `rb_or_agg` skips
 * a NULL, so a row without coverage would secure nothing.
 *
 * `feature_ids` is the union of `coverage_feature_ids` over the assignment rows whose dates are active at the
 * query's `now()`, so an assignment starts and stops securing its features on its dates with no write. It is NULL
 * when no assignment row is active.
 *
 * @param knex - Knex instance
 * @returns Raw `SELECT` returning one row (`feature_ids`: a `roaringbitmap`, or NULL), with no bindings.
 */
export function buildActiveSecurityCoverageQuery(knex: Knex): Knex.Raw {
  return knex.raw(
    `SELECT rb_or_agg(active_coverage.coverage_feature_ids) AS feature_ids
    FROM submission_upload_security_assignment active_coverage
    WHERE ${isSecurityAssignmentActive('active_coverage')}`
  );
}

/**
 * Whether a row of `submission_upload_security_assignment` is active at the query's `now()`: its effective date has
 * arrived and its end date, if it has one, has not.
 *
 * One definition for every reader of the assignment table, so an assignment starts and stops applying on its dates
 * in all of them alike, with no write.
 *
 * Returns a parenthesised boolean SQL expression with zero `?` placeholders.
 *
 * @param alias SQL alias of the `submission_upload_security_assignment` row (e.g. 'assignment')
 * @param clock SQL expression for the moment the dates are judged at. `now()`, the default, is the start of the
 *   transaction, the same in every statement of it. A statement that reads rows another transaction committed while
 *   this one waited for a lock passes `statement_timestamp()`: the dates are days, so a transaction that began
 *   before midnight would otherwise read an assignment made after midnight as not yet in effect.
 */
export function isSecurityAssignmentActive(alias: string, clock: 'now()' | 'statement_timestamp()' = 'now()'): string {
  return `(${alias}.record_effective_date <= ${clock} AND (${alias}.record_end_date IS NULL OR ${clock} < ${alias}.record_end_date))`;
}

/**
 * Whether a row of `submission_upload_security_assignment` is open: in effect at the query's `now()` and with no end
 * date. Narrower than {@link isSecurityAssignmentActive}, which also holds for a row that ends in the future.
 *
 * An add may merge new feature ids into an existing row only when that row is open, because the ids take the row's
 * dates ({@link mergeIntoSecurityAssignmentBitmap}): in an open row they are assigned from now with no end, which is
 * what the add asked for.
 *
 * Returns a parenthesised boolean SQL expression with zero `?` placeholders.
 *
 * @param alias SQL alias of the `submission_upload_security_assignment` row (e.g. 'target')
 */
export function isSecurityAssignmentOpen(alias: string): string {
  return `(${alias}.record_effective_date <= now() AND ${alias}.record_end_date IS NULL)`;
}

/**
 * "Effectively secured" check used on every security-resolving path — the read paths (search, downloads, map feature
 * sets, feature and submission pages) and the scope feature bitmap build: a feature is effectively secured when an
 * active security assignment covers it, or when it has no closure self-loop.
 *
 * Coverage is the `active_security_coverage` CTE ({@link buildActiveSecurityCoverageQuery}), which the query this is
 * placed in (or a query that one is nested in) must declare. It holds each feature an active assignment names and
 * every closure descendant of one, so a feature secured through an ancestor is in it. The check is one in-memory
 * bitmap test per candidate: no closure ancestry walk and no assignment lookup.
 *
 * Coverage is stored per assignment row (`submission_upload_security_assignment.coverage_feature_ids`) and
 * recomputed from the closure in the transaction of whatever changes either: the closure job after it rebuilds a
 * submission's closure, and each assignment writer after its write
 * (`SubmissionFeatureSecurityRepository.updateSecurityCoverage`). Stored coverage and the closure therefore describe
 * the same graph snapshot. The lifecycle of an ancestor is not checked here, as it never was: a feature stays covered
 * by an ancestor the snapshot still links it to, even after that ancestor has been superseded, until the closure job
 * rewrites both together. Approval deletes the submission's closure in its own transaction, so between approval and
 * that job every feature of the submission is hidden by the self-loop check below. The dates of an assignment are
 * not stored in coverage: the `active_security_coverage` CTE unions only the rows active now. Callers remain responsible for limiting the
 * candidate to current features (`isSubmissionFeatureCurrent`).
 *
 * Fails closed on a missing closure. Coverage holds only features the closure held when it was computed, and the
 * closure is rebuilt asynchronously after publication, in a separate transaction. A current, secured feature can
 * therefore transiently — or, on a failed rebuild, indefinitely — have no closure rows and be in no coverage. Rather
 * than read that as "unsecured" (which would leak the feature), the absence of the feature's own self-loop is
 * treated as secured: if we cannot prove a feature is unsecured, we hide it. Under normal operation every current
 * feature carries its self-loop `(F, F)`, so this branch is inert on the happy path.
 *
 * Returns a parenthesised boolean SQL expression with zero `?` placeholders.
 *
 * @param featureIdExpr SQL expression for the candidate submission_feature_id
 *   (e.g. 'wf.submission_feature_id', 'expression_results.submission_feature_id')
 */
export function isEffectivelySecured(featureIdExpr: string): string {
  return `(
    -- NULL coverage is no active assignment anywhere, so nothing is covered.
    COALESCE(rb_contains((SELECT feature_ids FROM active_security_coverage), ${featureIdExpr}), false)
    -- Fail closed: the reflexive self-loop (F, F) is written for every current feature when the
    -- submission closure is built, so its absence means the closure is not built (recompute not yet run, or failed).
    -- We then cannot prove the feature is unsecured — treat it as secured rather than leak it. This is a
    -- direct primary-key probe ((source, target) is the PK).
    OR NOT EXISTS (
      SELECT 1
      FROM submission_feature_closure c
      WHERE c.source_submission_feature_id = ${featureIdExpr}
        AND c.target_submission_feature_id = ${featureIdExpr}
    )
  )`;
}

/**
 * Body of the `caller_grants` CTE: the union of the feature-id bitmaps of every scope the caller's active teams hold,
 * as a single row with one `feature_ids` column.
 *
 * A query that applies {@link isAccessibleToUser} (directly or through {@link buildSecurityFilter}) for a signed-in
 * caller must declare this as `caller_grants AS MATERIALIZED (...)`. The CTE is visible to every subquery nested in
 * the query that declares it, so the union is built once per query that declares `caller_grants`, however many
 * times the check appears inside it. A query that applies the check without declaring the CTE fails with
 * "relation caller_grants does not exist"; it never grants access.
 *
 * The caller's scopes are reached through `team_member` -> `team` -> `team_security_scope`, with the end-date checks
 * on the membership and the team. A scope is read once however many of the caller's teams hold it.
 *
 * `rb_or_agg` skips NULL bitmaps. `feature_ids` is NULL when the caller holds no scope, or only scopes whose bitmap
 * has never been built. A null `systemUserId` matches no membership, so it also yields NULL.
 *
 * The aliases carry the `caller_` prefix so they cannot capture an alias of the query the CTE is declared in.
 *
 * @param knex - Knex instance
 * @param systemUserId - The authenticated user's ID, or null for anonymous.
 * @returns Raw `SELECT` returning one row (`feature_ids`: a `roaringbitmap`, or NULL), bound to `systemUserId`.
 */
export function buildCallerGrantsQuery(knex: Knex, systemUserId: number | null): Knex.Raw {
  return knex.raw(
    `
    SELECT rb_or_agg(caller_scope.feature_ids) AS feature_ids
    FROM security_scope caller_scope
    WHERE caller_scope.security_scope_id IN (
      SELECT caller_tss.security_scope_id
      FROM team_member caller_tm
      JOIN team caller_team
        ON caller_team.team_id = caller_tm.team_id
        AND caller_team.record_end_date IS NULL
      JOIN team_security_scope caller_tss ON caller_tss.team_id = caller_tm.team_id
      WHERE caller_tm.system_user_id = ?
        AND caller_tm.record_end_date IS NULL
    )`,
    [systemUserId]
  );
}

/**
 * Combined security + scope-grant check for authenticated users on the read paths.
 * A feature is accessible when either:
 *
 * 1. The feature is NOT effectively secured (no active security assignment covers it, and its closure is built), OR
 * 2. The feature's id is in the caller's bitmap union (the `caller_grants` CTE, {@link buildCallerGrantsQuery}) AND
 *    the feature has its closure self-loop.
 *
 * Returns a parenthesised boolean SQL expression with zero `?` placeholders. It reads `caller_grants` and, through
 * {@link isEffectivelySecured}, `active_security_coverage` ({@link buildActiveSecurityCoverageQuery}); the query it
 * is placed in (or a query that one is nested in) must declare both.
 *
 * - The union is built once per query that declares `caller_grants`, not once per place this fragment appears and
 *   not once per candidate.
 * - A NULL union (no scopes, or only scopes whose bitmap was never built) grants nothing.
 * - The self-loop probe keeps a granted feature whose closure is not built hidden. Not every reader probes the
 *   candidate's self-loop itself, so the check lives here. It is a primary-key probe.
 * - Callers remain responsible for limiting the candidate to current features (`isSubmissionFeatureCurrent`).
 *
 * A scope's bitmap (`security_scope.feature_ids`) is a computed cache, and this check trusts it: a bitmap hit is not
 * revalidated against anchors, rule assignments or scope URNs. An id that is stale in a bitmap therefore keeps granting
 * a current, self-looped feature until the bitmap is refreshed. The known case is a reload: an upload approval that
 * re-points a child to its parent's successor leaves the child's id in the bitmap until
 * `SecurityScopeService.refreshScopeFeatureBitmapForSubmission` runs. Losing a team membership, a team or a
 * team's scope takes effect on the next query, because those are read live to build the union.
 *
 * @param featureIdExpr SQL expression for the candidate submission_feature_id
 *   (e.g. 'wf.submission_feature_id', 'aggregated_results.submission_feature_id')
 */
export function isAccessibleToUser(featureIdExpr: string): string {
  return `(
    -- Branch 1: feature is NOT effectively secured
    NOT ${isEffectivelySecured(featureIdExpr)}
    -- Branch 2: the feature's id is in the caller's bitmap union, and the feature has its closure self-loop
    OR (
      COALESCE(rb_contains((SELECT feature_ids FROM caller_grants), ${featureIdExpr}), false)
      AND EXISTS (
        SELECT 1
        FROM submission_feature_closure granted_ready
        WHERE granted_ready.source_submission_feature_id = ${featureIdExpr}
          AND granted_ready.target_submission_feature_id = ${featureIdExpr}
      )
    )
  )`;
}

/**
 * Builds a single security filter, applied per candidate feature, that checks:
 *   1. Unsecured — no active security assignment covers the feature, and its closure is built → visible
 *   2. Secured + granted — the feature's id is in the bitmap union of the scopes the user's active teams hold,
 *      and the feature has its closure self-loop → visible
 *   3. Secured + denied — secured and not in the union (or the union is NULL) → filtered out
 *
 * For anonymous users (systemUserId is null), only unsecured features pass.
 *
 * Composes the read-path fragments above:
 * - `isEffectivelySecured` — a feature is "effectively secured" when an active security assignment covers it (it or
 *   an ancestor is assigned a rule), or when its closure is not built.
 * - `isAccessibleToUser` — tests the candidate's id against the caller's bitmap union.
 *
 * For every caller the filter reads the `active_security_coverage` CTE, which the query that owns the filter must
 * declare from {@link buildActiveSecurityCoverageQuery}. For a signed-in caller it also reads the `caller_grants`
 * CTE, declared from {@link buildCallerGrantsQuery}. Each is built once per query that declares it, and that build is
 * not free: the coverage is the union of every active assignment row's coverage in the system, and the grants the
 * union of every scope the caller holds, so each declaration costs O(active assignment rows) or O(scopes the caller
 * holds) once per query, whatever the query reads. After that each candidate costs a couple of primary-key closure
 * probes and two in-memory bitmap tests: per candidate the cost does not depend on the features in scope, the
 * assignments or the caller's scopes. A query that owns the filter and omits either CTE fails in the database; it
 * never returns a secured feature.
 *
 * A bitmap is a computed cache the filter trusts; see `isAccessibleToUser` for what a stale id grants and until when.
 *
 * Shared by the filter-based search wrapper and the expression-tree evaluator so both
 * read paths apply identical security semantics.
 *
 * @param knex - Knex instance
 * @param systemUserId - The authenticated user's ID, or null for anonymous, or undefined
 *   for internal callers that should not be security-filtered.
 * @param submissionFeatureIdColumn - Fully-qualified candidate feature id column.
 * @returns Raw SQL fragment for WHERE clause with no bindings, or null if no filtering needed.
 */
export function buildSecurityFilter(
  knex: Knex,
  systemUserId: number | null | undefined,
  submissionFeatureIdColumn = 'aggregated_results.submission_feature_id'
): Knex.Raw | null {
  if (systemUserId === undefined) {
    return null;
  }

  if (!systemUserId) {
    // Anonymous: only unsecured features
    return knex.raw(`NOT ${isEffectivelySecured(submissionFeatureIdColumn)}`);
  }

  // Authenticated: feature is unsecured OR its id is in the caller's scope bitmap union
  return knex.raw(isAccessibleToUser(submissionFeatureIdColumn));
}

/**
 * Structured value for a taxon-valued submitted property, built from a `taxon` row.
 *
 * The object is the read-model shape returned for taxon references by every indexed-property
 * read path (search result rows and the feature-detail properties list), so the label, the
 * identifiers and their precedence are defined once here:
 * - `taxon_id` — BioHub surrogate key, the link target for the UI
 * - `tsn` — ITIS TSN
 * - `rank` — ITIS rank (nullable), used by the UI to format scientific-name style labels
 * - `label` — display text: the ITIS scientific name, which `taxon` stores NOT NULL
 *
 * Returns a `jsonb_build_object(...)` expression with zero placeholders.
 *
 * @param alias SQL alias for the joined `taxon` row (e.g. 't').
 * @returns SQL expression producing the taxon value object.
 */
export function taxonPropertyValueJson(alias: string): string {
  return `jsonb_build_object(
    'taxon_id', ${alias}.taxon_id,
    'tsn', ${alias}.itis_tsn,
    'rank', ${alias}.rank,
    'label', ${alias}.itis_scientific_name
  )`;
}

/**
 * Structured value for a code-valued submitted property, built from a `contributor_codeset_code` row
 * and its parent `contributor_codeset` row.
 *
 * The object is the read-model shape returned for code references by every indexed-property read
 * path (search result rows and the feature-detail properties list), so the label and the identifiers
 * are defined once here:
 * - `codeset_key` / `codeset_label` — the codeset the code belongs to (machine key, display label)
 * - `code_key` / `code_label` — the code itself (machine key, display label)
 * - `label` — display text: the code label
 *
 * Returns a `jsonb_build_object(...)` expression with zero placeholders.
 *
 * @param codeAlias SQL alias for the joined `contributor_codeset_code` row (e.g. 'ccc').
 * @param codesetAlias SQL alias for the joined `contributor_codeset` row (e.g. 'cs').
 * @returns SQL expression producing the code value object.
 */
export function codePropertyValueJson(codeAlias: string, codesetAlias: string): string {
  return `jsonb_build_object(
    'codeset_key', ${codesetAlias}.key,
    'codeset_label', ${codesetAlias}.label,
    'code_key', ${codeAlias}.key,
    'code_label', ${codeAlias}.label,
    'label', ${codeAlias}.label
  )`;
}

/**
 * Structured value for a feature-valued submitted property, built from the referenced
 * `submission_feature` row.
 *
 * The object is the read-model shape returned for feature references by every indexed-property read
 * path (search result rows and the feature-detail properties list):
 * - `urn` — the referenced feature's URN (`urn:<submission_id>:<feature_type_name>:<submission_feature_id>`),
 *   which identifies the feature a link targets
 * - `label` — display text: the URN
 *
 * Returns a `jsonb_build_object(...)` expression with zero placeholders.
 *
 * @param alias SQL alias for the joined referenced `submission_feature` row (e.g. 'referenced_sf').
 * @returns SQL expression producing the feature reference value object.
 */
export function featureReferencePropertyValueJson(alias: string): string {
  return `jsonb_build_object(
    'urn', ${alias}.urn,
    'label', ${alias}.urn
  )`;
}

/**
 * JSON array of a ticket's active tags, as `[{ tag_id, name, color }]` ordered by case-insensitive name.
 * Returns `[]` when the ticket has no active tags. Both the link and the tag must be active.
 *
 * @param ticketIdExpr Trusted SQL expression for the ticket identifier (e.g. 't.ticket_id').
 * @returns SQL scalar subquery with zero placeholders.
 */
export function activeTicketTagsJson(ticketIdExpr: string): string {
  return `
    COALESCE(
      (
        SELECT json_agg(
          json_build_object('tag_id', tag_summary.tag_id, 'name', tag_summary.name, 'color', tag_summary.color)
          ORDER BY lower(tag_summary.name), tag_summary.tag_id
        )
        FROM ticket_tag tag_link
        JOIN tag tag_summary
          ON tag_summary.tag_id = tag_link.tag_id
          AND tag_summary.record_end_date IS NULL
        WHERE tag_link.ticket_id = ${ticketIdExpr}
          AND tag_link.record_end_date IS NULL
      ),
      '[]'::json
    )
  `;
}

/**
 * `ON CONFLICT` clause that merges an upserted `submission_upload_security_assignment` row into the row that
 * already exists for its upload, rule and source.
 *
 * The existing row gains the new feature ids and nothing else: its dates are never changed. A row has one date pair
 * for every feature it holds, so a merge that moved the dates would also change when the features already in the row
 * are secured, and a feature whose assignment had ended would be secured again by an add that never named it. Such a
 * feature could then anchor a scope grant nobody made.
 *
 * The new ids therefore take the existing row's dates, whatever dates the `INSERT` proposed. Every statement that
 * uses this clause reports, instead of writing, when its row would merge into a row whose dates differ from the ones
 * it proposes (`refused` in each writer of `SubmissionFeatureSecurityRepository`), and the service refuses the write.
 *
 * The write is skipped when the existing row already holds every new id.
 *
 * @param alias SQL alias the `INSERT` gives `submission_upload_security_assignment`.
 * @returns SQL clause with zero placeholders, to follow the `INSERT ... SELECT`.
 */
export function mergeIntoSecurityAssignmentBitmap(alias: string): string {
  return `
    ON CONFLICT (submission_upload_id, security_rule_id, submission_upload_review_id, submission_upload_security_id)
    DO UPDATE SET
      assigned_feature_ids = rb_runoptimize(rb_or(${alias}.assigned_feature_ids, EXCLUDED.assigned_feature_ids))
    WHERE NOT rb_contains(${alias}.assigned_feature_ids, EXCLUDED.assigned_feature_ids)
  `;
}

/**
 * `ON CONFLICT` clause for an insert into `submission_feature_security` that a writer makes beside its write of the
 * assignment bitmaps (`submission_upload_security_assignment`), for each feature a bitmap row gains.
 *
 * A feature has one row per rule, whatever its source (`submission_feature_security_uk1`), while the bitmaps are
 * kept per source. So the row that already exists takes the source and dates the `INSERT` proposes, which are those
 * of the bitmap row the feature is in after the statement. A conflict is a reactivation (the feature leaves an ended
 * or not yet effective bitmap row of another source for the writer's), or a row no bitmap of the upload names for the
 * rule. Either way the bitmaps decide, because they are what the readers read.
 *
 * A row that already has the proposed source and dates is not rewritten: the audit trigger stamps every row that is.
 *
 * @param alias SQL alias the `INSERT` gives `submission_feature_security`.
 * @returns SQL clause with zero placeholders, to follow the `INSERT ... SELECT`.
 */
export function mergeIntoSubmissionFeatureSecurityRow(alias: string): string {
  return `
    ON CONFLICT (submission_feature_id, security_rule_id)
    DO UPDATE SET
      submission_upload_review_id = EXCLUDED.submission_upload_review_id,
      submission_upload_security_id = EXCLUDED.submission_upload_security_id,
      record_effective_date = EXCLUDED.record_effective_date,
      record_end_date = EXCLUDED.record_end_date
    WHERE (
        ${alias}.submission_upload_review_id,
        ${alias}.submission_upload_security_id,
        ${alias}.record_effective_date,
        ${alias}.record_end_date
      ) IS DISTINCT FROM (
        EXCLUDED.submission_upload_review_id,
        EXCLUDED.submission_upload_security_id,
        EXCLUDED.record_effective_date,
        EXCLUDED.record_end_date
      )
  `;
}
