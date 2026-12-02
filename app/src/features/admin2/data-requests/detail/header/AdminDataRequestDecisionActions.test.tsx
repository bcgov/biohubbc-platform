import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { SYSTEM_ROLE } from 'constants/roles';
import { DialogContextProvider } from 'contexts/dialogContext';
import { useApi } from 'hooks/useApi';
import { DataRequestListItem } from 'interfaces/useDataRequestApi.interface';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { MemoryRouter } from 'react-router-dom';
import { render } from 'test-helpers/test-utils';
import { Mock, vi } from 'vitest';
import { AdminDataRequestDecisionActions } from './AdminDataRequestDecisionActions';

vi.mock('hooks/useApi');

// The viewer's roles. A system administrator unless a test says otherwise.
const viewer = vi.hoisted(() => ({ roleNames: ['System Administrator'] }));

vi.mock('hooks/useAuthStateContext', () => ({
  useAuthStateContext: () => ({ biohubUserWrapper: { roleNames: viewer.roleNames } })
}));

const mockUseApi = {
  policies: {
    updatePolicyStatus: vi.fn()
  },
  dataRequest: {
    updateDataRequestStatus: vi.fn()
  }
};

const dataRequest: DataRequestListItem = {
  data_request_id: 'request-1',
  reason: 'Moose telemetry for a habitat study',
  status: PolicyStatus.REVIEWED,
  create_date: '2026-01-05T12:00:00.000Z',
  requested_by: 42,
  requested_by_name: 'Robin Biologist',
  ticket_id: 'ticket-1',
  download_id: 'download-1',
  latest_download_version_id: null,
  policy_id: 'policy-1'
};

const renderActions = (status: PolicyStatus) => {
  return render(
    <DialogContextProvider>
      <AdminDataRequestDecisionActions dataRequest={{ ...dataRequest, status }} />
    </DialogContextProvider>
  );
};

describe('AdminDataRequestDecisionActions', () => {
  beforeEach(() => {
    (useApi as Mock).mockReturnValue(mockUseApi);
    mockUseApi.dataRequest.updateDataRequestStatus.mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    viewer.roleNames = [SYSTEM_ROLE.SYSTEM_ADMIN];
  });

  it('shows the release link of an approved request to a system administrator only', () => {
    const approvedWithRelease = {
      ...dataRequest,
      status: PolicyStatus.APPROVED,
      latest_download_version_id: 'version-9'
    };
    const renderApproved = () =>
      render(
        <MemoryRouter>
          <DialogContextProvider>
            <AdminDataRequestDecisionActions dataRequest={approvedWithRelease} />
          </DialogContextProvider>
        </MemoryRouter>
      );

    // A data administrator can open the page, but not a version that is not approved, so is offered no link.
    viewer.roleNames = [SYSTEM_ROLE.DATA_ADMINISTRATOR];
    const { unmount } = renderApproved();
    expect(screen.getByRole('button', { name: 'Approved' })).toBeVisible();
    expect(screen.queryByTestId('data-request-release-link')).not.toBeInTheDocument();
    unmount();

    viewer.roleNames = [SYSTEM_ROLE.SYSTEM_ADMIN];
    renderApproved();
    expect(screen.getByTestId('data-request-release-link')).toHaveAttribute(
      'href',
      '/download/download-1/version/version-9'
    );
  });

  describe.each([
    [PolicyStatus.REQUESTED, ['Mark Reviewed', 'Deny']],
    [PolicyStatus.REVIEWED, ['Approve', 'Deny']],
    [PolicyStatus.APPROVED, ['Approved']]
  ])('status buttons of a %s request', (status, buttonNames) => {
    it('are disabled for a data administrator, who cannot change the status', () => {
      viewer.roleNames = [SYSTEM_ROLE.DATA_ADMINISTRATOR];
      renderActions(status);

      for (const name of buttonNames) {
        expect(screen.getByRole('button', { name })).toBeDisabled();
      }
    });

    it('are enabled for a system administrator', () => {
      renderActions(status);

      for (const name of buttonNames) {
        expect(screen.getByRole('button', { name })).toBeEnabled();
      }
    });
  });

  it.each([
    [PolicyStatus.REQUESTED, 'Mark Reviewed'],
    [PolicyStatus.REVIEWED, 'Approve']
  ])('offers its next step and Deny, and no decision button, while %s', (status, nextStep) => {
    renderActions(status);

    expect(screen.getByRole('button', { name: nextStep })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible();
    expect(screen.queryByTestId('data-request-decision-button')).not.toBeInTheDocument();
  });

  it('approves the request only after confirmation', async () => {
    renderActions(PolicyStatus.REVIEWED);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Are you sure you want to approve this data request?')).toBeVisible();
    expect(mockUseApi.dataRequest.updateDataRequestStatus).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    await waitFor(() => {
      expect(mockUseApi.dataRequest.updateDataRequestStatus).toHaveBeenCalledWith('request-1', {
        status: PolicyStatus.APPROVED
      });
    });
  });

  it('does not change the request when the confirmation is cancelled', async () => {
    renderActions(PolicyStatus.REVIEWED);

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(mockUseApi.dataRequest.updateDataRequestStatus).not.toHaveBeenCalled();
  });

  it('denies the request after confirmation', async () => {
    renderActions(PolicyStatus.REQUESTED);

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deny' }));

    await waitFor(() => {
      expect(mockUseApi.dataRequest.updateDataRequestStatus).toHaveBeenCalledWith('request-1', {
        status: PolicyStatus.DENIED
      });
    });
  });

  it.each([
    [PolicyStatus.APPROVED, 'Approved'],
    [PolicyStatus.DENIED, 'Denied']
  ])('shows a decided request as %s and resets it to reviewed after confirmation', async (status, label) => {
    renderActions(status);

    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: label }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes' }));

    await waitFor(() => {
      expect(mockUseApi.dataRequest.updateDataRequestStatus).toHaveBeenCalledWith('request-1', {
        status: PolicyStatus.REVIEWED
      });
    });
    expect(mockUseApi.policies.updatePolicyStatus).not.toHaveBeenCalled();
  });
});

type DataRequestWithLatestVersion = DataRequestListItem & { latest_download_version_id: string | null };

const mockUseApiWithDataRequest = {
  policies: {
    updatePolicyStatus: vi.fn()
  },
  dataRequest: {
    updateDataRequestStatus: vi.fn()
  }
};

const renderActionsWithLatestVersion = (status: PolicyStatus, latestDownloadVersionId: string | null) => {
  const request: DataRequestWithLatestVersion = {
    ...dataRequest,
    status,
    latest_download_version_id: latestDownloadVersionId
  };

  return render(
    <MemoryRouter>
      <DialogContextProvider>
        <AdminDataRequestDecisionActions dataRequest={request} />
      </DialogContextProvider>
    </MemoryRouter>
  );
};

describe('AC9 — release link, admin page', () => {
  beforeEach(() => {
    (useApi as Mock).mockReturnValue(mockUseApiWithDataRequest);
    mockUseApiWithDataRequest.policies.updatePolicyStatus.mockResolvedValue({});
    mockUseApiWithDataRequest.dataRequest.updateDataRequestStatus.mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('AC9 — links an approved request to its latest release', () => {
    // Verifies: the link is built from the request's download and its latest version.

    // Step 1: Render an approved request that has a latest version
    renderActionsWithLatestVersion(PolicyStatus.APPROVED, 'version-9');

    // Step 2: The link targets that version's page
    expect(screen.getByTestId('data-request-release-link')).toHaveAttribute(
      'href',
      '/download/download-1/version/version-9'
    );
  });

  it('AC9 — shows no release link for an approved request with no version', () => {
    // Verifies: nothing is linked when the request's download has no version.

    // Step 1: Render an approved request with a null latest version
    renderActionsWithLatestVersion(PolicyStatus.APPROVED, null);

    // Step 2: The decision shows, without a link
    expect(screen.getByRole('button', { name: 'Approved' })).toBeVisible();
    expect(screen.queryByTestId('data-request-release-link')).not.toBeInTheDocument();
  });

  it('AC9 — approves a reviewed request through the data request status route, not the policy route', async () => {
    // Verifies: the confirmed approval calls the data request's own status method with the request id.

    // Step 1: Render a reviewed request and click Approve
    renderActionsWithLatestVersion(PolicyStatus.REVIEWED, null);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    // Step 2: Nothing is sent before the confirmation
    const dialog = await screen.findByRole('dialog');
    expect(mockUseApiWithDataRequest.dataRequest.updateDataRequestStatus).not.toHaveBeenCalled();

    // Step 3: Confirm
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    // Step 4: The data request route is called with the request id and the approved status
    await waitFor(() => {
      expect(mockUseApiWithDataRequest.dataRequest.updateDataRequestStatus).toHaveBeenCalledWith('request-1', {
        status: 'approved'
      });
    });

    // Step 5: The policy status route is never called
    expect(mockUseApiWithDataRequest.policies.updatePolicyStatus).not.toHaveBeenCalled();
  });
});

describe('AC10 — reviewed first', () => {
  beforeEach(() => {
    (useApi as Mock).mockReturnValue(mockUseApiWithDataRequest);
    mockUseApiWithDataRequest.policies.updatePolicyStatus.mockResolvedValue({});
    mockUseApiWithDataRequest.dataRequest.updateDataRequestStatus.mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('AC10 — offers Mark Reviewed and Deny, and no Approve, on a requested request', () => {
    // Verifies: a request must be reviewed before it can be approved.

    // Step 1: Render a requested request
    renderActionsWithLatestVersion(PolicyStatus.REQUESTED, null);

    // Step 2: Mark Reviewed and Deny are offered; Approve is not
    expect(screen.getByRole('button', { name: 'Mark Reviewed' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('AC10 — offers Approve and Deny, and no Mark Reviewed, on a reviewed request', () => {
    // Verifies: a reviewed request can be approved or denied.

    // Step 1: Render a reviewed request
    renderActionsWithLatestVersion(PolicyStatus.REVIEWED, null);

    // Step 2: Approve and Deny are offered; Mark Reviewed is not
    expect(screen.getByRole('button', { name: 'Approve' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Mark Reviewed' })).not.toBeInTheDocument();
  });

  it('AC10 — marks a requested request reviewed only after confirmation', async () => {
    // Verifies: the confirmed Mark Reviewed calls the data request status method with reviewed.

    // Step 1: Render a requested request and click Mark Reviewed
    renderActionsWithLatestVersion(PolicyStatus.REQUESTED, null);
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed' }));

    // Step 2: Nothing is sent before the confirmation
    const dialog = await screen.findByRole('dialog');
    expect(mockUseApiWithDataRequest.dataRequest.updateDataRequestStatus).not.toHaveBeenCalled();

    // Step 3: Confirm with the dialog's confirming button
    fireEvent.click(within(dialog).getByRole('button', { name: /^(Mark Reviewed|Yes)$/ }));

    // Step 4: The data request route is called with the request id and the reviewed status
    await waitFor(() => {
      expect(mockUseApiWithDataRequest.dataRequest.updateDataRequestStatus).toHaveBeenCalledWith('request-1', {
        status: 'reviewed'
      });
    });
    expect(mockUseApiWithDataRequest.policies.updatePolicyStatus).not.toHaveBeenCalled();
  });
});
