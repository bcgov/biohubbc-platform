import { expect } from 'chai';
import { describe, it } from 'mocha';
import {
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

  describe('isAccessibleToUser', () => {
    it('requires active team records for scope grants', () => {
      const sql = isAccessibleToUser('wf.submission_feature_id').toLowerCase();

      expect(sql).to.include('join team t on t.team_id = tss.team_id');
      expect(sql).to.include('and t.record_end_date is null');
    });

    it('revalidates cached anchors before treating them as grants', () => {
      const sql = isAccessibleToUser('wf.submission_feature_id').toLowerCase();

      expect(sql).to.include('closure_ready');
      expect(sql).to.include('submission_feature_security');
      expect(sql).to.include('urn_submission_id');
      expect(sql).to.include('urn_feature_type');
      expect(sql).to.include('urn_feature_id');
      expect(sql).to.include('scope_anchor_sf.record_effective_date <= now()');
    });

    it('probes the closure ancestry for a scope anchor instead of a recursive parent walk', () => {
      // Verifies: the rewritten access check resolves ancestry via the precomputed closure
      // (is_ancestor = true) and joins security_scope_anchor on the closure target id — no
      // recursive CTE.

      // Step 1: Build the fragment and lowercase for token matching
      const sql = isAccessibleToUser('wf.submission_feature_id').toLowerCase();

      // Step 2: Verify it reads the closure ancestry
      expect(sql).to.include('submission_feature_closure');
      expect(sql).to.include('is_ancestor');

      // Step 3: Verify the scope anchor is joined on the closure target id
      expect(sql).to.include(
        'security_scope_anchor ssa on ssa.anchor_submission_feature_id = c.target_submission_feature_id'
      );

      // Step 4: Verify it does NOT use the recursive parent walk
      expect(sql).to.not.include('with recursive');
      expect(sql).to.not.include('ancestor_chain');
    });

    it('keeps the candidate feature expression bound to the caller when the caller aliases its row anchor_sf', () => {
      const sql = isAccessibleToUser('anchor_sf.submission_feature_id');

      expect(sql).to.include('WHERE c.source_submission_feature_id = anchor_sf.submission_feature_id');
      expect(sql).to.not.match(/JOIN submission_feature anchor_sf\b/);
      expect(sql).to.not.match(/JOIN feature_type anchor_ft\b/);
    });

    it('contains exactly one bound placeholder for systemUserId', () => {
      // Verifies: only the team_member.system_user_id comparison is parameterized — exactly one `?`

      // Step 1: Build the fragment
      const sql = isAccessibleToUser('wf.submission_feature_id');

      // Step 2: Count `?` placeholders — must be exactly one (the system user id)
      expect(sql.match(/\?/g) || []).to.have.lengthOf(1);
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
