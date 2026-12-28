import { expect } from 'chai';
import { describe, it } from 'mocha';
import { getKnex } from '../database/db';
import {
  buildActiveSecurityCoverageQuery,
  buildCallerGrantsQuery,
  buildSecurityFilter,
  buildSubmissionFeatureTerminalSubquery,
  codePropertyValueJson,
  featureReferencePropertyValueJson,
  isAccessibleToUser,
  isEffectivelySecured,
  isSecurityAssignmentActive,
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

  describe('buildActiveSecurityCoverageQuery', () => {
    const knex = getKnex();

    it('reads the union of coverage over the active assignment rows', () => {
      const { sql, bindings } = buildActiveSecurityCoverageQuery(knex).toSQL();

      expect(sql.trim().replace(/\s+/g, ' ')).to.equal(
        'SELECT rb_or_agg(active_coverage.coverage_feature_ids) AS feature_ids FROM submission_upload_security_assignment active_coverage WHERE (active_coverage.record_effective_date <= now() AND (active_coverage.record_end_date IS NULL OR now() < active_coverage.record_end_date))'
      );
      expect(bindings).to.eql([]);
    });
  });

  describe('isSecurityAssignmentActive', () => {
    it('requires the effective date to have arrived and any end date not to have', () => {
      expect(isSecurityAssignmentActive('assignment')).to.equal(
        '(assignment.record_effective_date <= now() AND (assignment.record_end_date IS NULL OR now() < assignment.record_end_date))'
      );
    });
  });

  describe('isEffectivelySecured', () => {
    it('tests the feature id against the active_security_coverage CTE', () => {
      const sql = isEffectivelySecured('wf.submission_feature_id');

      expect(sql).to.include(
        'COALESCE(rb_contains((SELECT feature_ids FROM active_security_coverage), wf.submission_feature_id), false)'
      );
    });

    it('reaches coverage only through the CTE, so a query that does not declare it cannot run', () => {
      const sql = isEffectivelySecured('wf.submission_feature_id').toLowerCase();

      // The assignment table is not named here: the only source of coverage is the CTE the query must declare, and
      // the only table read is the closure, for the self-loop probe.
      expect(sql).to.not.include('coverage_feature_ids');
      expect(sql).to.not.include('submission_upload_security_assignment');
      expect(sql).to.not.include('submission_feature_security');
      expect(sql.match(/\bfrom\s+[a-z_]+/g)).to.eql([
        'from active_security_coverage',
        'from submission_feature_closure'
      ]);
    });

    it('treats a feature without its closure self-loop as secured', () => {
      const sql = isEffectivelySecured('wf.submission_feature_id');

      expect(sql).to.match(/OR NOT EXISTS \(\s*SELECT 1\s+FROM submission_feature_closure c/);
      expect(sql).to.include('c.source_submission_feature_id = wf.submission_feature_id');
      expect(sql).to.include('c.target_submission_feature_id = wf.submission_feature_id');
      expect(sql).to.not.include('is_ancestor');
    });

    it('contains zero bound placeholders', () => {
      const sql = isEffectivelySecured('wf.submission_feature_id');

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

    it('reads active_security_coverage for an anonymous and for a signed-in caller', () => {
      for (const systemUserId of [null, 42]) {
        const { sql } = buildSecurityFilter(knex, systemUserId, 'sf.submission_feature_id')!.toSQL();

        expect(sql).to.include('(SELECT feature_ids FROM active_security_coverage), sf.submission_feature_id)');
        expect(sql).to.not.include('submission_feature_security');
      }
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
