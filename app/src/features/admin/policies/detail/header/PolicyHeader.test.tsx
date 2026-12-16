import { screen } from '@testing-library/react';
import { IPolicy, PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { render } from 'test-helpers/test-utils';
import { PolicyHeader } from './PolicyHeader';

type PolicyWithDataRequest = IPolicy & { data_request_id: string | null };

const basePolicy: IPolicy = {
  policy_id: 'policy-1',
  name: 'Moose telemetry request',
  description: 'Policy of a data request',
  status: PolicyStatus.REVIEWED,
  statements: [],
  expressions: []
};

const renderHeader = (dataRequestId: string | null) => {
  const policy: PolicyWithDataRequest = { ...basePolicy, data_request_id: dataRequestId };

  return render(
    <PolicyHeader
      policy={policy}
      activeTab="expressions"
      isSavingPolicyStatus={false}
      isSavingPolicyDetails={false}
      onTabChange={vi.fn()}
      onPolicyStatusChange={vi.fn()}
      onEditPolicy={vi.fn()}
    />,
    { wrapper: MemoryRouter }
  );
};

describe('AC11 — the policy page', () => {
  it('AC11 — shows the status as a chip, with no dropdown, for a policy that belongs to a data request', () => {
    // Verifies: a data request's policy offers no control to change its status in the header.

    // Step 1: Render the header for a policy that belongs to a data request
    renderHeader('request-1');

    // Step 2: The status is a read-only chip and the dropdown is gone
    expect(screen.getByTestId('policy-status-chip')).toBeVisible();
    expect(screen.queryByTestId('policy-status-dropdown')).not.toBeInTheDocument();
  });

  it('AC11 — keeps the status dropdown, with no chip, for a policy that belongs to no data request', () => {
    // Verifies: other policies keep their status control.

    // Step 1: Render the header for a policy with no data request
    renderHeader(null);

    // Step 2: The dropdown is shown and the chip is not
    expect(screen.getByTestId('policy-status-dropdown')).toBeVisible();
    expect(screen.queryByTestId('policy-status-chip')).not.toBeInTheDocument();
  });
});
