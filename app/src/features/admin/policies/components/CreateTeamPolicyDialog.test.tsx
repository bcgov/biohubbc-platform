import { useApi } from 'hooks/useApi';
import { IPolicyDetail } from 'interfaces/usePoliciesApi.interface';
import { cleanup, render, waitFor } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { CreateTeamPolicyDialog } from './CreateTeamPolicyDialog';

vi.mock('../../../../hooks/useApi');
const mockBiohubApi = useApi as Mock;

// Renders the policy options the dialog hands the form, by name.
vi.mock('./TeamPolicyForm', async () => {
  const actual = await vi.importActual<typeof import('./TeamPolicyForm')>('./TeamPolicyForm');

  return {
    ...actual,
    TeamPolicyForm: ({ policies }: { policies: IPolicyDetail[] }) => (
      <ul>
        {policies.map((policy) => (
          <li key={policy.policy_id}>{policy.name}</li>
        ))}
      </ul>
    )
  };
});

const basePolicy: IPolicyDetail = {
  policy_id: 'policy-1',
  name: 'Telemetry Access',
  description: null,
  status: 'approved' as IPolicyDetail['status'],
  expressions: [],
  statements: [],
  data_request_id: null
};

const mockGetPolicies = vi.fn();

describe('CreateTeamPolicyDialog', () => {
  beforeEach(() => {
    mockGetPolicies.mockResolvedValue({
      policies: [
        basePolicy,
        { ...basePolicy, policy_id: 'policy-2', name: 'Data request policy', data_request_id: 'request-1' }
      ]
    });
    mockBiohubApi.mockImplementation(() => ({
      teams: { getTeams: vi.fn().mockResolvedValue({ teams: [] }) },
      policies: { getPolicies: mockGetPolicies }
    }));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("offers every policy except a data request's, which takes no team", async () => {
    // Verifies: a request's policy is left out of the assignment options, since the API refuses it
    const { findByText, queryByText } = render(
      <CreateTeamPolicyDialog open isLoading={false} onLoadError={vi.fn()} onCancel={vi.fn()} onSave={vi.fn()} />
    );

    expect(await findByText('Telemetry Access')).toBeVisible();
    await waitFor(() => {
      expect(mockGetPolicies).toHaveBeenCalled();
    });
    expect(queryByText('Data request policy')).toBeNull();
  });
});
