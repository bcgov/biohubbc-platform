import { IDBConnection } from '../database/db';
import { ApiGeneralError } from '../errors/api-error';
import { getAppBaseUrl } from '../utils/app-url';
import { getBcNotifyAdminRecipients } from '../utils/bc-notify-config';
import { formatPacificTime } from '../utils/pacific-time';
import { formatPhoneNumber, makeLoginUrl } from '../utils/string-utils';
import { BcNotifyService } from './bc-notify-service';
import { DBService } from './db-service';
import { ArtifactService } from './old-artifact-service';

export interface ISubmitArtifactRequestAccess {
  fullName: string;
  emailAddress: string;
  phoneNumber: string;
  reasonDescription: string;
  hasSignedAgreement: boolean;
  artifactIds: number[];
  pathToParent: string;
  companyInformation?: {
    companyName: string;
    jobTitle: string;
    streetAddress: string;
    city: string;
    postalCode: string;
  };
  professionalOrganization?: {
    organizationName?: string;
    memberNumber?: string;
  };
}

/** Subject of the confirmation sent to the requester. */
const REQUESTER_SUBJECT = 'Biodiversity Hub BC - Your Request to Access Secure Documents Has Been Sent';

/** Opening of the confirmation sent to the requester. */
const REQUESTER_HEADER = [
  'Your request to access secure documents has been sent.',
  '',
  'A BioHub Administrator should be in contact with you shortly to discuss your request.'
].join('\n');

/** Subject of the copy sent to the administrators. */
const ADMIN_SUBJECT = 'Biodiversity Hub BC - Request to Access Secure Documents';

/** Opening of the copy sent to the administrators. */
const ADMIN_HEADER = 'A request to access secured documents has been submitted.';

/**
 * Collapse line breaks and runs of whitespace into single spaces.
 *
 * Applied to every single-line field, so a value cannot start a line of its own and pass for
 * another field of the email.
 *
 * @param {string} value Requester-supplied text.
 * @return {*}  {string}
 */
const toSingleLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

/**
 * Build the details both emails share, as plain text.
 *
 * @param {ISubmitArtifactRequestAccess} request The access request.
 * @param {string[]} documentNames File names of the requested documents.
 * @param {string} submittedAt When the request was submitted, formatted for display.
 * @param {string} link Where the requested documents can be viewed.
 * @return {*}  {string}
 */
const buildAccessRequestDetails = (
  request: ISubmitArtifactRequestAccess,
  documentNames: string[],
  submittedAt: string,
  link: string
): string => {
  const lines = [
    `Date: ${submittedAt}`,
    `Name: ${toSingleLine(request.fullName)}`,
    `Email: ${toSingleLine(request.emailAddress)}`,
    `Phone: ${formatPhoneNumber(request.phoneNumber)}`,
    '',
    'Reason for request:',
    request.reasonDescription.trim(),
    '',
    'Requested documents:',
    ...documentNames.map((name) => ` - ${toSingleLine(name)}`),
    '',
    request.hasSignedAgreement
      ? 'Confidentiality agreement: YES, the requester has a signed and current Confidentiality and Non-Reproduction Agreement.'
      : 'Confidentiality agreement: NO, the requester does not have a signed and current Confidentiality and Non-Reproduction Agreement.'
  ];

  // A requester without a signed agreement describes who they are instead.
  if (!request.hasSignedAgreement) {
    const company = request.companyInformation;
    const organization = request.professionalOrganization;

    lines.push(
      '',
      'Company information:',
      `  Company: ${toSingleLine(company?.companyName ?? '')}`,
      `  Job title: ${toSingleLine(company?.jobTitle ?? '')}`,
      `  Street address: ${toSingleLine(company?.streetAddress ?? '')}`,
      `  City: ${toSingleLine(company?.city ?? '')}`,
      `  Postal code: ${toSingleLine(company?.postalCode ?? '')}`,
      '',
      'Professional organization:',
      `  Organization: ${toSingleLine(organization?.organizationName ?? 'N/A')}`,
      `  Member number: ${toSingleLine(organization?.memberNumber ?? 'N/A')}`
    );
  }

  lines.push('', `View the documents: ${link}`);

  return lines.join('\n');
};

/**
 * Sends the emails for a request to access secure documents.
 *
 * @export
 * @class ArtifactAccessRequestService
 * @extends {DBService}
 */
export class ArtifactAccessRequestService extends DBService {
  artifactService: ArtifactService;
  bcNotifyService: BcNotifyService;

  /**
   * @param {IDBConnection} connection Connection used to look up the requested documents.
   */
  constructor(connection: IDBConnection) {
    super(connection);

    this.artifactService = new ArtifactService(connection);
    this.bcNotifyService = new BcNotifyService();
  }

  /**
   * Email a confirmation to the requester and a copy to the administrators listed in
   * `BC_NOTIFY_ADMIN_RECIPIENTS`.
   *
   * Both emails carry the same details: who is asking, why, which documents, and whether they hold
   * a confidentiality agreement.
   *
   * @param {ISubmitArtifactRequestAccess} request The access request.
   * @throws {ApiGeneralError} If no administrator recipients are configured; nothing is sent.
   * @throws {Error} If `APP_HOST` is unset or unusable; nothing is sent.
   * @return {*}  {Promise<void>}
   * @memberof ArtifactAccessRequestService
   */
  async sendAccessRequestEmails(request: ISubmitArtifactRequestAccess): Promise<void> {
    const adminRecipients = getBcNotifyAdminRecipients();

    if (adminRecipients.length === 0) {
      throw new ApiGeneralError('No administrators are configured to receive access requests');
    }

    const artifacts = await this.artifactService.getArtifactsByIds(request.artifactIds);

    const details = buildAccessRequestDetails(
      request,
      artifacts.map((artifact) => artifact.file_name),
      formatPacificTime(new Date()),
      makeLoginUrl(getAppBaseUrl(), request.pathToParent)
    );

    await this.bcNotifyService.sendEmail({
      recipients: [request.emailAddress],
      subject: REQUESTER_SUBJECT,
      body: `${REQUESTER_HEADER}\n\n${details}`
    });

    await this.bcNotifyService.sendEmail({
      recipients: adminRecipients,
      subject: ADMIN_SUBJECT,
      body: `${ADMIN_HEADER}\n\n${details}`
    });
  }
}
