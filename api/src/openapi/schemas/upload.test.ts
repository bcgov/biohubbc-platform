import Ajv from 'ajv';
import { expect } from 'chai';
import { CreateSubmissionUploadRequestSchema, SubmissionUploadRequestSchema } from './upload';

describe('submission archive format validation', () => {
  for (const [operation, schema] of Object.entries({
    create: CreateSubmissionUploadRequestSchema,
    append: SubmissionUploadRequestSchema
  })) {
    const validate = new Ajv({ strict: false }).compile(schema);
    for (const archiveFormat of [undefined, 'tar', 'tar.gz', 'zip', 'gzip', '', null]) {
      it(`${operation} validates archive format ${archiveFormat}`, () => {
        const body = { bytes: 100, name: 'Test', description: 'Test', comment: 'Test', archiveFormat };
        expect(validate(body)).to.equal(
          archiveFormat === undefined || archiveFormat === 'tar' || archiveFormat === 'tar.gz'
        );
      });
    }

    for (const field of ['guid', 'identifier']) {
      it(`${operation} accepts a submitter ${field} of up to 200 characters`, () => {
        const body = { bytes: 100, name: 'Test', description: 'Test', comment: 'Test' };
        const submitter = { guid: 'ABC', identifier: 'user', identitySource: 'IDIR' };

        expect(validate({ ...body, submitters: [{ ...submitter, [field]: 'x'.repeat(200) }] })).to.be.true;
        expect(validate({ ...body, submitters: [{ ...submitter, [field]: 'x'.repeat(201) }] })).to.be.false;
      });
    }
  }
});
