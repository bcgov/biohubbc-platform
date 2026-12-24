import { expect } from 'chai';
import { describe, it } from 'mocha';
import { MAX_SERIES_DEPTH } from '../constants/series';
import { getKnex } from '../database/db';
import {
  buildCallerGrantsQuery,
  buildSecurityFilter,
  buildSeriesIsPublicPredicate,
  buildSeriesPathSubquery,
  buildSeriesSubtreeSubquery,
  buildSubmissionFeatureTerminalSubquery,
  codePropertyValueJson,
  featureReferencePropertyValueJson,
  isAccessibleToUser,
  isEffectivelySecured,
  isSubmissionFeatureCurrent,
  isSubmissionFeatureNotWithdrawn,
  isSubmissionFeaturePublished,
  taxonPropertyValueJson
} from './sql-fragments';

describe('sql-fragments', () => {
  describe('isSubmissionFeaturePublished', () => {
    it('requires only an effective record', () => {
      const sql = isSubmissionFeaturePublished('sf');

      expect(sql).to.equal('sf.record_effective_date <= now()');
    });
  });

  describe('isSubmissionFeatureNotWithdrawn', () => {
    it('requires a published feature or an active upload', () => {
      const sql = isSubmissionFeatureNotWithdrawn('sf');

      expect(sql).to.include('(sf.record_effective_date <= now() OR EXISTS (');
      expect(sql).to.include('active_upload.submission_upload_id = sf.submission_upload_id');
      expect(sql).to.include('active_upload.record_end_date IS NULL');
    });
  });

  describe('isSubmissionFeatureCurrent', () => {
    it('requires a published terminal feature that has not ended', () => {
      const sql = isSubmissionFeatureCurrent('sf');

      expect(sql).to.include('sf.record_effective_date <= now()');
      expect(sql).to.include('(sf.record_end_date IS NULL OR now() < sf.record_end_date)');
      expect(sql).to.include('sf.successor_submission_feature_id IS NULL');
    });
  });

  describe('buildSubmissionFeatureTerminalSubquery', () => {
    it('follows same-submission successors and returns only a current terminal id', () => {
      const sql = buildSubmissionFeatureTerminalSubquery('sf.submission_feature_id').toLowerCase();

      expect(sql).to.include('with recursive successor_chain');
      expect(sql).to.match(/successor_chain[\s\S]*\bunion\b(?!\s+all)/);
      expect(sql).to.include('successor.successor_submission_feature_id');
      expect(sql).to.include('successor.submission_id = chain.submission_id');
      expect(sql).to.include('union');
      expect(sql).to.not.include('union all');
      expect(sql).to.not.include('path');
      expect(sql).to.include('chain.successor_submission_feature_id is null');
      expect(sql).to.include('as terminal_submission_feature_id');
    });

    it('contains zero bound placeholders', () => {
      const sql = buildSubmissionFeatureTerminalSubquery('sf.submission_feature_id');

      expect(sql.match(/\?/g) || []).to.be.empty;
    });
  });

  describe('buildSeriesPathSubquery', () => {
    it('walks from the given series up to its root, at most the depth limit, and aggregates the path root first', () => {
      const sql = buildSeriesPathSubquery('s.series_id').replace(/\s+/g, ' ').trim();

      expect(sql).to.equal(
        '( WITH RECURSIVE series_path_chain AS ( ' +
          'SELECT series_path_anchor.series_id, series_path_anchor.parent_series_id, series_path_anchor.name, ' +
          '1 AS distance FROM series series_path_anchor WHERE series_path_anchor.series_id = s.series_id ' +
          'UNION ALL ' +
          'SELECT series_path_parent.series_id, series_path_parent.parent_series_id, series_path_parent.name, ' +
          'series_path_child.distance + 1 FROM series_path_chain series_path_child ' +
          'JOIN series series_path_parent ON series_path_parent.series_id = series_path_child.parent_series_id ' +
          `WHERE series_path_child.distance < ${MAX_SERIES_DEPTH} ) ` +
          "SELECT jsonb_agg( jsonb_build_object('series_id', series_path_chain.series_id, 'name', " +
          'series_path_chain.name) ORDER BY series_path_chain.distance DESC ) AS path, ' +
          'count(*)::integer AS depth, ' +
          "string_agg(series_path_chain.name, ' / ' ORDER BY series_path_chain.distance DESC) AS path_text, " +
          'array_agg(lower(series_path_chain.name) ORDER BY series_path_chain.distance DESC) AS path_names ' +
          'FROM series_path_chain )'
      );
    });

    it('reads the given series reference once, in the anchor of the walk', () => {
      const sql = buildSeriesPathSubquery('filed.series_id');

      expect(sql).to.equal(
        buildSeriesPathSubquery('s.series_id').replace(
          'series_path_anchor.series_id = s.series_id',
          'series_path_anchor.series_id = filed.series_id'
        )
      );
    });

    it('contains zero bound placeholders', () => {
      const sql = buildSeriesPathSubquery('s.series_id');

      expect(sql.match(/\?/g) || []).to.be.empty;
    });
  });

  describe('buildSeriesSubtreeSubquery', () => {
    it('walks from the given series down through its active subseries, at most the depth limit', () => {
      const sql = buildSeriesSubtreeSubquery('s.series_id').replace(/\s+/g, ' ').trim();

      expect(sql).to.equal(
        '( WITH RECURSIVE series_subtree AS ( ' +
          'SELECT series_subtree_anchor.series_id, 1 AS distance FROM series series_subtree_anchor ' +
          'WHERE series_subtree_anchor.series_id = s.series_id AND series_subtree_anchor.record_end_date IS NULL ' +
          'UNION ALL ' +
          'SELECT series_subtree_child.series_id, series_subtree_parent.distance + 1 ' +
          'FROM series_subtree series_subtree_parent ' +
          'JOIN series series_subtree_child ' +
          'ON series_subtree_child.parent_series_id = series_subtree_parent.series_id ' +
          'WHERE series_subtree_child.record_end_date IS NULL ' +
          `AND series_subtree_parent.distance < ${MAX_SERIES_DEPTH} ) ` +
          'SELECT series_subtree.series_id FROM series_subtree )'
      );
    });

    it('names the root once, so a knex placeholder consumes one binding', () => {
      const sql = buildSeriesSubtreeSubquery('?');

      expect(sql.match(/\?/g)).to.have.lengthOf(1);
    });
  });

  describe('buildSeriesIsPublicPredicate', () => {
    it("holds when the series' subtree has an active submission with a current feature that is not secured", () => {
      const sql = buildSeriesIsPublicPredicate('s.series_id').replace(/\s+/g, ' ').trim();

      const expected = `EXISTS (
        SELECT 1
        FROM ${buildSeriesSubtreeSubquery('s.series_id')} public_series_node
        JOIN submission public_series_submission
          ON public_series_submission.series_id = public_series_node.series_id
        JOIN submission_feature public_series_feature
          ON public_series_feature.submission_id = public_series_submission.submission_id
        WHERE public_series_submission.record_end_date IS NULL
          AND ${isSubmissionFeatureCurrent('public_series_feature')}
          AND NOT ${isEffectivelySecured('public_series_feature.submission_feature_id')}
      )`;
      expect(sql).to.equal(expected.replace(/\s+/g, ' ').trim());
    });

    it('contains zero bound placeholders', () => {
      const sql = buildSeriesIsPublicPredicate('s.series_id');

      expect(sql.match(/\?/g) || []).to.be.empty;
    });
  });

  describe('isEffectivelySecured', () => {
    it('reads the precomputed closure ancestry instead of a recursive parent walk', () => {
      // Verifies: the closure-based fragment probes submission_feature_closure on the
      // ancestry subset (is_ancestor = true), joins security on the target id, and gates
      // on the effective date — without any recursive CTE.

      // Step 1: Build the fragment for a feature id expression and lowercase for token matching
      const sql = isEffectivelySecured('wf.submission_feature_id').toLowerCase();

      // Step 2: Verify it reads the closure ancestry (source side keyed to the candidate feature)
      expect(sql).to.include('submission_feature_closure');
      expect(sql).to.include('is_ancestor');
      expect(sql).to.include('c.source_submission_feature_id =');

      // Step 3: Verify the security join is on the closure target id and its own lifecycle is enforcing
      expect(sql).to.include('sfs.submission_feature_id = c.target_submission_feature_id');
      expect(sql).to.include('sfs.record_effective_date <= now()');
      expect(sql).to.include('(sfs.record_end_date is null or now() < sfs.record_end_date)');
      expect(sql).to.not.include('submission_feature sf_sec');
      expect(sql).to.not.include('sf_sec.record_effective_date');
      expect(sql).to.not.include('sf_sec.record_end_date');

      // Step 4: Verify it does NOT fall back to the recursive parent walk
      expect(sql).to.not.include('with recursive');
      expect(sql).to.not.include('ancestor_chain');
    });

    it('contains zero bound placeholders', () => {
      // Verifies: the closure fragment is fully self-contained SQL with no `?` to bind

      // Step 1: Build the fragment
      const sql = isEffectivelySecured('wf.submission_feature_id');

      // Step 2: Count `?` placeholders — must be none
      expect(sql.match(/\?/g) || []).to.have.lengthOf(0);
    });
  });

  describe('buildCallerGrantsQuery', () => {
    const knex = getKnex();

    it('unions the bitmaps of the scopes held by the caller through active team records', () => {
      const sql = buildCallerGrantsQuery(knex, 42).toSQL().sql.toLowerCase();

      expect(sql).to.include('select rb_or_agg(caller_scope.feature_ids) as feature_ids');
      expect(sql).to.include('from security_scope caller_scope');
      expect(sql).to.include('join team_security_scope caller_tss on caller_tss.team_id = caller_tm.team_id');
      expect(sql).to.include('caller_team.record_end_date is null');
      expect(sql).to.include('caller_tm.record_end_date is null');
    });

    it('reads each scope once however many of the caller teams hold it', () => {
      const sql = buildCallerGrantsQuery(knex, 42).toSQL().sql.toLowerCase();

      expect(sql).to.match(/where caller_scope\.security_scope_id in \(\s*select caller_tss\.security_scope_id/);
    });

    it('references no outer row, so the union does not depend on the candidate', () => {
      const { sql } = buildCallerGrantsQuery(knex, 42).toSQL();
      const qualifiers = new Set(sql.match(/\b[a-z_]+(?=\.)/g));

      expect([...qualifiers].sort()).to.eql(['caller_scope', 'caller_team', 'caller_tm', 'caller_tss']);
      expect(sql).to.not.include('submission_feature_id');
    });

    it('binds exactly the system user id', () => {
      const { sql, bindings } = buildCallerGrantsQuery(knex, 42).toSQL();

      expect(sql.match(/\?/g) || []).to.have.lengthOf(1);
      expect(sql).to.include('caller_tm.system_user_id = ?');
      expect(bindings).to.eql([42]);
    });
  });

  describe('isAccessibleToUser', () => {
    it('grants a secured feature by testing its id against the caller_grants bitmap union', () => {
      const sql = isAccessibleToUser('wf.submission_feature_id').toLowerCase();

      expect(sql).to.include(
        'coalesce(rb_contains((select feature_ids from caller_grants), wf.submission_feature_id), false)'
      );
      expect(sql).to.not.include('rb_or_agg');
      expect(sql).to.not.include('urn_submission_id');
      expect(sql).to.not.include('with recursive');
    });

    it('requires the candidate closure self-loop for a bitmap grant', () => {
      const sql = isAccessibleToUser('wf.submission_feature_id').toLowerCase();

      expect(sql).to.include('granted_ready.source_submission_feature_id = wf.submission_feature_id');
      expect(sql).to.include('granted_ready.target_submission_feature_id = wf.submission_feature_id');
    });

    it('keeps the candidate feature expression bound to the caller when the caller aliases its row caller_scope', () => {
      const sql = isAccessibleToUser('caller_scope.submission_feature_id');

      // The candidate is tested outside the caller_grants read, so the union's own caller_scope cannot capture it.
      expect(sql).to.include('(SELECT feature_ids FROM caller_grants), caller_scope.submission_feature_id), false)');
      expect(sql).to.include('granted_ready.source_submission_feature_id = caller_scope.submission_feature_id');
    });

    it('contains no bound placeholder, because the system user id is bound by the caller_grants CTE', () => {
      const sql = isAccessibleToUser('wf.submission_feature_id');

      expect(sql.match(/\?/g) || []).to.have.lengthOf(0);
    });
  });

  describe('buildSecurityFilter', () => {
    const knex = getKnex();

    it('returns no filter for an internal caller', () => {
      expect(buildSecurityFilter(knex, undefined)).to.equal(null);
    });

    it('filters an anonymous caller to unsecured features without reading caller_grants', () => {
      const { sql, bindings } = buildSecurityFilter(knex, null, 'sf.submission_feature_id')!.toSQL();

      expect(sql).to.match(/^NOT \(/);
      expect(sql).to.not.include('caller_grants');
      expect(bindings).to.eql([]);
    });

    it('reads caller_grants for a signed-in caller and binds nothing itself', () => {
      const { sql, bindings } = buildSecurityFilter(knex, 42, 'sf.submission_feature_id')!.toSQL();

      expect(sql).to.include('(SELECT feature_ids FROM caller_grants), sf.submission_feature_id)');
      expect(bindings).to.eql([]);
    });
  });

  describe('taxonPropertyValueJson', () => {
    it('builds the taxon value object from the aliased taxon row', () => {
      const sql = taxonPropertyValueJson('t');

      expect(sql).to.include('jsonb_build_object(');
      expect(sql).to.include("'taxon_id', t.taxon_id");
      expect(sql).to.include("'tsn', t.itis_tsn");
      expect(sql).to.include("'rank', t.rank");
    });

    it('labels with the scientific name', () => {
      const sql = taxonPropertyValueJson('tx');

      expect(sql).to.include("'label', tx.itis_scientific_name");
      expect(sql).to.not.include('COALESCE(');
    });

    it('contains zero bound placeholders', () => {
      const sql = taxonPropertyValueJson('t');

      expect(sql.match(/\?/g) || []).to.have.lengthOf(0);
    });
  });

  describe('codePropertyValueJson', () => {
    it('builds the code value object from the aliased code and codeset rows', () => {
      const sql = codePropertyValueJson('ccc', 'cs');

      expect(sql).to.include('jsonb_build_object(');
      expect(sql).to.include("'codeset_key', cs.key");
      expect(sql).to.include("'codeset_label', cs.label");
      expect(sql).to.include("'code_key', ccc.key");
      expect(sql).to.include("'code_label', ccc.label");
    });

    it('labels with the code label', () => {
      const sql = codePropertyValueJson('code', 'codeset');

      expect(sql).to.include("'label', code.label");
    });

    it('contains zero bound placeholders', () => {
      const sql = codePropertyValueJson('ccc', 'cs');

      expect(sql.match(/\?/g) || []).to.have.lengthOf(0);
    });
  });

  describe('featureReferencePropertyValueJson', () => {
    it('builds the feature reference value object from the aliased referenced feature row', () => {
      const sql = featureReferencePropertyValueJson('referenced_sf');

      expect(sql).to.include('jsonb_build_object(');
      expect(sql).to.include("'urn', referenced_sf.urn");
      expect(sql).to.include("'label', referenced_sf.urn");
    });

    it('contains zero bound placeholders', () => {
      const sql = featureReferencePropertyValueJson('referenced_sf');

      expect(sql.match(/\?/g) || []).to.have.lengthOf(0);
    });
  });
});
