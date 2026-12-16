import { expect } from 'chai';
import { describe } from 'mocha';
import { getBcNotifyAdminRecipients, getBcNotifyConfig, validateBcNotifyConfig } from './bc-notify-config';

const VARIABLES = [
  'BC_NOTIFY_API_URL',
  'BC_NOTIFY_API_KEY',
  'BC_NOTIFY_REQUEST_TIMEOUT_MS',
  'BC_NOTIFY_ADMIN_RECIPIENTS'
] as const;

const INVALID_URL_MESSAGE =
  'BC_NOTIFY_API_URL must be an absolute https URL without credentials, a query or a fragment';

describe('bc-notify-config', () => {
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    originalEnv = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));

    for (const name of VARIABLES) {
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of VARIABLES) {
      if (originalEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = originalEnv[name];
      }
    }
  });

  describe('getBcNotifyConfig', () => {
    it('reads the URL, key and timeout', () => {
      process.env.BC_NOTIFY_API_URL = 'https://notify.example.gov.bc.ca';
      process.env.BC_NOTIFY_API_KEY = 'test-key';
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '5000';

      expect(getBcNotifyConfig()).to.deep.equal({
        apiUrl: 'https://notify.example.gov.bc.ca',
        apiKey: 'test-key',
        requestTimeoutMs: 5000
      });
    });

    it('defaults the timeout to 30000 ms', () => {
      process.env.BC_NOTIFY_API_URL = 'https://notify.example.gov.bc.ca';
      process.env.BC_NOTIFY_API_KEY = 'test-key';

      expect(getBcNotifyConfig().requestTimeoutMs).to.equal(30000);
    });

    it('keeps a path prefix and removes trailing slashes', () => {
      process.env.BC_NOTIFY_API_URL = 'https://gateway.example.gov.bc.ca/pr-12//';
      process.env.BC_NOTIFY_API_KEY = 'test-key';

      expect(getBcNotifyConfig().apiUrl).to.equal('https://gateway.example.gov.bc.ca/pr-12');
    });

    it('accepts plain http for a gateway on the local machine', () => {
      process.env.BC_NOTIFY_API_URL = 'http://localhost:3000/';
      process.env.BC_NOTIFY_API_KEY = 'test-key';

      expect(getBcNotifyConfig().apiUrl).to.equal('http://localhost:3000');
    });

    it('names the URL when only the URL is missing', () => {
      process.env.BC_NOTIFY_API_KEY = 'test-key';

      expect(() => getBcNotifyConfig()).to.throw(Error, /^Missing BC Notify configuration: BC_NOTIFY_API_URL$/);
    });

    it('names the key when only the key is missing', () => {
      process.env.BC_NOTIFY_API_URL = 'https://notify.example.gov.bc.ca';

      expect(() => getBcNotifyConfig()).to.throw(Error, /^Missing BC Notify configuration: BC_NOTIFY_API_KEY$/);
    });

    it('names both when both are missing', () => {
      expect(() => getBcNotifyConfig()).to.throw(
        Error,
        /^Missing BC Notify configuration: BC_NOTIFY_API_URL, BC_NOTIFY_API_KEY$/
      );
    });

    for (const url of [
      'not a url',
      'http://notify.example.gov.bc.ca',
      'ftp://notify.example.gov.bc.ca',
      'https://user:secret@notify.example.gov.bc.ca',
      'https://notify.example.gov.bc.ca/?token=abc',
      'https://notify.example.gov.bc.ca/#fragment'
    ]) {
      it(`rejects ${url} without repeating it`, () => {
        process.env.BC_NOTIFY_API_URL = url;
        process.env.BC_NOTIFY_API_KEY = 'test-key';

        expect(() => getBcNotifyConfig()).to.throw(Error, new RegExp(String.raw`^${INVALID_URL_MESSAGE}$`));
      });
    }

    it('accepts a timeout at the cap', () => {
      process.env.BC_NOTIFY_API_URL = 'https://notify.example.gov.bc.ca';
      process.env.BC_NOTIFY_API_KEY = 'test-key';
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '60000';

      expect(getBcNotifyConfig().requestTimeoutMs).to.equal(60000);
    });

    it('rejects a timeout above the cap, so a send always ends before its job expires', () => {
      process.env.BC_NOTIFY_API_URL = 'https://notify.example.gov.bc.ca';
      process.env.BC_NOTIFY_API_KEY = 'test-key';
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '60001';

      expect(() => getBcNotifyConfig()).to.throw(
        Error,
        /^BC_NOTIFY_REQUEST_TIMEOUT_MS must be at most 60000, received: 60001$/
      );
    });

    it('rejects an unusable timeout', () => {
      process.env.BC_NOTIFY_API_URL = 'https://notify.example.gov.bc.ca';
      process.env.BC_NOTIFY_API_KEY = 'test-key';
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = 'soon';

      expect(() => getBcNotifyConfig()).to.throw(Error, 'BC_NOTIFY_REQUEST_TIMEOUT_MS must be a positive whole number');
    });
  });

  describe('getBcNotifyAdminRecipients', () => {
    it('returns no recipients when the variable is not set', () => {
      expect(getBcNotifyAdminRecipients()).to.deep.equal([]);
    });

    it('returns no recipients when the variable is only separators', () => {
      process.env.BC_NOTIFY_ADMIN_RECIPIENTS = ' , ,';

      expect(getBcNotifyAdminRecipients()).to.deep.equal([]);
    });

    it('trims, drops empty entries and removes duplicates in order', () => {
      process.env.BC_NOTIFY_ADMIN_RECIPIENTS = ' one@example.com,,two@example.com , one@example.com';

      expect(getBcNotifyAdminRecipients()).to.deep.equal(['one@example.com', 'two@example.com']);
    });

    for (const entry of ['not-an-address', 'two@@example.com', '@example.com', 'name@localhost', 'a b@example.com']) {
      it(`rejects ${entry} by position, without repeating it`, () => {
        process.env.BC_NOTIFY_ADMIN_RECIPIENTS = `one@example.com, ${entry}`;

        expect(() => getBcNotifyAdminRecipients()).to.throw(
          Error,
          /^BC_NOTIFY_ADMIN_RECIPIENTS entry 2 is not an email address$/
        );
      });
    }

    it('rejects more addresses than BC Notify accepts', () => {
      process.env.BC_NOTIFY_ADMIN_RECIPIENTS = Array.from({ length: 101 }, (_, index) => `a${index}@example.com`).join(
        ','
      );

      expect(() => getBcNotifyAdminRecipients()).to.throw(
        Error,
        'BC_NOTIFY_ADMIN_RECIPIENTS lists 101 addresses; BC Notify accepts at most 100'
      );
    });
  });

  describe('validateBcNotifyConfig', () => {
    it('passes when nothing is set, so the service starts without email', () => {
      expect(validateBcNotifyConfig()).to.be.undefined;
    });

    it('passes when every value is usable', () => {
      process.env.BC_NOTIFY_API_URL = 'https://notify.example.gov.bc.ca';
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '1000';
      process.env.BC_NOTIFY_ADMIN_RECIPIENTS = 'one@example.com';

      expect(validateBcNotifyConfig()).to.be.undefined;
    });

    it('rejects a malformed URL even without a key', () => {
      process.env.BC_NOTIFY_API_URL = 'http://notify.example.gov.bc.ca';

      expect(() => validateBcNotifyConfig()).to.throw(Error, new RegExp(String.raw`^${INVALID_URL_MESSAGE}$`));
    });

    it('rejects an unusable timeout', () => {
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '0';

      expect(() => validateBcNotifyConfig()).to.throw(
        Error,
        'BC_NOTIFY_REQUEST_TIMEOUT_MS must be a positive whole number'
      );
    });

    it('rejects a timeout above the cap', () => {
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '120000';

      expect(() => validateBcNotifyConfig()).to.throw(Error, 'BC_NOTIFY_REQUEST_TIMEOUT_MS must be at most 60000');
    });

    it('rejects a malformed recipient list', () => {
      process.env.BC_NOTIFY_ADMIN_RECIPIENTS = 'nobody';

      expect(() => validateBcNotifyConfig()).to.throw(
        Error,
        'BC_NOTIFY_ADMIN_RECIPIENTS entry 1 is not an email address'
      );
    });
  });
});
