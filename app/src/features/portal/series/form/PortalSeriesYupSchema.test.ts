import { ValidationError } from 'yup';
import { PortalSeriesYupSchema } from './PortalSeriesYupSchema';

const validValues = { clientId: 'SIMS', name: 'Moose', description: '', submitterGuids: [] };

/**
 * Validates Portal series form values and reports the message of each field that fails.
 *
 * @param {object} values The form values.
 * @returns {Promise<Record<string, string>>} The message of each failing field; empty when the values are valid.
 */
const validationMessages = async (values: object): Promise<Record<string, string>> => {
  try {
    await PortalSeriesYupSchema.validate(values, { abortEarly: false });
    return {};
  } catch (error) {
    return Object.fromEntries((error as ValidationError).inner.map((inner) => [inner.path, inner.message]));
  }
};

/**
 * Builds a list of distinct member guids.
 *
 * @param {number} count The number of guids.
 * @returns {string[]} The guids.
 */
const buildGuids = (count: number): string[] => Array.from({ length: count }, (_, index) => `guid-${index}`);

describe('PortalSeriesYupSchema', () => {
  it('accepts a contributor and a name, with the description and the submitters left empty', async () => {
    expect(await validationMessages(validValues)).toEqual({});
  });

  it.each([
    ['not yet selected', ''],
    ['cleared', undefined]
  ])('requires a contributor when it is %s', async (_description, clientId) => {
    expect(await validationMessages({ ...validValues, clientId })).toEqual({ clientId: 'Contributor is required' });
  });

  it('requires a name that is more than spaces', async () => {
    expect(await validationMessages({ ...validValues, name: '   ' })).toEqual({ name: 'Name is required' });
  });

  it('accepts a name, a description and submitters at their limits', async () => {
    const values = {
      clientId: 'SIMS',
      name: 'n'.repeat(200),
      description: 'd'.repeat(3000),
      submitterGuids: buildGuids(100)
    };

    expect(await validationMessages(values)).toEqual({});
  });

  it('rejects a name, a description or submitters one over their limits', async () => {
    const values = {
      clientId: 'SIMS',
      name: 'n'.repeat(201),
      description: 'd'.repeat(3001),
      submitterGuids: buildGuids(101)
    };

    expect(await validationMessages(values)).toEqual({
      name: 'Name must be 200 characters or less',
      description: 'Description must be 3000 characters or less',
      submitterGuids: 'Choose at most 100 submitters'
    });
  });
});
