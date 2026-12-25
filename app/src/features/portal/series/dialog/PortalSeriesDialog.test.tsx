import { useApi } from 'hooks/useApi';
import { IMyContributor } from 'interfaces/useContributorsApi.interface';
import { ISeriesDetailResponse } from 'interfaces/useSeriesApi.interface';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { PortalSeriesYupSchema } from '../form/PortalSeriesYupSchema';
import { IPortalSeriesParent, PortalSeriesDialog } from './PortalSeriesDialog';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

const sims: IMyContributor = { contributor_id: 3, client_id: 'SIMS' };
const wild: IMyContributor = { contributor_id: 4, client_id: 'WILD' };
const parent: IPortalSeriesParent = { series_id: 7, contributor_name: 'SIMS' };

const createdSeries: ISeriesDetailResponse = {
  series: {
    series_id: 31,
    parent_series_id: null,
    contributor_id: 3,
    contributor_name: 'SIMS',
    name: 'Moose Monitoring',
    description: null,
    depth: 1,
    can_have_subseries: true,
    path: [{ series_id: 31, name: 'Moose Monitoring' }]
  }
};

interface IDialogOptions {
  open?: boolean;
  contributors?: IMyContributor[];
  parent?: IPortalSeriesParent;
}

/**
 * Shows the current path, so a test can read where the dialog navigated.
 *
 * @returns {JSX.Element} The current path.
 */
const CurrentPath = () => <div data-testid="current-path">{useLocation().pathname}</div>;

/**
 * Reads the current path.
 *
 * @returns {string | null} The path.
 */
const readCurrentPath = (): string | null => screen.getByTestId('current-path').textContent;

/**
 * Types into the name field.
 *
 * @param {string} name The name.
 * @returns {void}
 */
const typeName = (name: string) => {
  fireEvent.change(screen.getByLabelText(/Name/), { target: { value: name } });
};

/**
 * Clicks the dialog's Create button.
 *
 * @returns {void}
 */
const clickCreate = () => {
  fireEvent.click(screen.getByTestId('edit-dialog-save-button'));
};

describe('PortalSeriesDialog', () => {
  const createSeries = vi.fn();
  const listContributorSubmitters = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    createSeries.mockResolvedValue(createdSeries);
    listContributorSubmitters.mockResolvedValue({
      submitters: [
        { user_guid: 'g1', user_identifier: 'aperson', identity_source: 'IDIR', display_name: 'Alpha Person' },
        { user_guid: 'g2', user_identifier: 'bceiduser', identity_source: 'BCEIDBASIC', display_name: null },
        { user_guid: 'g3', user_identifier: 'cperson', identity_source: 'IDIR', display_name: 'Cody Person' }
      ]
    });
    (useApi as Mock).mockReturnValue({ series: { createSeries }, contributors: { listContributorSubmitters } });
  });

  /**
   * Builds the dialog at the Portal series page's path, beside the current path.
   *
   * @param {IDialogOptions} options Whether the dialog is open, the user's contributors, and the parent of a subseries.
   * @returns {JSX.Element} The tree to render.
   */
  const buildTree = ({ open = true, contributors = [sims], parent }: IDialogOptions) => (
    <MemoryRouter initialEntries={['/portal/series']}>
      <PortalSeriesDialog open={open} contributors={contributors} parent={parent} onClose={onClose} />
      <Routes>
        <Route path="*" element={<CurrentPath />} />
      </Routes>
    </MemoryRouter>
  );

  it('creates a root series for the chosen contributor from the trimmed values, closes, and opens the new series', async () => {
    render(buildTree({ contributors: [sims, wild] }));
    expect(screen.getByRole('dialog', { name: 'Create Series' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: /Contributor/ })).toHaveValue('');

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Contributor/ }));
    fireEvent.click(screen.getByRole('option', { name: 'WILD' }));
    typeName(' Moose Monitoring ');
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: ' Annual survey ' } });
    clickCreate();

    await waitFor(() => expect(readCurrentPath()).toBe('/portal/series/31'));
    expect(createSeries.mock.calls).toEqual([
      [
        {
          clientId: 'WILD',
          name: 'Moose Monitoring',
          description: 'Annual survey',
          parentSeriesId: null,
          submitters: []
        }
      ]
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('preselects the only contributor, and sends a blank description as null', async () => {
    render(buildTree({}));
    expect(screen.getByRole('combobox', { name: /Contributor/ })).toHaveValue('SIMS');

    typeName('Moose Monitoring');
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: '   ' } });
    clickCreate();

    await waitFor(() =>
      expect(createSeries.mock.calls).toEqual([
        [{ clientId: 'SIMS', name: 'Moose Monitoring', description: null, parentSeriesId: null, submitters: [] }]
      ])
    );
  });

  it('sends the picked members as submitters with their guid, identifier and identity source', async () => {
    render(buildTree({}));

    typeName('Moose Monitoring');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submitters/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Alpha Person (aperson)' }));
    fireEvent.click(await screen.findByRole('option', { name: 'bceiduser' }));
    clickCreate();

    await waitFor(() => expect(createSeries).toHaveBeenCalledTimes(1));
    expect(createSeries.mock.calls[0][0].submitters).toEqual([
      { guid: 'g1', identifier: 'aperson', identitySource: 'IDIR' },
      { guid: 'g2', identifier: 'bceiduser', identitySource: 'BCEIDBASIC' }
    ]);
  });

  it('creates the series without submitters when the members cannot be loaded', async () => {
    listContributorSubmitters.mockRejectedValue(new Error('Request failed'));
    render(buildTree({}));
    expect(await screen.findByText('Request failed')).toBeVisible();

    typeName('Moose Monitoring');
    clickCreate();

    await waitFor(() => expect(readCurrentPath()).toBe('/portal/series/31'));
    expect(createSeries.mock.calls[0][0].submitters).toEqual([]);
  });

  it("creates a subseries under the parent, with the contributor fixed to the parent's", async () => {
    render(buildTree({ contributors: undefined, parent }));
    expect(screen.getByRole('dialog', { name: 'Create Subseries' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: /Contributor/ })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: /Contributor/ })).toHaveValue('SIMS');

    typeName('2025');
    clickCreate();

    await waitFor(() => expect(readCurrentPath()).toBe('/portal/series/31'));
    expect(createSeries.mock.calls).toEqual([
      [{ clientId: 'SIMS', name: '2025', description: null, parentSeriesId: 7, submitters: [] }]
    ]);
  });

  it.each([
    [400, 'Parent series not found'],
    [403, 'Access Denied'],
    [409, 'A series with this name already exists']
  ])('shows a %i from the API in the dialog, which stays open with its values', async (status, message) => {
    createSeries.mockRejectedValue(Object.assign(new Error(message), { status }));
    render(buildTree({}));

    typeName('Moose Monitoring');
    clickCreate();

    const dialog = screen.getByRole('dialog', { name: 'Create Series' });
    expect(await within(dialog).findByText(message)).toBeVisible();
    expect(within(dialog).getByLabelText(/Name/)).toHaveValue('Moose Monitoring');
    expect(onClose).toHaveBeenCalledTimes(0);
    expect(readCurrentPath()).toBe('/portal/series');
  });

  it('asks for a contributor and a name before sending anything', async () => {
    render(buildTree({ contributors: [sims, wild] }));

    clickCreate();

    expect(await screen.findByText('Contributor is required')).toBeVisible();
    expect(screen.getByText('Name is required')).toBeVisible();
    expect(createSeries).toHaveBeenCalledTimes(0);
  });

  it('sends nothing when a save reaches it without a contributor', async () => {
    // The schema refuses a save without a contributor, so it is passed here to reach the dialog's own check.
    const validate = vi
      .spyOn(PortalSeriesYupSchema, 'validate')
      .mockResolvedValue({ clientId: '', name: 'Moose Monitoring' });
    try {
      render(buildTree({ contributors: [sims, wild] }));
      typeName('Moose Monitoring');

      clickCreate();

      await waitFor(() => expect(validate).toHaveBeenCalledTimes(1));
      // Let the save that follows the validation run.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(createSeries).toHaveBeenCalledTimes(0);
      expect(screen.getByRole('dialog', { name: 'Create Series' })).toBeVisible();
      expect(onClose).toHaveBeenCalledTimes(0);
      expect(readCurrentPath()).toBe('/portal/series');
    } finally {
      validate.mockRestore();
    }
  });

  it('creates one series when Create is clicked twice in the same tick', async () => {
    let resolveCreate: (value: ISeriesDetailResponse) => void = () => {};
    createSeries.mockReturnValue(
      new Promise<ISeriesDetailResponse>((resolve) => {
        resolveCreate = resolve;
      })
    );
    render(buildTree({}));
    typeName('Moose Monitoring');

    const saveButton = screen.getByTestId('edit-dialog-save-button');
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    await waitFor(() => expect(createSeries).toHaveBeenCalledTimes(1));
    resolveCreate(createdSeries);
    await waitFor(() => expect(readCurrentPath()).toBe('/portal/series/31'));
    expect(createSeries).toHaveBeenCalledTimes(1);
  });

  it('reopens clean after a failed create is cancelled', async () => {
    const message = 'A series with this name already exists';
    createSeries.mockRejectedValue(Object.assign(new Error(message), { status: 409 }));
    const { rerender } = render(buildTree({}));
    typeName('Moose Monitoring');
    clickCreate();
    await screen.findByText(message);

    fireEvent.click(screen.getByTestId('edit-dialog-cancel-button'));
    expect(onClose).toHaveBeenCalledTimes(1);
    rerender(buildTree({ open: false }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    rerender(buildTree({ open: true }));

    expect(await screen.findByRole('dialog', { name: 'Create Series' })).toBeVisible();
    expect(screen.getByLabelText(/Name/)).toHaveValue('');
    expect(screen.queryByText(message)).toBeNull();
  });
});
