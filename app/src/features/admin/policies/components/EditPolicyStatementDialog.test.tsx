import userEvent from '@testing-library/user-event';
import { ICreatePolicyStatementRequest } from 'interfaces/usePoliciesApi.interface';
import { cleanup, render, within } from 'test-helpers/test-utils';
import { EditPolicyStatementDialog } from './EditPolicyStatementDialog';

const renderDialog = (props: { isDenyEffectHidden?: boolean; initialValues?: ICreatePolicyStatementRequest }) =>
  render(
    <EditPolicyStatementDialog
      open={true}
      isLoading={false}
      policyExpressions={[]}
      mode={props.initialValues ? 'edit' : 'create'}
      initialValues={props.initialValues}
      isDenyEffectHidden={props.isDenyEffectHidden}
      onCancel={vi.fn()}
      onSave={vi.fn()}
    />
  );

/** Open the Effect select and return the names of the choices it offers. */
const openEffectChoices = async (getByRole: ReturnType<typeof render>['getByRole']): Promise<string[]> => {
  const user = userEvent.setup();
  await user.click(getByRole('combobox', { name: /Effect/ }));

  return within(getByRole('listbox'))
    .getAllByRole('option')
    .map((option) => option.textContent ?? '');
};

describe('EditPolicyStatementDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('offers Allow and Deny when the Deny effect is not hidden', async () => {
    const { getByRole } = renderDialog({});

    expect(await openEffectChoices(getByRole)).toEqual(['Allow', 'Deny']);
  });

  it('offers Allow only when the Deny effect is hidden', async () => {
    const { getByRole } = renderDialog({ isDenyEffectHidden: true });

    expect(await openEffectChoices(getByRole)).toEqual(['Allow']);
  });

  it('offers Allow only when an allow statement is edited with the Deny effect hidden', async () => {
    const { getByRole } = renderDialog({
      isDenyEffectHidden: true,
      initialValues: { effect: 'allow', submission_feature_urn: 'urn:*:survey:*', policy_expression_id: null }
    });

    expect(getByRole('heading', { name: 'Edit Statement' })).toBeVisible();
    expect(await openEffectChoices(getByRole)).toEqual(['Allow']);
  });

  it('opens on a statement that is already Deny with the Deny effect hidden, and shows its effect', async () => {
    const { getByRole } = renderDialog({
      isDenyEffectHidden: true,
      initialValues: { effect: 'deny', submission_feature_urn: 'urn:*:survey:*', policy_expression_id: null }
    });

    expect(getByRole('heading', { name: 'Edit Statement' })).toBeVisible();
    expect(getByRole('combobox', { name: /Effect/ })).toHaveTextContent('Deny');
    expect(await openEffectChoices(getByRole)).toEqual(['Allow', 'Deny']);
  });
});
