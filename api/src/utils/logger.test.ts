import { expect } from 'chai';
import { describe, it } from 'mocha';
import { getLogger, redactSecrets } from './logger';

describe('logger', () => {
  describe('getLogger', () => {
    it('returns a logger wrapper with standard log methods', () => {
      const logger = getLogger('myLogger');

      expect(logger).to.be.an('object');
      expect(logger).to.have.property('info').that.is.a('function');
      expect(logger).to.have.property('error').that.is.a('function');
      expect(logger).to.have.property('warn').that.is.a('function');
      expect(logger).to.have.property('debug').that.is.a('function');
      expect(logger).to.have.property('silly').that.is.a('function');
    });
  });

  describe('redactSecrets', () => {
    it('masks credentials and email addresses at any depth, and keeps everything else', () => {
      expect(
        redactSecrets({
          label: 'requestAccess',
          password: 'p',
          headers: { Authorization: 'Bearer t', 'X-API-KEY': 'k' },
          req_body: {
            fullName: 'Pat Example',
            emailAddress: 'pat@example.com',
            recipients: ['team@example.com'],
            nested: [{ email: 'a@example.com', id: 1 }]
          }
        })
      ).to.deep.equal({
        label: 'requestAccess',
        password: '********',
        headers: { Authorization: '********', 'X-API-KEY': '********' },
        req_body: {
          fullName: 'Pat Example',
          emailAddress: '********',
          recipients: '********',
          nested: [{ email: '********', id: 1 }]
        }
      });
    });

    it('returns primitives unchanged', () => {
      expect(redactSecrets('text')).to.equal('text');
      expect(redactSecrets(null)).to.be.null;
    });
  });
});
