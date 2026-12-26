import { Formik } from 'formik';
import { fireEvent, render, screen } from 'test-helpers/test-utils';
import { IContributorOptions } from '../hooks/useContributorOptions';
import { ISeriesFormValues, ISeriesParent, SeriesForm } from './SeriesForm';

const sims = { value: 3, label: 'SIMS' };
const moe = { value: 4, label: 'MOE' };

/**
 * Builds contributor options for the form, with the given values over a loaded search of two contributors.
 *
 * @param {Partial<IContributorOptions>} [overrides] Values to replace.
 * @returns {IContributorOptions} The contributor options.
 */
const buildContributorOptions = (overrides: Partial<IContributorOptions> = {}): IContributorOptions => ({
  options: [sims, moe],
  searchOptions: [sims, moe],
  loading: false,
  error: '',
  onSearch: vi.fn(),
  onSelect: vi.fn(),
  ...overrides
});

/**
 * Renders the form inside Formik and shows the form values beside it.
 *
 * @param {IContributorOptions} contributorOptions The contributor options.
 * @param {ISeriesFormValues} [initialValues] The values the form starts with.
 * @param {ISeriesParent} [parent] The parent of a subseries.
 * @returns The RTL render result.
 */
const renderForm = (
  contributorOptions: IContributorOptions,
  initialValues: ISeriesFormValues = { contributorId: null, name: '', description: '' },
  parent?: ISeriesParent
) =>
  render(
    <Formik initialValues={initialValues} validateOnChange={false} validateOnBlur={false} onSubmit={vi.fn()}>
      {(formikProps) => (
        <>
          <SeriesForm contributorOptions={contributorOptions} parent={parent} />
          <output data-testid="form-values">{JSON.stringify(formikProps.values)}</output>
        </>
      )}
    </Formik>
  );

/**
 * Reads the form values shown beside the form.
 *
 * @returns {ISeriesFormValues} The current form values.
 */
const readFormValues = (): ISeriesFormValues => JSON.parse(screen.getByTestId('form-values').textContent ?? '');

describe('SeriesForm', () => {
  it('stores the id of the selected contributor, and reports the selection', () => {
    const contributorOptions = buildContributorOptions();
    renderForm(contributorOptions);

    fireEvent.mouseDown(screen.getByLabelText(/Contributor/));
    fireEvent.click(screen.getByRole('option', { name: 'MOE' }));

    expect(readFormValues()).toEqual({ contributorId: 4, name: '', description: '' });
    expect(screen.getByLabelText(/Contributor/)).toHaveValue('MOE');
    expect(contributorOptions.onSelect).toHaveBeenCalledWith(moe);
  });

  it('searches the contributors with what is typed, and lists what the search returned without filtering it', () => {
    const contributorOptions = buildContributorOptions();
    renderForm(contributorOptions);

    const contributorField = screen.getByLabelText(/Contributor/);
    // The field keeps typed text only while it has focus.
    fireEvent.focus(contributorField);
    fireEvent.change(contributorField, { target: { value: 'zz' } });

    expect(contributorField).toHaveValue('zz');
    expect(contributorOptions.onSearch).toHaveBeenCalledWith('zz');
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['SIMS', 'MOE']);
  });

  it('shows the selected contributor by its client id after a search that does not return it', () => {
    renderForm(buildContributorOptions({ options: [moe, sims], searchOptions: [moe] }), {
      contributorId: 3,
      name: '',
      description: ''
    });

    expect(screen.getByLabelText(/Contributor/)).toHaveValue('SIMS');
  });

  it('takes the name and the description, each up to its limit', () => {
    renderForm(buildContributorOptions());

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Moose' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'Moose surveys' } });

    expect(readFormValues()).toEqual({ contributorId: null, name: 'Moose', description: 'Moose surveys' });
    expect(screen.getByLabelText(/Name/)).toHaveAttribute('maxlength', '200');
    expect(screen.getByLabelText(/Description/)).toHaveAttribute('maxlength', '3000');
  });

  it('shows the message of a failed contributor search', () => {
    renderForm(buildContributorOptions({ options: [], searchOptions: [], error: 'Failed to load contributors' }));

    expect(screen.getByText('Failed to load contributors')).toBeVisible();
  });

  it('shows the name and description fields alone for a subseries', () => {
    renderForm(
      buildContributorOptions(),
      { contributorId: 4, name: '', description: '' },
      { series_id: 3, contributor_id: 4 }
    );

    expect(screen.getAllByRole('textbox')).toEqual([
      screen.getByLabelText(/Name/),
      screen.getByLabelText(/Description/)
    ]);
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
  });
});
