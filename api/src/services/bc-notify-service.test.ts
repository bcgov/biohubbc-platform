import { AxiosError, AxiosHeaders, InternalAxiosRequestConfig } from 'axios';
import chai, { expect } from 'chai';
import { describe } from 'mocha';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { inspect } from 'node:util';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import winston from 'winston';
import { mockAxiosResponse } from '../__mocks__/axios';
import { ApiGeneralError } from '../errors/api-error';
import { BcNotifyError } from '../errors/bc-notify-error';
import { ensureHTTPError } from '../errors/http-error';
import { BcNotifyEmail, BcNotifyService, bcNotifyServiceDependencies } from './bc-notify-service';

chai.use(sinonChai);

const VARIABLES = ['BC_NOTIFY_API_URL', 'BC_NOTIFY_API_KEY', 'BC_NOTIFY_REQUEST_TIMEOUT_MS'] as const;

const API_URL = 'https://notify.example.gov.bc.ca';
const API_KEY = 'key-7f3a9c1e-secret';
const RECIPIENT = 'person@example.com';

const EMAIL: BcNotifyEmail = {
  recipients: [RECIPIENT, 'team@example.com'],
  subject: 'Subject line',
  body: 'Body text'
};

/**
 * Everything an error exposes once it leaves the client: its fields, its JSON form (what pg-boss
 * stores in `pgboss.job.output`), the response an API client receives, and a full inspection
 * including non-enumerable properties.
 *
 * @param {unknown} error The error the client threw.
 * @return {*}  {string}
 */
const exposedText = (error: unknown): string => {
  const httpError = ensureHTTPError(error);

  return [
    JSON.stringify(error),
    JSON.stringify({ message: httpError.message, errors: httpError.errors }),
    inspect(error, { depth: null, showHidden: true })
  ].join('\n');
};

/**
 * Await a promise that is expected to reject, and return what it rejected with.
 *
 * @param {Promise<unknown>} promise The promise.
 * @return {*}  {Promise<unknown>}
 */
const captureRejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  expect.fail('Expected the promise to reject');
};

/**
 * Build an axios error that carries the request headers and body, as a real one does.
 *
 * @param {string} code The axios or system error code.
 * @return {*}  {AxiosError}
 */
const buildAxiosError = (code: string): AxiosError => {
  const config = {
    url: `${API_URL}/api/v1/notifysimple`,
    headers: new AxiosHeaders({ 'X-API-KEY': API_KEY }),
    data: JSON.stringify({ email: { recipients: { to: [RECIPIENT] } } })
  } as InternalAxiosRequestConfig;

  return new AxiosError(`request failed with ${code} for ${RECIPIENT} using ${API_KEY}`, code, config);
};

/**
 * Start an HTTP server on an ephemeral loopback port.
 *
 * @param {(request: IncomingMessage, response: ServerResponse) => void} handler Request handler.
 * @return {*}  {Promise<{ server: Server; url: string }>}
 */
const startServer = async (
  handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<{ server: Server; url: string }> => {
  const server = createServer(handler);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

/**
 * Stop a server started by `startServer`, dropping any connection it still holds.
 *
 * @param {Server} server The server.
 * @return {*}  {Promise<void>}
 */
const stopServer = async (server: Server): Promise<void> => {
  server.closeAllConnections();

  await new Promise<void>((resolve) => server.close(() => resolve()));
};

describe('BcNotifyService', () => {
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    originalEnv = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));

    process.env.BC_NOTIFY_API_URL = API_URL;
    process.env.BC_NOTIFY_API_KEY = API_KEY;
    delete process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS;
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

  describe('sendEmail', () => {
    it('posts a plain-text email with the API key and returns the notifyId', async () => {
      const postStub = sinon
        .stub(bcNotifyServiceDependencies, 'post')
        .resolves(mockAxiosResponse({ notifyId: 'notify-1', status: 'accepted' }, 202));

      const notifyId = await new BcNotifyService().sendEmail(EMAIL);

      expect(notifyId).to.equal('notify-1');
      expect(postStub).to.have.been.calledOnce;

      const [url, payload, config] = postStub.firstCall.args;
      const { validateStatus, ...requestConfig } = config ?? {};

      expect(url).to.equal(`${API_URL}/api/v1/notifysimple`);
      expect(payload).to.deep.equal({
        email: {
          recipients: { to: [RECIPIENT, 'team@example.com'] },
          content: { subject: 'Subject line', body: 'Body text', bodyType: 'text' }
        }
      });
      expect(requestConfig).to.deep.equal({
        headers: { 'X-API-KEY': API_KEY, 'Content-Type': 'application/json' },
        timeout: 30000,
        maxRedirects: 0
      });
      expect(validateStatus?.(500)).to.be.true;
    });

    it('uses the configured timeout', async () => {
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '1234';
      const postStub = sinon
        .stub(bcNotifyServiceDependencies, 'post')
        .resolves(mockAxiosResponse({ notifyId: 'notify-1' }, 202));

      await new BcNotifyService().sendEmail(EMAIL);

      expect(postStub.firstCall.args[2]?.timeout).to.equal(1234);
    });

    it('returns the original notifyId for a duplicate send', async () => {
      sinon
        .stub(bcNotifyServiceDependencies, 'post')
        .resolves(mockAxiosResponse({ notifyId: 'notify-original', duplicate: true }, 202));

      expect(await new BcNotifyService().sendEmail(EMAIL)).to.equal('notify-original');
    });

    for (const status of [200, 201, 302, 400, 401, 403, 404, 422, 429, 500, 503]) {
      it(`rejects a ${status} response with the status and the upstream message`, async () => {
        sinon
          .stub(bcNotifyServiceDependencies, 'post')
          .resolves(mockAxiosResponse({ statusCode: status, message: 'Upstream said no' }, status));

        const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

        expect(error).to.be.instanceOf(BcNotifyError);
        expect((error as BcNotifyError).message).to.equal(
          `BC Notify responded with status ${status}: Upstream said no`
        );
        expect((error as BcNotifyError).upstreamStatus).to.equal(status);
      });
    }

    for (const [description, data] of [
      ['an absent message', { statusCode: 500 }],
      ['an array message', { message: ['first', 'second'] }],
      ['an object message', { message: { detail: 'x' } }],
      ['a blank message', { message: '   ' }],
      ['an HTML body', '<html><body>Bad gateway</body></html>'],
      ['an empty body', '']
    ] as const) {
      it(`reports ${description} as no message returned`, async () => {
        sinon.stub(bcNotifyServiceDependencies, 'post').resolves(mockAxiosResponse(data, 502));

        const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

        expect((error as BcNotifyError).message).to.equal('BC Notify responded with status 502: no message returned');
      });
    }

    it('shortens a long upstream message to 200 characters', async () => {
      sinon.stub(bcNotifyServiceDependencies, 'post').resolves(mockAxiosResponse({ message: 'x'.repeat(500) }, 400));

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect((error as BcNotifyError).message).to.equal(`BC Notify responded with status 400: ${'x'.repeat(200)}...`);
    });

    for (const [description, data] of [
      ['no notifyId', { status: 'accepted' }],
      ['a numeric notifyId', { notifyId: 12 }],
      ['an empty notifyId', { notifyId: '' }],
      ['a body that is not an object', 'accepted']
    ] as const) {
      it(`rejects a 202 with ${description}`, async () => {
        sinon.stub(bcNotifyServiceDependencies, 'post').resolves(mockAxiosResponse(data, 202));

        const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

        expect(error).to.be.instanceOf(BcNotifyError);
        expect((error as BcNotifyError).message).to.equal('BC Notify accepted the email without returning a notifyId');
        expect((error as BcNotifyError).upstreamStatus).to.equal(202);
      });
    }

    for (const [code, message] of [
      ['ECONNABORTED', 'BC Notify request timed out after 30000 ms'],
      ['ETIMEDOUT', 'BC Notify request timed out after 30000 ms'],
      ['ECONNREFUSED', 'BC Notify request failed: ECONNREFUSED'],
      ['ENOTFOUND', 'BC Notify request failed: ENOTFOUND'],
      ['not a code', 'BC Notify request failed']
    ] as const) {
      it(`reports a ${code} transport failure without a status`, async () => {
        sinon.stub(bcNotifyServiceDependencies, 'post').rejects(buildAxiosError(code));

        const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

        expect(error).to.be.instanceOf(BcNotifyError);
        expect((error as BcNotifyError).message).to.equal(message);
        expect((error as BcNotifyError).upstreamStatus).to.be.null;
      });
    }

    it('reports a rejection that is not an axios error', async () => {
      sinon.stub(bcNotifyServiceDependencies, 'post').rejects(new Error(`failed for ${RECIPIENT}`));

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect((error as BcNotifyError).message).to.equal('BC Notify request failed');
    });

    it('names the missing configuration and makes no request', async () => {
      delete process.env.BC_NOTIFY_API_KEY;
      const postStub = sinon.stub(bcNotifyServiceDependencies, 'post');

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect((error as Error).message).to.equal('Missing BC Notify configuration: BC_NOTIFY_API_KEY');
      expect(postStub.callCount).to.equal(0);
    });

    it('rejects an email with no recipients and makes no request', async () => {
      const postStub = sinon.stub(bcNotifyServiceDependencies, 'post');

      const error = await captureRejection(new BcNotifyService().sendEmail({ ...EMAIL, recipients: [] }));

      expect(error).to.be.instanceOf(ApiGeneralError);
      expect((error as ApiGeneralError).message).to.equal('An email needs at least one recipient');
      expect(postStub.callCount).to.equal(0);
    });

    for (const field of ['subject', 'body'] as const) {
      it(`rejects a blank ${field} and makes no request`, async () => {
        const postStub = sinon.stub(bcNotifyServiceDependencies, 'post');

        const error = await captureRejection(new BcNotifyService().sendEmail({ ...EMAIL, [field]: '  ' }));

        expect((error as ApiGeneralError).message).to.equal('An email needs a subject and a body');
        expect(postStub.callCount).to.equal(0);
      });
    }
  });

  describe('errors never carry the API key or a recipient address', () => {
    it('for a rejection whose body echoes the blocked recipients', async () => {
      sinon.stub(bcNotifyServiceDependencies, 'post').resolves(
        mockAxiosResponse(
          {
            message: `Request validation failed for ${RECIPIENT} <team@example.com> with key ${API_KEY}`,
            errors: [`Recipient(s) not on this tenant's safelist: ${RECIPIENT}`],
            fieldErrors: { 'email.recipients.to': RECIPIENT }
          },
          422
        )
      );

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect({
        name: (error as BcNotifyError).name,
        message: (error as BcNotifyError).message,
        errors: (error as BcNotifyError).errors,
        upstreamStatus: (error as BcNotifyError).upstreamStatus,
        cause: (error as BcNotifyError).cause
      }).to.deep.equal({
        name: 'Error',
        message:
          'BC Notify responded with status 422: Request validation failed for [redacted] [redacted] with key [redacted]',
        errors: [],
        upstreamStatus: 422,
        cause: undefined
      });
      expect(JSON.parse(JSON.stringify(error))).to.deep.equal({ name: 'Error', errors: [], upstreamStatus: 422 });

      const text = exposedText(error);
      expect(text).not.to.include(API_KEY);
      expect(text).not.to.include('@example.com');
    });

    it('for an axios error that carries the request headers and body', async () => {
      sinon.stub(bcNotifyServiceDependencies, 'post').rejects(buildAxiosError('ECONNREFUSED'));

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect({
        message: (error as BcNotifyError).message,
        errors: (error as BcNotifyError).errors,
        upstreamStatus: (error as BcNotifyError).upstreamStatus,
        cause: (error as BcNotifyError).cause
      }).to.deep.equal({
        message: 'BC Notify request failed: ECONNREFUSED',
        errors: [],
        upstreamStatus: null,
        cause: undefined
      });

      const text = exposedText(error);
      expect(text).not.to.include(API_KEY);
      expect(text).not.to.include('@example.com');
    });

    it('in anything written to the log', async () => {
      const entries: unknown[] = [];
      const transport = new winston.transports.Stream({
        level: 'silly',
        stream: new Writable({
          objectMode: true,
          write: (entry, _encoding, callback) => {
            entries.push(entry);
            callback();
          }
        })
      });
      winston.loggers.get('default').add(transport);

      try {
        const postStub = sinon.stub(bcNotifyServiceDependencies, 'post');
        postStub.onFirstCall().resolves(mockAxiosResponse({ notifyId: 'notify-1' }, 202));
        postStub.onSecondCall().resolves(mockAxiosResponse({ message: `blocked ${RECIPIENT}` }, 422));
        postStub.onThirdCall().rejects(buildAxiosError('ECONNABORTED'));

        const service = new BcNotifyService();
        await service.sendEmail(EMAIL);
        await captureRejection(service.sendEmail(EMAIL));
        await captureRejection(service.sendEmail(EMAIL));
      } finally {
        winston.loggers.get('default').remove(transport);
      }

      expect(entries).to.have.lengthOf(1);

      const text = inspect(entries, { depth: null, showHidden: true });
      expect(text).not.to.include(API_KEY);
      expect(text).not.to.include('@example.com');
    });
  });

  describe('against a real HTTP server', () => {
    let server: Server | undefined;

    afterEach(async () => {
      if (server) {
        await stopServer(server);
        server = undefined;
      }
    });

    it('does not follow a redirect, so the key never reaches another host', async () => {
      let redirectTargetHits = 0;
      const started = await startServer((request, response) => {
        if (request.url === '/elsewhere') {
          redirectTargetHits += 1;
          response.writeHead(202, { 'Content-Type': 'application/json' }).end('{"notifyId":"wrong"}');
          return;
        }

        response.writeHead(302, { Location: '/elsewhere' }).end();
      });
      server = started.server;
      process.env.BC_NOTIFY_API_URL = started.url;

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect((error as BcNotifyError).message).to.equal('BC Notify responded with status 302: no message returned');
      expect(redirectTargetHits).to.equal(0);
    });

    it('turns an error response into a BcNotifyError rather than an axios error', async () => {
      const started = await startServer((_request, response) => {
        response
          .writeHead(422, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ message: 'Request validation failed', errors: [RECIPIENT] }));
      });
      server = started.server;
      process.env.BC_NOTIFY_API_URL = started.url;

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect(error).to.be.instanceOf(BcNotifyError);
      expect((error as BcNotifyError).message).to.equal(
        'BC Notify responded with status 422: Request validation failed'
      );
    });

    it('reports a response that never arrives as a timeout', async () => {
      const started = await startServer(() => undefined);
      server = started.server;
      process.env.BC_NOTIFY_API_URL = started.url;
      process.env.BC_NOTIFY_REQUEST_TIMEOUT_MS = '100';

      const error = await captureRejection(new BcNotifyService().sendEmail(EMAIL));

      expect((error as BcNotifyError).message).to.equal('BC Notify request timed out after 100 ms');
      expect(exposedText(error)).not.to.include(API_KEY);
    });

    it('sends the key header and the payload, and reads the 202', async () => {
      let received: { key: unknown; body: unknown } | undefined;
      const started = await startServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          received = { key: request.headers['x-api-key'], body: JSON.parse(Buffer.concat(chunks).toString()) };
          response.writeHead(202, { 'Content-Type': 'application/json' }).end('{"notifyId":"notify-real"}');
        });
      });
      server = started.server;
      process.env.BC_NOTIFY_API_URL = started.url;

      expect(await new BcNotifyService().sendEmail(EMAIL)).to.equal('notify-real');
      expect(received).to.deep.equal({
        key: API_KEY,
        body: {
          email: {
            recipients: { to: [RECIPIENT, 'team@example.com'] },
            content: { subject: 'Subject line', body: 'Body text', bodyType: 'text' }
          }
        }
      });
    });
  });
});
