import Ajv from 'ajv';
import { expect } from 'chai';
import { MAX_INTEGER_ID } from '../../constants/database';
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

describe('submission series validation', () => {
  const validateCreate = new Ajv({ strict: false }).compile(CreateSubmissionUploadRequestSchema);
  const validateAppend = new Ajv({ strict: false }).compile(SubmissionUploadRequestSchema);
  const body = { bytes: 100, name: 'Test', description: 'Test', comment: 'Test' };

  for (const seriesId of [undefined, null, 1, MAX_INTEGER_ID]) {
    it(`create accepts series ${seriesId}`, () => {
      expect(validateCreate(seriesId === undefined ? body : { ...body, seriesId })).to.be.true;
    });
  }

  for (const seriesId of [0, -1, 1.5, '3', MAX_INTEGER_ID + 1]) {
    it(`create refuses series ${JSON.stringify(seriesId)}`, () => {
      expect(validateCreate({ ...body, seriesId })).to.be.false;
    });
  }

  it('refuses a series on an upload to an existing submission', () => {
    expect(validateAppend({ bytes: 100, seriesId: 1 })).to.be.false;
    expect(validateAppend.errors).to.have.lengthOf(1);
    expect(validateAppend.errors?.[0].keyword).to.equal('additionalProperties');
    expect(validateAppend.errors?.[0].params).to.deep.equal({ additionalProperty: 'seriesId' });
  });
});
