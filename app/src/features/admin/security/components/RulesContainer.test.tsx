import { GridColDef } from '@mui/x-data-grid';
import { useQueryClient } from '@tanstack/react-query';
import { fireEvent } from '@testing-library/react';
import { DialogContextProvider } from 'contexts/dialogContext';
import { useApi } from 'hooks/useApi';
import { ExpressionTreeExpression } from 'interfaces/expression.interface';
import { ISecurityRuleDetail, ISecurityRuleWithFeatureCount } from 'interfaces/useSecurityApi.interface';
import { MemoryRouter } from 'react-router';
import { act, cleanup, render, waitFor } from 'test-helpers/test-utils';
import { changedQueryKeys } from 'utils/query-keys/changed-query-keys';
import { refreshChangedQueries } from 'utils/query-client';
import { Mock } from 'vitest';
import { IRulesContainerProps, RulesContainer } from './RulesContainer';

interface MockDataGridProps {
  rows: ISecurityRuleWithFeatureCount[];
  columns: GridColDef[];
  localeText?: { noRowsLabel?: string };
}

vi.mock('@mui/x-data-grid', () => ({
  DataGrid: ({ rows, columns, localeText }: MockDataGridProps) => (
    <div data-testid="mock-data-grid">
      {rows.length === 0 ? (
        <div>{localeText?.noRowsLabel}</div>
      ) : (
        rows.map((row) => (
          <div key={row.security_rule_id} data-testid={`row-${row.security_rule_id}`}>
            <span>{row.name}</span>
            <span>{row.description}</span>
            <span>{row.category_name}</span>
            <span>{row.feature_count}</span>
            {columns.find((c) => c.field === 'is_active')?.renderCell?.({ row, value: row.is_active } as never)}
            {columns.find((c) => c.field === 'actions')?.renderCell?.({ row } as never)}
          </div>
        ))
      )}
    </div>
  )
}));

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
  PolicyExpressionBuilder: ({ onChange }: { onChange?: (value: ExpressionTreeExpression | null) => void }) => (
    <>
      <button type="button" onClick={() => onChange?.(mockExpression)}>
        Set expression
      </button>
      <button type="button" onClick={() => onChange?.(null)}>
        Clear expression
      </button>
    </>
  )
}));

vi.mock('../../../../hooks/useApi');
const mockBiohubApi = useApi as Mock;

const mockRules: ISecurityRuleWithFeatureCount[] = [
  {
    security_rule_id: 1,
    security_category_id: 2,
    category_name: 'Health',
    name: 'Research',
    description: 'Research rule',
    is_active: true,
    feature_count: 4
  },
  {
    security_rule_id: 2,
    security_category_id: 2,
    category_name: 'Health',
    name: 'Inactive Rule',
    description: 'Disabled rule',
    is_active: false,
    feature_count: 0
  }
];

const mockRuleDetail: ISecurityRuleDetail = {
  security_rule_id: 1,
  security_category_id: 2,
  name: 'Research, as stored',
  description: 'Research rule',
  is_active: true,
  expression_id: '2b7d1f7c-5d0f-4a46-a2c9-6f1f3a5d8e10',
  expression: mockExpression,
  revision_count: 3
};

const mockCategoriesResponse = {
  categories: [{ security_category_id: 2, name: 'Health', description: 'Health category', rule_count: 1 }],
  pagination: { total: 1, current_page: 1, last_page: 1, per_page: 100 }
};

const mockCreateSecurityRule = vi.fn();
const mockGetSecurityRule = vi.fn();
const mockUpdateSecurityRule = vi.fn();
const mockDeleteSecurityRule = vi.fn();
const mockGetSecurityCategories = vi.fn().mockResolvedValue(mockCategoriesResponse);

const mockUseApi = {
  security: {
    getSecurityCategories: mockGetSecurityCategories,
    createSecurityRule: mockCreateSecurityRule,
    getSecurityRule: mockGetSecurityRule,
    updateSecurityRule: mockUpdateSecurityRule,
    deleteSecurityRule: mockDeleteSecurityRule
  }
};

const defaultProps: IRulesContainerProps = {
  rules: mockRules,
  rowCount: 1,
  paginationModel: { page: 0, pageSize: 10 },
  setPaginationModel: vi.fn(),
  sortModel: [{ field: 'name', sort: 'asc' }],
  setSortModel: vi.fn(),
  refresh: vi.fn(),
  searchTerm: '',
  onSearch: vi.fn()
};

const renderComponent = (props: Partial<IRulesContainerProps> = {}) => {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <DialogContextProvider>
        <RulesContainer {...defaultProps} {...props} />
      </DialogContextProvider>
    </MemoryRouter>
  );
};

describe('RulesContainer', () => {
  beforeEach(() => {
    mockBiohubApi.mockImplementation(() => mockUseApi);
    mockGetSecurityCategories.mockResolvedValue(mockCategoriesResponse);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders Active and Inactive status chips', () => {
    const { getByText } = renderComponent({ rules: mockRules, rowCount: 2 });

    expect(getByText('Active')).toBeVisible();
    expect(getByText('Inactive')).toBeVisible();
  });

  it('opens add dialog when Add button is clicked', async () => {
    const { getByRole, getByText } = renderComponent();

    fireEvent.click(getByRole('button', { name: /add/i }));

    await waitFor(() => {
      expect(getByText('Add Rule')).toBeVisible();
    });
  });

  it('calls createSecurityRule API on submit', async () => {
    // Verifies: the create request carries every field of the form, the expression included

    // Step 1: Render with a create that succeeds
    mockCreateSecurityRule.mockResolvedValueOnce({});

    const mockRefresh = vi.fn();
    const { getByRole, getByLabelText, queryByText } = renderComponent({
      refresh: mockRefresh
    });

    // Step 2: Open the dialog
    fireEvent.click(getByRole('button', { name: /^add$/i }));

    await waitFor(() => {
      expect(getByLabelText('Name *')).toBeVisible();
    });

    // Step 3: Fill in every field
    fireEvent.change(getByLabelText('Name *'), { target: { value: 'New Rule' } });
    fireEvent.change(getByLabelText('Description *'), { target: { value: 'A new rule' } });

    fireEvent.mouseDown(getByRole('combobox'));
    fireEvent.click(getByRole('option', { name: 'Health' }));
    fireEvent.click(getByRole('button', { name: 'Set expression' }));

    // Step 4: Submit, and assert the request
    fireEvent.click(getByRole('button', { name: /create/i }));

    await waitFor(() => {
      expect(mockCreateSecurityRule).toHaveBeenCalledWith({
        name: 'New Rule',
        description: 'A new rule',
        security_category_id: 2,
        is_active: true,
        expression: mockExpression
      });
    });

    await waitFor(() => {
      expect(queryByText('Add Rule')).toBeNull();
      expect(mockRefresh).toHaveBeenCalled();
    });
  });

  describe('editing a rule', () => {
    /** Open a row's action menu and choose an action. */
    const clickAction = (result: ReturnType<typeof renderComponent>, securityRuleId: number, action: RegExp) => {
      const row = result.getByTestId(`row-${securityRuleId}`);
      const menuButton = row.querySelector('button');
      if (!menuButton) {
        throw new Error('The row has no action menu');
      }
      fireEvent.click(menuButton);
      fireEvent.click(result.getByRole('menuitem', { name: action }));
    };

    /** Open a row's action menu and choose Edit. */
    const clickEdit = (result: ReturnType<typeof renderComponent>, securityRuleId: number) =>
      clickAction(result, securityRuleId, /edit/i);

    it('loads the rule before opening the dialog, and saves it with the revision it loaded', async () => {
      // Verifies: the dialog edits the rule as stored, and the save says which revision it was based on

      // Step 1: Render with a stored rule that differs from its row
      mockGetSecurityRule.mockResolvedValueOnce(mockRuleDetail);
      mockUpdateSecurityRule.mockResolvedValueOnce(mockRuleDetail);
      const refresh = vi.fn();
      const result = renderComponent({ refresh });

      // Step 2: Choose Edit, and assert the dialog waits for the stored rule
      clickEdit(result, 1);

      expect(result.queryByText('Edit Rule')).toBeNull();
      await waitFor(() => expect(result.getByText('Edit Rule')).toBeVisible());
      expect(mockGetSecurityRule).toHaveBeenCalledExactlyOnceWith(1, { signal: expect.any(AbortSignal) });
      expect(result.getByLabelText('Name *')).toHaveValue('Research, as stored');

      // Step 3: Save, and assert the request, the closed dialog and the refresh
      fireEvent.click(result.getByRole('button', { name: 'Save' }));

      await waitFor(() => {
        expect(mockUpdateSecurityRule).toHaveBeenCalledExactlyOnceWith(1, {
          name: 'Research, as stored',
          description: 'Research rule',
          security_category_id: 2,
          is_active: true,
          expression: mockExpression,
          revision_count: 3
        });
      });
      await waitFor(() => expect(result.queryByText('Edit Rule')).toBeNull());
      expect(refresh).toHaveBeenCalled();
    });

    it('sends a null expression when it is cleared', async () => {
      // Verifies: clearing is sent as an explicit null, which the API requires

      // Step 1: Render with a stored rule that has an expression
      mockGetSecurityRule.mockResolvedValueOnce(mockRuleDetail);
      mockUpdateSecurityRule.mockResolvedValueOnce({ ...mockRuleDetail, expression: null, expression_id: null });
      const result = renderComponent();

      // Step 2: Open it, clear the expression and save
      clickEdit(result, 1);
      await waitFor(() => expect(result.getByText('Edit Rule')).toBeVisible());
      fireEvent.click(result.getByRole('button', { name: 'Clear expression' }));
      fireEvent.click(result.getByRole('button', { name: 'Save' }));

      // Step 3: Assert a null expression is sent
      await waitFor(() => expect(mockUpdateSecurityRule).toHaveBeenCalledTimes(1));
      expect(mockUpdateSecurityRule.mock.calls[0][1]).toMatchObject({ expression: null, revision_count: 3 });
    });

    it('shows an error and opens no dialog when the rule fails to load', async () => {
      // Verifies: a rule that failed to load cannot be edited from its incomplete row

      // Step 1: Render with a load that fails
      mockGetSecurityRule.mockRejectedValueOnce(new Error('Security rule not found'));
      const result = renderComponent();

      // Step 2: Choose Edit
      clickEdit(result, 1);

      // Step 3: Assert the error is shown and no dialog opens
      await waitFor(() => expect(result.getByText('Failed to Load Rule')).toBeVisible());
      expect(result.queryByText('Edit Rule')).toBeNull();

      // Step 4: Choose Edit on the same rule again, and assert it is loaded again
      mockGetSecurityRule.mockResolvedValueOnce(mockRuleDetail);
      clickEdit(result, 1);
      await waitFor(() => expect(result.getByText('Edit Rule')).toBeInTheDocument());
    });

    it('loads the rule again each time the dialog is opened', async () => {
      // Verifies: a rule changed since it was last opened is never edited from the earlier copy

      // Step 1: Render with a rule that changes between two loads
      mockGetSecurityRule
        .mockResolvedValueOnce(mockRuleDetail)
        .mockResolvedValueOnce({ ...mockRuleDetail, name: 'Changed since', revision_count: 4 });
      mockUpdateSecurityRule.mockResolvedValueOnce(mockRuleDetail);
      const result = renderComponent();

      // Step 2: Open the rule, cancel, and open it again
      clickEdit(result, 1);
      await waitFor(() => expect(result.getByLabelText('Name *')).toHaveValue('Research, as stored'));
      fireEvent.click(result.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(result.queryByText('Edit Rule')).toBeNull());
      clickEdit(result, 1);

      // Step 3: Assert the dialog first shows the new copy, and saves with its revision
      await waitFor(() => expect(result.getByText('Edit Rule')).toBeVisible());
      expect(result.getByLabelText('Name *')).toHaveValue('Changed since');
      fireEvent.click(result.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(mockUpdateSecurityRule).toHaveBeenCalledTimes(1));
      expect(mockUpdateSecurityRule.mock.calls[0][1]).toMatchObject({ name: 'Changed since', revision_count: 4 });
    });

    it('keeps the dialog open and does not refresh when the save is refused', async () => {
      // Verifies: a refused save keeps the admin's changes and says why

      // Step 1: Render with a save that is refused as outdated
      mockGetSecurityRule.mockResolvedValueOnce(mockRuleDetail);
      mockUpdateSecurityRule.mockRejectedValueOnce(
        new Error('This record has changed since it was loaded. Reload it and try again.')
      );
      const refresh = vi.fn();
      const result = renderComponent({ refresh });

      // Step 2: Open the rule and save it
      clickEdit(result, 1);
      await waitFor(() => expect(result.getByText('Edit Rule')).toBeVisible());
      fireEvent.click(result.getByRole('button', { name: 'Save' }));

      // Step 3: Assert the reason is shown and the dialog stays open
      await waitFor(() => expect(result.getByText('Failed to Update Rule')).toBeVisible());
      expect(result.getByText(/has changed since it was loaded/)).toBeVisible();
      expect(result.getByText('Edit Rule')).toBeInTheDocument();
      expect(refresh).not.toHaveBeenCalled();
    });

    it('ignores a slow load once another rule or the add dialog is opened', async () => {
      // Verifies: a late response never replaces what the admin has opened since

      // Step 1: Render with a first and third load that finish late
      let resolveFirst: (rule: ISecurityRuleDetail) => void = () => undefined;
      let resolveThird: (rule: ISecurityRuleDetail) => void = () => undefined;
      mockGetSecurityRule
        .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
        .mockResolvedValueOnce({ ...mockRuleDetail, security_rule_id: 2, name: 'Second rule' })
        .mockReturnValueOnce(new Promise((resolve) => (resolveThird = resolve)));
      const result = renderComponent();

      // Step 2: Open one rule then another, and assert the late first load is ignored
      clickEdit(result, 1);
      clickEdit(result, 2);
      await waitFor(() => expect(result.getByLabelText('Name *')).toHaveValue('Second rule'));
      await act(async () => resolveFirst(mockRuleDetail));
      expect(result.getByLabelText('Name *')).toHaveValue('Second rule');
      fireEvent.click(result.getByRole('button', { name: 'Cancel' }));

      // Step 3: Open a rule then the add dialog, and assert the late load is ignored
      clickEdit(result, 1);
      fireEvent.click(result.getByRole('button', { name: /^add$/i }));
      await waitFor(() => expect(result.getByText('Add Rule')).toBeVisible());
      await act(async () => resolveThird(mockRuleDetail));
      expect(result.queryByText('Edit Rule')).toBeNull();
    });

    it('ignores a slow load once a delete is asked for', async () => {
      // Verifies: the edit dialog never opens over the delete confirmation

      // Step 1: Render with a load that finishes late
      let resolveLoad: (rule: ISecurityRuleDetail) => void = () => undefined;
      mockGetSecurityRule.mockReturnValueOnce(new Promise((resolve) => (resolveLoad = resolve)));
      const result = renderComponent();

      // Step 2: Choose Edit, then Delete, then let the load finish
      clickEdit(result, 1);
      clickAction(result, 1, /delete/i);
      await act(async () => resolveLoad(mockRuleDetail));

      // Step 3: Assert the edit dialog stayed closed
      expect(result.queryByText('Edit Rule')).toBeNull();
    });

    it('keeps the copy it opened when a delete finishes and refreshes the page', async () => {
      // Verifies: the revision sent on save is the one the admin's edits were based on

      // Step 1: Render with a delete that finishes late, and a rule that someone else changes after it is opened
      let resolveDelete: () => void = () => undefined;
      mockDeleteSecurityRule.mockReturnValueOnce(new Promise<void>((resolve) => (resolveDelete = resolve)));
      mockGetSecurityRule
        .mockResolvedValueOnce(mockRuleDetail)
        .mockResolvedValue({ ...mockRuleDetail, name: 'Changed since', revision_count: 4 });
      mockUpdateSecurityRule.mockResolvedValueOnce(mockRuleDetail);
      const refreshed = vi.fn();
      const Page = () => {
        const queryClient = useQueryClient();
        const refresh = () => void refreshChangedQueries(queryClient, changedQueryKeys.securityRule()).then(refreshed);
        return <RulesContainer {...defaultProps} refresh={refresh} />;
      };
      const result = render(
        <MemoryRouter initialEntries={['/']}>
          <DialogContextProvider>
            <Page />
          </DialogContextProvider>
        </MemoryRouter>
      );

      // Step 2: Delete one rule, and edit another before the delete finishes
      clickAction(result, 2, /delete/i);
      fireEvent.click(await result.findByRole('button', { name: 'Delete Rule' }));
      clickEdit(result, 1);
      await waitFor(() => expect(result.getByLabelText('Name *')).toHaveValue('Research, as stored'));
      fireEvent.change(result.getByLabelText('Name *'), { target: { value: 'My edit' } });

      // Step 3: Let the delete finish and the page refresh, then assert the edit and its revision are unchanged
      await act(async () => resolveDelete());
      await waitFor(() => expect(refreshed).toHaveBeenCalled());
      expect(result.getByLabelText('Name *')).toHaveValue('My edit');
      fireEvent.click(result.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(mockUpdateSecurityRule).toHaveBeenCalledTimes(1));
      expect(mockUpdateSecurityRule.mock.calls[0][1]).toMatchObject({ name: 'My edit', revision_count: 3 });
    });
  });
});
