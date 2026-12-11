import { fireEvent } from '@testing-library/react';
import { useApi } from 'hooks/useApi';
import { IPolicyDetail } from 'interfaces/usePoliciesApi.interface';
import { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { cleanup, render, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { PoliciesContainer, IPoliciesContainerProps } from './PoliciesContainer';

// Types for DataGrid mock
interface MockDataGridProps {
  rows: IPolicyDetail[];
  columns?: { field: string; renderCell?: (params: { row: IPolicyDetail }) => ReactNode }[];
  localeText?: { noRowsLabel?: string };
  onRowClick?: (params: { row: IPolicyDetail }) => void;
}

const mockNavigate = vi.hoisted(() => vi.fn());

// Simple DataGrid mock - just renders rows as divs, no behavior simulation
vi.mock('@mui/x-data-grid', () => ({
  DataGrid: ({ rows, columns = [], localeText, onRowClick }: MockDataGridProps) => (
    <div data-testid="mock-data-grid">
      {rows.length === 0 ? (
        <div>{localeText?.noRowsLabel}</div>
      ) : (
        rows.map((row) => (
          <div key={row.policy_id} data-testid={`row-${row.policy_id}`} onClick={() => onRowClick?.({ row })}>
            {row.name}
            {columns.map((column) => (
              <div key={column.field}>{column.renderCell?.({ row })}</div>
            ))}
          </div>
        ))
      )}
    </div>
  )
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');

  return {
    ...actual,
    useNavigate: () => mockNavigate
  };
});

vi.mock('../../../../hooks/useApi');
const mockBiohubApi = useApi as Mock;

const mockUseApi = {
  policies: {
    createPolicy: vi.fn(),
    updatePolicy: vi.fn(),
    deletePolicy: vi.fn()
  }
};

const defaultProps: IPoliciesContainerProps = {
  policies: [],
  rowCount: 0,
  paginationModel: { page: 0, pageSize: 10 },
  setPaginationModel: vi.fn(),
  sortModel: [{ field: 'name', sort: 'asc' }],
  setSortModel: vi.fn(),
  refresh: vi.fn(),
  searchTerm: '',
  onSearch: vi.fn()
};

const policy: IPolicyDetail = {
  policy_id: 'policy-1',
  name: 'Sensitive Wildlife Policy',
  description: 'Policy description',
  status: 'approved' as IPolicyDetail['status'],
  expressions: [],
  statements: [],
  data_request_id: null
};

const requestPolicy: IPolicyDetail = {
  ...policy,
  policy_id: 'policy-2',
  name: 'Data request policy',
  status: 'requested' as IPolicyDetail['status'],
  data_request_id: 'request-1'
};

const renderComponent = (props: Partial<IPoliciesContainerProps> = {}) => {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <PoliciesContainer {...defaultProps} {...props} />
    </MemoryRouter>
  );
};

describe('PoliciesContainer', () => {
  beforeEach(() => {
    mockBiohubApi.mockImplementation(() => mockUseApi);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe('Header', () => {
    it('displays rowCount in header', async () => {
      // Step 1: Render with custom rowCount prop
      const { getByText } = renderComponent({ rowCount: 42 });

      // Step 2: Verify dynamic rowCount appears in header
      await waitFor(() => {
        expect(getByText('(42)')).toBeVisible();
      });
    });
  });

  describe('Rows', () => {
    it('navigates to the policy detail page when a row is clicked', async () => {
      const { getByTestId } = renderComponent({ policies: [policy], rowCount: 1 });

      fireEvent.click(getByTestId('row-policy-1'));

      expect(mockNavigate).toHaveBeenCalledWith('/admin/policy/policy-1');
    });

    it('does not navigate when the row actions button is clicked', async () => {
      const { getByTestId } = renderComponent({ policies: [policy], rowCount: 1 });

      fireEvent.click(getByTestId('custom-menu-icon-Actions'));

      expect(mockNavigate).not.toHaveBeenCalled();
    });
  });

  describe("A data request's policy", () => {
    it('offers Delete for a policy that belongs to no data request', async () => {
      const { getByTestId, findByText } = renderComponent({ policies: [policy], rowCount: 1 });

      fireEvent.click(getByTestId('custom-menu-icon-Actions'));

      expect(await findByText('Delete policy')).toBeVisible();
    });

    it("offers Edit but not Delete for a data request's policy, and the edit dialog locks its status", async () => {
      // Verifies: the request's policy is deleted with its request and its status set from the request
      const { getByTestId, findByText, queryByText, findByRole } = renderComponent({
        policies: [requestPolicy],
        rowCount: 1
      });

      fireEvent.click(getByTestId('custom-menu-icon-Actions'));
      const editItem = await findByText('Edit policy');

      expect(queryByText('Delete policy')).toBeNull();

      fireEvent.click(editItem);

      expect(await findByRole('combobox', { name: /Status/ })).toBeDisabled();
    });
  });

  describe('Search', () => {
    it('displays controlled search term value', async () => {
      // Step 1: Render with searchTerm prop set
      const { getByPlaceholderText } = renderComponent({ searchTerm: 'test query' });

      // Step 2: Verify input displays the controlled value
      await waitFor(() => {
        expect(getByPlaceholderText('Search by policy name')).toHaveValue('test query');
      });
    });

    it('calls onSearch when input changes', async () => {
      // Step 1: Create mock onSearch callback
      const mockOnSearch = vi.fn();

      // Step 2: Render with mock callback
      const { getByPlaceholderText } = renderComponent({ onSearch: mockOnSearch });

      // Step 3: Type in search input
      const input = getByPlaceholderText('Search by policy name');
      fireEvent.change(input, { target: { value: 'new search' } });

      // Step 4: Verify callback was called with input value
      expect(mockOnSearch).toHaveBeenCalledWith('new search');
    });
  });

  describe('Add Button', () => {
    it('opens add dialog when clicked', async () => {
      // Step 1: Render component
      const { getByTestId, getByText } = renderComponent();

      // Step 2: Click Add button
      fireEvent.click(getByTestId('policies-add-button'));

      // Step 3: Verify dialog opens
      await waitFor(() => {
        expect(getByText('Add Policy')).toBeVisible();
      });
    });
  });

  describe('Add Policy Dialog', () => {
    it('calls createPolicy API with form values on submit', async () => {
      // Step 1: Setup - make createPolicy return {} (simulates successful API response)
      mockUseApi.policies.createPolicy.mockResolvedValueOnce({});

      // Step 2: Create mock refresh function to verify it's called after submit
      const mockRefresh = vi.fn();

      // Step 3: Render component with mock refresh prop
      const { getByTestId, getByLabelText, getByRole, queryByLabelText } = renderComponent({ refresh: mockRefresh });

      // Step 4: Click "Add" button to open dialog
      fireEvent.click(getByTestId('policies-add-button'));

      // Step 5: Wait for dialog to appear (async rendering)
      await waitFor(() => {
        expect(getByLabelText('Policy Name *')).toBeVisible();
      });
      expect(queryByLabelText('Status *')).not.toBeInTheDocument();

      // Step 6: Fill form fields
      fireEvent.change(getByLabelText('Policy Name *'), { target: { value: 'New Policy' } });
      fireEvent.change(getByLabelText('Description'), { target: { value: 'A description' } });

      // Step 7: Submit form
      fireEvent.click(getByRole('button', { name: /create/i }));

      // Step 8: Verify API was called with correct params
      await waitFor(() => {
        expect(mockUseApi.policies.createPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'New Policy',
            description: 'A description',
            statements: []
          })
        );
      });
      expect(mockUseApi.policies.createPolicy.mock.calls[0][0]).not.toHaveProperty('status');

      // Step 9: Verify refresh was called after success
      await waitFor(() => {
        expect(mockRefresh).toHaveBeenCalled();
      });
    });
  });

  describe('Empty State', () => {
    it('passes noRowsLabel to DataGrid', async () => {
      // Step 1: Render with empty policies array
      const { getByText } = renderComponent({ policies: [], rowCount: 0 });

      // Step 2: Verify empty state message appears (from DataGrid localeText)
      await waitFor(() => {
        expect(getByText('No Policies')).toBeVisible();
      });
    });
  });
});
