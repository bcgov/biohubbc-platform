import { Formik } from 'formik';
import { useApi } from 'hooks/useApi';
import { IContributorSubmittersResponse } from 'interfaces/useContributorsApi.interface';
import { fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { IPortalSeriesFormValues, PortalSeriesForm } from './PortalSeriesForm';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const signal = { signal: expect.any(AbortSignal) };
const membersByContributor: Record<string, IContributorSubmittersResponse> = {
  SIMS: {
    submitters: [
      { user_guid: 'g1', user_identifier: 'aperson', identity_source: 'IDIR', display_name: 'Alpha Person' },
      { user_guid: 'g2', user_identifier: 'bceiduser', identity_source: 'BCEIDBASIC', display_name: null }
    ]
  },
  WILD: {
    submitters: [{ user_guid: 'g3', user_identifier: 'wolf', identity_source: 'IDIR', display_name: 'Wanda Wolf' }]
  }
};

/**
 * Reads the form values shown beside the form.
 *
 * @returns {Partial<IPortalSeriesFormValues>} The current form values, without the undefined ones.
 */
const readFormValues = (): Partial<IPortalSeriesFormValues> =>
  JSON.parse(screen.getByTestId('form-values').textContent ?? '');

/**
 * Reads the options the open field lists, in order.
 *
 * @returns {(string | null)[]} The text of each listed option.
 */
const readListedOptions = (): (string | null)[] => screen.getAllByRole('option').map((option) => option.textContent);

/**
 * Selects a contributor by its client id.
 *
 * @param {string} clientId The contributor's client id.
 * @returns {void}
 */
const selectContributor = (clientId: string) => {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: /Contributor/ }));
  fireEvent.click(screen.getByRole('option', { name: clientId }));
};

/**
 * Opens the submitters field, picks members by their label, and closes its list.
 *
 * @param {string[]} labels The members' labels, in the order to pick them.
 * @returns {Promise<void>} Resolves once every member is picked.
 */
const pickSubmitters = async (labels: string[]) => {
  const submittersField = screen.getByRole('combobox', { name: /Submitters/ });
  fireEvent.mouseDown(submittersField);
  for (const label of labels) {
    fireEvent.click(await screen.findByRole('option', { name: label }));
  }
  fireEvent.keyDown(submittersField, { key: 'Escape' });
};

describe('PortalSeriesForm', () => {
  const listContributorSubmitters = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    listContributorSubmitters.mockImplementation(async (clientId: string) => membersByContributor[clientId]);
    (useApi as Mock).mockReturnValue({ contributors: { listContributorSubmitters } });
  });

  /**
   * Renders the form inside Formik and shows the form values beside it.
   *
   * @param {string} [clientId] The client id the form starts with.
   * @param {boolean} [isContributorFixed] Whether the contributor is fixed to the initial one.
   * @returns The RTL render result.
   */
  const renderForm = (clientId = '', isContributorFixed = false) => {
    const contributorClientIds = isContributorFixed ? [clientId] : ['SIMS', 'WILD'];
    const initialValues: IPortalSeriesFormValues = { clientId, name: '', description: '', submitterGuids: [] };

    return render(
      <Formik initialValues={initialValues} validateOnChange={false} validateOnBlur={false} onSubmit={vi.fn()}>
        {({ values }) => (
          <>
            <PortalSeriesForm contributorClientIds={contributorClientIds} isContributorFixed={isContributorFixed} />
            <output data-testid="form-values">{JSON.stringify(values)}</output>
          </>
        )}
      </Formik>
    );
  };

  it('offers the contributors it is given', () => {
    renderForm();

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Contributor/ }));

    expect(readListedOptions()).toEqual(['SIMS', 'WILD']);
  });

  it('holds the submitters field disabled, and requests no members, until a contributor is chosen', async () => {
    renderForm();

    expect(screen.getByRole('combobox', { name: /Submitters/ })).toBeDisabled();
    expect(listContributorSubmitters).toHaveBeenCalledTimes(0);

    selectContributor('SIMS');

    await waitFor(() => expect(screen.getByRole('combobox', { name: /Submitters/ })).toBeEnabled());
    expect(listContributorSubmitters.mock.calls).toEqual([['SIMS', signal]]);
  });

  it('offers the members of the chosen contributor by display name and identifier', async () => {
    renderForm('SIMS');

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submitters/ }));

    await waitFor(() => expect(readListedOptions()).toEqual(['Alpha Person (aperson)', 'bceiduser']));
  });

  it('stores the guids of the picked members, and shows each as a chip', async () => {
    renderForm('SIMS');

    await pickSubmitters(['bceiduser', 'Alpha Person (aperson)']);

    expect(readFormValues().submitterGuids).toEqual(['g2', 'g1']);
    expect(screen.getByText('bceiduser', { selector: '.MuiChip-label' })).toBeVisible();
    expect(screen.getByText('Alpha Person (aperson)', { selector: '.MuiChip-label' })).toBeVisible();
  });

  it('clears the picked submitters and offers the new members when the contributor changes', async () => {
    renderForm('SIMS');
    await pickSubmitters(['bceiduser']);
    expect(readFormValues()).toMatchObject({ clientId: 'SIMS', submitterGuids: ['g2'] });

    selectContributor('WILD');

    await waitFor(() => expect(readFormValues()).toMatchObject({ clientId: 'WILD', submitterGuids: [] }));
    expect(listContributorSubmitters.mock.calls).toEqual([
      ['SIMS', signal],
      ['WILD', signal]
    ]);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submitters/ }));
    await waitFor(() => expect(readListedOptions()).toEqual(['Wanda Wolf (wolf)']));
  });

  it('clears the picked submitters and requests nothing when the contributor is cleared', async () => {
    renderForm('SIMS');
    await pickSubmitters(['bceiduser']);

    fireEvent.click(within(screen.getByTestId('clientId')).getByTitle('Clear'));

    await waitFor(() => expect(readFormValues()).toEqual({ name: '', description: '', submitterGuids: [] }));
    expect(screen.getByRole('combobox', { name: /Submitters/ })).toBeDisabled();
    expect(listContributorSubmitters.mock.calls).toEqual([['SIMS', signal]]);
  });

  it("shows the message of a failed member lookup, with the field's list empty", async () => {
    listContributorSubmitters.mockRejectedValue(Object.assign(new Error('Access Denied'), { status: 403 }));
    renderForm('SIMS');

    expect(await screen.findByText('Access Denied')).toBeVisible();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submitters/ }));

    expect(await screen.findByText('No options')).toBeVisible();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('shows a fixed contributor in a disabled field, and offers its members', async () => {
    renderForm('SIMS', true);

    expect(screen.getByRole('combobox', { name: /Contributor/ })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: /Contributor/ })).toHaveValue('SIMS');

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submitters/ }));

    await waitFor(() => expect(readListedOptions()).toEqual(['Alpha Person (aperson)', 'bceiduser']));
  });
});
