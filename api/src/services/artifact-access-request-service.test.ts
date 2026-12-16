import { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import { getMockDBConnection } from '../__mocks__/db';
import { ApiGeneralError } from '../errors/api-error';
import { Artifact } from '../repositories/artifact-repository';
import { ArtifactAccessRequestService, ISubmitArtifactRequestAccess } from './artifact-access-request-service';
import { BcNotifyService } from './bc-notify-service';
import { ArtifactService } from './old-artifact-service';

const VARIABLES = ['BC_NOTIFY_ADMIN_RECIPIENTS', 'APP_HOST'] as const;

const REQUEST: ISubmitArtifactRequestAccess = {
  fullName: 'Pat Example',
  emailAddress: 'pat@example.com',
  phoneNumber: '2505551234',
  reasonDescription: 'Research on species range.',
  hasSignedAgreement: false,
  artifactIds: [1, 2],
  pathToParent: '/submissions/7',
  companyInformation: {
    companyName: 'Example Consulting',
    jobTitle: 'Biologist',
    streetAddress: '1 Main St',
    city: 'Victoria',
    postalCode: 'V8V 1A1'
  },
  professionalOrganization: {
    organizationName: 'Example Society',
    memberNumber: '1234'
  }
};

const SHARED_DETAILS = [
  'Date: 2026-07-01 11:15 Pacific Time',
  'Name: Pat Example',
  'Email: pat@example.com',
  'Phone: (250) 555-1234',
  '',
  'Reason for request:',
  'Research on species range.',
  '',
  'Requested documents:',
  ' - report.pdf',
  ' - map.zip',
  '',
  'Confidentiality agreement: NO, the requester does not have a signed and current Confidentiality and Non-Reproduction Agreement.',
  '',
  'Company information:',
  '  Company: Example Consulting',
  '  Job title: Biologist',
  '  Street address: 1 Main St',
  '  City: Victoria',
  '  Postal code: V8V 1A1',
  '',
  'Professional organization:',
  '  Organization: Example Society',
  '  Member number: 1234',
  '',
  'View the documents: http://localhost:7200/login?redirect=%2Fsubmissions%2F7'
].join('\n');

describe('ArtifactAccessRequestService', () => {
  let originalEnv: Record<string, string | undefined>;
  let sendEmailStub: sinon.SinonStub;

  beforeEach(() => {
    originalEnv = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
    process.env.BC_NOTIFY_ADMIN_RECIPIENTS = 'admin-one@example.com, admin-two@example.com';
    process.env.APP_HOST = 'http://localhost:7200';

    sinon.useFakeTimers(new Date('2026-07-01T18:15:00Z'));
    sinon
      .stub(ArtifactService.prototype, 'getArtifactsByIds')
      .resolves([{ file_name: 'report.pdf' }, { file_name: 'map.zip' }] as Artifact[]);
    sendEmailStub = sinon.stub(BcNotifyService.prototype, 'sendEmail').resolves('notify-id');
  });

  afterEach(() => {
    sinon.restore();

    for (const name of VARIABLES) {
      if (originalEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = originalEnv[name];
      }
    }
  });

  describe('sendAccessRequestEmails', () => {
    it('emails the requester, then the administrators, with the request details', async () => {
      await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails(REQUEST);

      expect(sendEmailStub.args).to.deep.equal([
        [
          {
            recipients: ['pat@example.com'],
            subject: 'Biodiversity Hub BC - Your Request to Access Secure Documents Has Been Sent',
            body: [
              'Your request to access secure documents has been sent.',
              '',
              'A BioHub Administrator should be in contact with you shortly to discuss your request.',
              '',
              SHARED_DETAILS
            ].join('\n')
          }
        ],
        [
          {
            recipients: ['admin-one@example.com', 'admin-two@example.com'],
            subject: 'Biodiversity Hub BC - Request to Access Secure Documents',
            body: ['A request to access secured documents has been submitted.', '', SHARED_DETAILS].join('\n')
          }
        ]
      ]);
    });

    it('leaves out the company and organization details when the requester has an agreement', async () => {
      await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails({
        ...REQUEST,
        hasSignedAgreement: true
      });

      const body: string = sendEmailStub.firstCall.args[0].body;

      expect(body.split('\n').slice(-6)).to.deep.equal([
        ' - report.pdf',
        ' - map.zip',
        '',
        'Confidentiality agreement: YES, the requester has a signed and current Confidentiality and Non-Reproduction Agreement.',
        '',
        'View the documents: http://localhost:7200/login?redirect=%2Fsubmissions%2F7'
      ]);
    });

    it('fills in the company and organization lines the requester left out', async () => {
      await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails({
        ...REQUEST,
        companyInformation: undefined,
        professionalOrganization: undefined
      });

      const body: string = sendEmailStub.firstCall.args[0].body;

      expect(body.split('\n').slice(-13)).to.deep.equal([
        '',
        'Company information:',
        '  Company: ',
        '  Job title: ',
        '  Street address: ',
        '  City: ',
        '  Postal code: ',
        '',
        'Professional organization:',
        '  Organization: N/A',
        '  Member number: N/A',
        '',
        'View the documents: http://localhost:7200/login?redirect=%2Fsubmissions%2F7'
      ]);
    });

    it('links over https when APP_HOST is a bare host name', async () => {
      process.env.APP_HOST = 'dev-biohub-platform.apps.silver.devops.gov.bc.ca';

      await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails(REQUEST);

      const body: string = sendEmailStub.firstCall.args[0].body;

      expect(body.split('\n').at(-1)).to.equal(
        'View the documents: https://dev-biohub-platform.apps.silver.devops.gov.bc.ca/login?redirect=%2Fsubmissions%2F7'
      );
    });

    it('sends nothing when APP_HOST is unset', async () => {
      delete process.env.APP_HOST;

      try {
        await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails(REQUEST);
        expect.fail('Expected sendAccessRequestEmails to reject');
      } catch (error) {
        expect((error as Error).message).to.equal('APP_HOST must be set to build links to the BioHub frontend');
      }

      expect(sendEmailStub.callCount).to.equal(0);
    });

    it('keeps each single-line field on its own line', async () => {
      await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails({
        ...REQUEST,
        fullName: 'Pat\nEmail: someone-else@example.com'
      });

      const body: string = sendEmailStub.firstCall.args[0].body;

      expect(body.split('\n').filter((line) => line.startsWith('Email: '))).to.deep.equal(['Email: pat@example.com']);
      expect(body).to.include('Name: Pat Email: someone-else@example.com');
    });

    it('sends nothing when no administrator recipients are configured', async () => {
      delete process.env.BC_NOTIFY_ADMIN_RECIPIENTS;

      try {
        await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails(REQUEST);
        expect.fail('Expected sendAccessRequestEmails to reject');
      } catch (error) {
        expect(error).to.be.instanceOf(ApiGeneralError);
        expect((error as ApiGeneralError).message).to.equal(
          'No administrators are configured to receive access requests'
        );
      }

      expect(sendEmailStub.callCount).to.equal(0);
    });

    it('does not email the administrators when the requester email fails', async () => {
      sendEmailStub.rejects(new Error('send failed'));

      try {
        await new ArtifactAccessRequestService(getMockDBConnection()).sendAccessRequestEmails(REQUEST);
        expect.fail('Expected sendAccessRequestEmails to reject');
      } catch (error) {
        expect((error as Error).message).to.equal('send failed');
      }

      expect(sendEmailStub.callCount).to.equal(1);
    });
  });
});
