/**
 * Which scopes one bitmap-build statement updates.
 *
 * A scope that names a submission reads only that submission's features, through the
 * (submission_id, submission_feature_id) index; a `*` scope reads every submission. The two statements differ only
 * in that predicate and in which scopes they update.
 */
export type ScopeFeatureBitmapTarget = 'scopes-naming-a-submission' | 'scopes-covering-every-submission';

/**
 * Options that narrow the scopes a bitmap-build statement updates.
 */
export interface ScopeFeatureBitmapSqlOptions {
  /**
   * Update only scopes whose bitmap has never been built (`feature_ids IS NULL`), leaving every built bitmap as it is.
   */
  onlyUnbuilt?: boolean;
}

/**
 * Build the `UPDATE security_scope` statement that sets `feature_ids` from each scope's URN, without a trailing
 * semicolon. The statement expects `biohub` and `public` on the search path.
 *
 * A scope's bitmap holds its anchors, the topmost current features that match its URN and are effectively secured,
 * and every available (current, closure-built) descendant of those anchors, of any feature type. The anchor rules
 * mirror `SecurityScopeRepository.buildScopeFeatureIdsQuery` in the api; they are kept here because the database
 * package cannot import api code, and migrations and seeds share this one copy.
 *
 * Migration 20261203130100 runs this text, so editing it changes what that migration does on a fresh database
 * while every deployed database keeps the bitmaps it built. Change the rule with a new migration that rebuilds the
 * bitmaps, and keep this text in step with it.
 *
 * Only scopes with an active allow statement of an active approved policy are written; such a scope that covers no
 * feature gets an empty bitmap. Updating `feature_ids` alone fires no trigger.
 *
 * The text is indented for interpolation at four spaces inside a migration's `knex.raw` template.
 *
 * @param {ScopeFeatureBitmapTarget} target The scopes the statement updates.
 * @param {ScopeFeatureBitmapSqlOptions} [options={}] Further narrowing of the scopes the statement updates.
 * @return {*}  {string} The statement text.
 */
export const buildScopeFeatureBitmapUpdateSql = (
  target: ScopeFeatureBitmapTarget,
  options: ScopeFeatureBitmapSqlOptions = {}
): string => {
  const namesSubmission = target === 'scopes-naming-a-submission';

  const submissionPredicate = namesSubmission
    ? `        -- Read only the scope's own submission. The cast is safe: the security_scope_urn_validation trigger
        -- casts every non-* submission id to integer.
        AND anchor.submission_id = ss.urn_submission_id::integer
`
    : '';

  const targetPredicate = namesSubmission ? `ss.urn_submission_id <> '*'` : `ss.urn_submission_id = '*'`;

  const unbuiltPredicate = options.onlyUnbuilt
    ? `
      AND ss.feature_ids IS NULL`
    : '';

  return `UPDATE security_scope ss
    SET feature_ids = rb_runoptimize(COALESCE((
      SELECT rb_build_agg(member.submission_feature_id)
      FROM submission_feature anchor
      JOIN feature_type anchor_ft ON anchor_ft.feature_type_id = anchor.feature_type_id
      -- Every feature the anchor reaches down to, including the anchor through its own self-loop.
      JOIN submission_feature_closure reach
        ON reach.target_submission_feature_id = anchor.submission_feature_id
       AND reach.is_ancestor = true
      JOIN submission_feature member
        ON member.submission_feature_id = reach.source_submission_feature_id
      WHERE
        -- The anchor is current: published, not ended, and without a successor.
        anchor.record_effective_date <= now()
        AND (anchor.record_end_date IS NULL OR now() < anchor.record_end_date)
        AND anchor.successor_submission_feature_id IS NULL
        -- The anchor's closure is built.
        AND EXISTS (
          SELECT 1
          FROM submission_feature_closure closure_ready
          WHERE closure_ready.source_submission_feature_id = anchor.submission_feature_id
            AND closure_ready.target_submission_feature_id = anchor.submission_feature_id
        )
${submissionPredicate}        -- The anchor matches the scope's URN.
        AND (ss.urn_submission_id = anchor.submission_id::text OR ss.urn_submission_id = '*')
        AND (ss.urn_feature_type = anchor_ft.name OR ss.urn_feature_type = '*')
        AND (ss.urn_feature_id = anchor.submission_feature_id::text OR ss.urn_feature_id = '*')
        -- The anchor is effectively secured: it or a closure ancestor has an enforcing security assignment,
        -- or its closure is missing (fail closed).
        AND (
          EXISTS (
            SELECT 1
            FROM submission_feature_closure c
            JOIN submission_feature_security sfs ON sfs.submission_feature_id = c.target_submission_feature_id
            WHERE c.source_submission_feature_id = anchor.submission_feature_id
              AND c.is_ancestor = true
              AND sfs.record_effective_date <= now()
              AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
          )
          OR NOT EXISTS (
            SELECT 1
            FROM submission_feature_closure c
            WHERE c.source_submission_feature_id = anchor.submission_feature_id
              AND c.target_submission_feature_id = anchor.submission_feature_id
          )
        )
        -- No proper ancestor also matches the URN and is effectively secured, so the anchor is the topmost
        -- match. The ancestor's own lifecycle is deliberately not checked.
        AND NOT EXISTS (
          SELECT 1
          FROM submission_feature_closure ancestry
          JOIN submission_feature ancestor
            ON ancestor.submission_feature_id = ancestry.target_submission_feature_id
          JOIN feature_type ancestor_ft ON ancestor_ft.feature_type_id = ancestor.feature_type_id
          WHERE ancestry.source_submission_feature_id = anchor.submission_feature_id
            AND ancestry.target_submission_feature_id <> anchor.submission_feature_id
            AND ancestry.is_ancestor = true
            AND (ss.urn_submission_id = ancestor.submission_id::text OR ss.urn_submission_id = '*')
            AND (ss.urn_feature_type = ancestor_ft.name OR ss.urn_feature_type = '*')
            AND (ss.urn_feature_id = ancestor.submission_feature_id::text OR ss.urn_feature_id = '*')
            AND (
              EXISTS (
                SELECT 1
                FROM submission_feature_closure c
                JOIN submission_feature_security sfs ON sfs.submission_feature_id = c.target_submission_feature_id
                WHERE c.source_submission_feature_id = ancestor.submission_feature_id
                  AND c.is_ancestor = true
                  AND sfs.record_effective_date <= now()
                  AND (sfs.record_end_date IS NULL OR now() < sfs.record_end_date)
              )
              OR NOT EXISTS (
                SELECT 1
                FROM submission_feature_closure c
                WHERE c.source_submission_feature_id = ancestor.submission_feature_id
                  AND c.target_submission_feature_id = ancestor.submission_feature_id
              )
            )
        )
        -- The member is available: current, with its closure built.
        AND member.record_effective_date <= now()
        AND (member.record_end_date IS NULL OR now() < member.record_end_date)
        AND member.successor_submission_feature_id IS NULL
        AND EXISTS (
          SELECT 1
          FROM submission_feature_closure closure_ready
          WHERE closure_ready.source_submission_feature_id = member.submission_feature_id
            AND closure_ready.target_submission_feature_id = member.submission_feature_id
        )
    ), rb_build('{}'::integer[])))
    WHERE ${targetPredicate}${unbuiltPredicate}
      AND EXISTS (
        SELECT 1
        FROM policy_statement ps
        JOIN policy p ON p.policy_id = ps.policy_id
        WHERE ps.security_scope_id = ss.security_scope_id
          AND ps.record_end_date IS NULL
          AND ps.effect = 'allow'
          AND p.record_end_date IS NULL
          AND p.status = 'approved'
      )`;
};
