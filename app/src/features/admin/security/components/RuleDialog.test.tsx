import userEvent from '@testing-library/user-event';
import { useApi } from 'hooks/useApi';
import { ExpressionTreeExpression } from 'interfaces/expression.interface';
import { cleanup, render, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { IAddRuleFormValues } from './AddRuleForm';
import { RuleDialog } from './RuleDialog';

const mockExpression = vi.hoisted((): ExpressionTreeExpression => ({
  type: 'expression',
  operator: 'AND',
  clauses: [
    {
      type: 'predicate',
      feature_property_id: 1,
      blueprint_feature_type_property_id: null,
      operator: 'Equals',
      value: 'owl'
    }
  ]
}));

vi.mock('components/expression-builder/PolicyExpressionBuilder', () => ({
  PolicyExpressionBuilder: ({
    value,
    onChange,
    onValidationChange
  }: {
    value?: ExpressionTreeExpression | null;
    onChange?: (value: ExpressionTreeExpression | null) => void;
    onValidationChange?: (error: string | null) => void;
  }) => (
    <div data-testid="expression-builder" data-has-value={Boolean(value)}>
      <button
        type="button"
        onClick={() => {
          onValidationChange?.(null);
          onChange?.(mockExpression);
        }}>
        Set expression
      </button>
      <button
        type="button"
        onClick={() => {
          onValidationChange?.(null);
          onChange?.(null);
        }}>
        Clear expression
      </button>
      <button type="button" onClick={() => onValidationChange?.('Policy expression is invalid')}>
        Leave incomplete
      </button>
    </div>
  )
}));

vi.mock('hooks/useApi');
const mockUseApi = useApi as Mock;

const NOTICE = /A rule without an expression is not applied automatically/;
const REMOVAL_WARNING = /Saving removes this rule's expression/;
const INVALID = 'Expression is invalid. Complete or remove the unfinished condition.';

const ruleValues: IAddRuleFormValues = {
  name: 'Owl nests',
  description: 'Nest locations',
  security_category_id: 2,
  is_active: true,
  expression: null
};

const renderDialog = (initialValues: IAddRuleFormValues) => {
  const onSave = vi.fn();
  const result = render(
    <RuleDialog
      open={true}
      isLoading={false}
      dialogTitle="Edit Rule"
      dialogSaveButtonLabel="Save"
      initialValues={initialValues}
      onLoadError={vi.fn()}
      onCancel={vi.fn()}
      onSave={onSave}
    />
  );

  return { ...result, onSave };
};

describe('RuleDialog', () => {
  beforeEach(() => {
    mockUseApi.mockReturnValue({
      security: {
        getSecurityCategories: vi.fn().mockResolvedValue({
          categories: [{ security_category_id: 2, name: 'Health', description: 'Health category', rule_count: 1 }],
          pagination: { total: 1, current_page: 1, last_page: 1, per_page: 100 }
        })
      }
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('gives the builder the stored expression of the rule', () => {
    // Verifies: an admin edits the stored expression, not an empty one

    // Step 1: Open a rule that has an expression
    const { getByTestId } = renderDialog({ ...ruleValues, expression: mockExpression });

    // Step 2: Assert the builder received it
    expect(getByTestId('expression-builder')).toHaveAttribute('data-has-value', 'true');
  });

  it('says a rule that has no expression is not applied automatically, and still saves it', async () => {
    // Verifies: an expression is optional, and the admin is told what leaving it out means

    // Step 1: Open a rule that has no expression
    const user = userEvent.setup();
    const { getByRole, getByText, queryByText, onSave } = renderDialog(ruleValues);

    // Step 2: Assert only the notice is shown
    expect(getByText(NOTICE)).toBeVisible();
    expect(queryByText(REMOVAL_WARNING)).not.toBeInTheDocument();

    // Step 3: Save, and assert a null expression is sent
    await user.click(getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].expression).toBeNull();
  });

  it('says that an expression applies to new uploads only', () => {
    // Verifies: an admin does not assume that saving secures features already uploaded

    // Step 1: Open a rule that has an expression
    const { getByText } = renderDialog({ ...ruleValues, expression: mockExpression });

    // Step 2: Assert the dialog says so
    expect(getByText(/Features already uploaded are not checked again/)).toBeVisible();
  });

  it('shows neither message while the rule has an expression', () => {
    // Verifies: the messages appear only when they apply

    // Step 1: Open a rule that has an expression
    const { queryByText } = renderDialog({ ...ruleValues, expression: mockExpression });

    // Step 2: Assert neither message is shown
    expect(queryByText(NOTICE)).not.toBeInTheDocument();
    expect(queryByText(REMOVAL_WARNING)).not.toBeInTheDocument();
  });

  it('warns that saving removes a stored expression once it is cleared, and then removes it', async () => {
    // Verifies: an expression is never removed without a warning

    // Step 1: Open a rule that has an expression
    const user = userEvent.setup();
    const { getByRole, getByText, queryByText, onSave } = renderDialog({ ...ruleValues, expression: mockExpression });

    // Step 2: Clear the expression and assert the warning replaces the notice
    await user.click(getByRole('button', { name: 'Clear expression' }));

    expect(getByText(REMOVAL_WARNING)).toBeVisible();
    expect(queryByText(NOTICE)).not.toBeInTheDocument();

    // Step 3: Save, and assert a null expression is sent
    await user.click(getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].expression).toBeNull();
  });

  it('blocks the save of an incomplete expression with a message, until the expression is completed', async () => {
    // Verifies: an unfinished condition is neither saved nor silently dropped

    // Step 1: Open a rule and leave a condition unfinished
    const user = userEvent.setup();
    const { getByRole, findByText, queryByText, onSave } = renderDialog(ruleValues);

    await user.click(getByRole('button', { name: 'Leave incomplete' }));
    expect(queryByText(INVALID)).not.toBeInTheDocument();

    // Step 2: Save, and assert it is blocked with a message
    await user.click(getByRole('button', { name: 'Save' }));

    expect(await findByText(INVALID)).toBeVisible();
    expect(queryByText(NOTICE)).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    // Step 3: Complete the expression and assert the message goes
    await user.click(getByRole('button', { name: 'Set expression' }));
    expect(queryByText(INVALID)).not.toBeInTheDocument();

    // Step 4: Save, and assert the completed expression is sent
    await user.click(getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].expression).toEqual(mockExpression);
  });
});
