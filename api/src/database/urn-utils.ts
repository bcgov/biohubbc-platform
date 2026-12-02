import { FeatureUrn } from './urn-utils.interface';

/**
 * Get the submission, feature type name, and submission feature ID from an urn
 *
 * Format: "urn:<submissionId>:<featureTypeName>:<submissionFeatureId>"
 *
 * @param {string} urn - The urn of the submission feature record to parse
 * @return {FeatureUrn}  - The keys in the URN
 */
export const parseFeatureUrn = (urn: string): FeatureUrn => {
  const parts = urn.split(':');

  if (parts.length !== 4 || parts[0] !== 'urn') {
    throw new Error(`Invalid URN format: ${urn}`);
  }

  const [, submissionId, featureTypeName, submissionFeatureId] = parts;

  return {
    submissionId: submissionId,
    featureTypeName,
    submissionFeatureId: submissionFeatureId
  };
};

/**
 * Whether an urn names a submission or a feature, that is, has a submission part or a feature part other than `*`
 *
 * Format: "urn:<submissionId>:<featureTypeName>:<submissionFeatureId>"
 *
 * @param {string} urn - The urn to check
 * @return {boolean} - True when the submission part or the feature part is not `*`
 */
export const isUrnNarrowedToSubmissionOrFeature = (urn: string): boolean => {
  const { submissionId, submissionFeatureId } = parseFeatureUrn(urn);

  return submissionId !== '*' || submissionFeatureId !== '*';
};
