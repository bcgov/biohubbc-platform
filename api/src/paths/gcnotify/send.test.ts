import chai, { expect } from 'chai';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getRequestHandlerMocks } from '../../__mocks__/db';
import { BcNotifyError } from '../../errors/bc-notify-error';
import { BcNotifyService } from '../../services/bc-notify-service';
import { sendNotification } from './send';

chai.use(sinonChai);

describe('gcnotify', () => {
  describe('sendNotification', () => {
    afterEach(() => {
      sinon.restore();
    });

    it('sends the email through BC Notify and returns its notifyId', async () => {
      const sendStub = sinon.stub(BcNotifyService.prototype, 'sendEmail').resolves('notify-1');
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.body = { recipients: ['team@example.com'], subject: 'Test', body: 'Test email' };

      await sendNotification()(mockReq, mockRes, mockNext);

      expect(sendStub).to.have.been.calledOnceWithExactly({
        recipients: ['team@example.com'],
        subject: 'Test',
        body: 'Test email'
      });
      expect(mockRes.statusValue).to.equal(200);
      expect(mockRes.jsonValue).to.deep.equal({ notifyId: 'notify-1' });
    });

    it('lets a BC Notify failure reach the error handler', async () => {
      sinon
        .stub(BcNotifyService.prototype, 'sendEmail')
        .rejects(new BcNotifyError('BC Notify responded with status 401: Invalid authentication credentials', 401));
      const { mockReq, mockRes, mockNext } = getRequestHandlerMocks();
      mockReq.body = { recipients: ['team@example.com'], subject: 'Test', body: 'Test email' };

      try {
        await sendNotification()(mockReq, mockRes, mockNext);
        expect.fail('Expected the handler to reject');
      } catch (error) {
        expect(error).to.be.instanceOf(BcNotifyError);
        expect((error as BcNotifyError).message).to.equal(
          'BC Notify responded with status 401: Invalid authentication credentials'
        );
      }
    });
  });
});
