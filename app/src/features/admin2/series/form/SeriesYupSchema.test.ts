import { ValidationError } from 'yup';
import { SeriesYupSchema } from './SeriesYupSchema';

/**
 * Validates series form values and reports the message of each field that fails.
 *
 * @param {object} values The form values.
 * @returns {Promise<Record<string, string>>} The message of each failing field; empty when the values are valid.
 */
const validationMessages = async (values: object): Promise<Record<string, string>> => {
  try {
    await SeriesYupSchema.validate(values, { abortEarly: false });
    return {};
  } catch (error) {
    return Object.fromEntries((error as ValidationError).inner.map((inner) => [inner.path, inner.message]));
  }
};

describe('SeriesYupSchema', () => {
  it('accepts a contributor id and a name, with the description left empty', async () => {
    expect(await validationMessages({ contributorId: 3, name: 'Moose', description: '' })).toEqual({});
  });

  it('accepts a name and a description at their longest', async () => {
    const values = { contributorId: 3, name: 'n'.repeat(200), description: 'd'.repeat(3000) };

    expect(await validationMessages(values)).toEqual({});
  });

  it.each([
    ['not yet selected', null],
    ['cleared', undefined]
  ])('requires a contributor when it is %s', async (_description, contributorId) => {
    expect(await validationMessages({ contributorId, name: 'Moose', description: '' })).toEqual({
      contributorId: 'Contributor is required'
    });
  });

  it('requires a name that is more than spaces', async () => {
    expect(await validationMessages({ contributorId: 3, name: '   ', description: '' })).toEqual({
      name: 'Name is required'
    });
  });

  it('rejects a name or a description one character over its limit', async () => {
    const values = { contributorId: 3, name: 'n'.repeat(201), description: 'd'.repeat(3001) };

    expect(await validationMessages(values)).toEqual({
      name: 'Name must be 200 characters or less',
      description: 'Description must be 3000 characters or less'
    });
  });
});
