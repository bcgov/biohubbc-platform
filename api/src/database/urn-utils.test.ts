import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { isUrnNarrowedToSubmissionOrFeature, normalizeFeatureUrn, parseFeatureUrn } from './urn-utils';

chai.use(sinonChai);

describe('parseFeatureUrn', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('when called with a valid URN', () => {
    it('returns the correct parsed components', () => {
      const urn = 'urn:123:observation:456';

      const result = parseFeatureUrn(urn);

      expect(result).to.deep.equal({
        submissionId: '123',
        featureTypeName: 'observation',
        submissionFeatureId: '456'
      });
    });
  });

  describe('when called with an invalid URN', () => {
    it('throws an error if the prefix is not "urn"', () => {
      const urn = 'invalid:1:survey:2';

      try {
        parseFeatureUrn(urn);
        expect.fail('Expected function to throw');
      } catch (error) {
        expect((error as Error).message).to.equal(`Invalid URN format: ${urn}`);
      }
    });

    it('throws an error if the URN has too few parts', () => {
      const urn = 'urn:123:survey'; // missing feature ID

      try {
        parseFeatureUrn(urn);
        expect.fail('Expected function to throw');
      } catch (error) {
        expect((error as Error).message).to.equal(`Invalid URN format: ${urn}`);
      }
    });

    it('throws an error if the URN has too many parts', () => {
      const urn = 'urn:1:survey:2:extra';

      try {
        parseFeatureUrn(urn);
        expect.fail('Expected function to throw');
      } catch (error) {
        expect((error as Error).message).to.equal(`Invalid URN format: ${urn}`);
      }
    });
  });
});

describe('isUrnNarrowedToSubmissionOrFeature', () => {
  for (const urn of ['urn:42:survey:*', 'urn:*:survey:7', 'urn:42:survey:7', 'urn:42:*:*', 'urn:*:*:7']) {
    it(`returns true for ${urn}`, () => {
      expect(isUrnNarrowedToSubmissionOrFeature(urn)).to.equal(true);
    });
  }

  for (const urn of ['urn:*:survey:*', 'urn:*:*:*']) {
    it(`returns false for ${urn}`, () => {
      expect(isUrnNarrowedToSubmissionOrFeature(urn)).to.equal(false);
    });
  }

  it('throws an error if the URN is not in the urn format', () => {
    const urn = 'urn:42:survey';

    try {
      isUrnNarrowedToSubmissionOrFeature(urn);
      expect.fail('Expected function to throw');
    } catch (error) {
      expect((error as Error).message).to.equal(`Invalid URN format: ${urn}`);
    }
  });
});

describe('normalizeFeatureUrn', () => {
  it('trims and lowercases the feature type and keeps the other segments', () => {
    expect(normalizeFeatureUrn('urn:12: Telemetry :*')).to.equal('urn:12:telemetry:*');
  });

  it('keeps a wildcard feature type', () => {
    expect(normalizeFeatureUrn('urn:*:*:*')).to.equal('urn:*:*:*');
  });
});
