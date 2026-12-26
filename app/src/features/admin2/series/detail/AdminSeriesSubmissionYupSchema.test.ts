import { AdminSeriesSubmissionYupSchema } from './AdminSeriesSubmissionYupSchema';

describe('AdminSeriesSubmissionYupSchema', () => {
  it('accepts a submission id', async () => {
    expect(await AdminSeriesSubmissionYupSchema.validate({ submissionId: 12 })).toEqual({ submissionId: 12 });
  });

  it.each([
    ['not yet chosen', null],
    ['cleared', undefined]
  ])('asks for a submission when it is %s', async (_description, submissionId) => {
    await expect(AdminSeriesSubmissionYupSchema.validate({ submissionId })).rejects.toThrow('Select a submission');
  });
});
