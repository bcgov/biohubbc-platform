import { Formik } from 'formik';
import { fireEvent, render, screen } from 'test-helpers/test-utils';
import { AssignableSubmissionAutocomplete } from './AssignableSubmissionAutocomplete';
import { IAssignableSubmissionOptions } from './hooks/useAssignableSubmissionOptions';

const filedOption = { value: 12, label: '12 Moose 2025', description: 'Wolf Survey / 2024' };
const unfiledOption = { value: 13, label: '13 Moose 2026', description: 'No series' };

/**
 * Builds submission options for the field, with the given values over a loaded search of two submissions.
 *
 * @param {Partial<IAssignableSubmissionOptions>} [overrides] Values to replace.
 * @returns {IAssignableSubmissionOptions} The submission options.
 */
const buildSubmissionOptions = (
  overrides: Partial<IAssignableSubmissionOptions> = {}
): IAssignableSubmissionOptions => ({
  options: [filedOption, unfiledOption],
  searchOptions: [filedOption, unfiledOption],
  loading: false,
  error: '',
  onSearch: vi.fn(),
  onSelect: vi.fn(),
  ...overrides
});

/**
 * Renders the field inside Formik and shows the form values beside it.
 *
 * @param {IAssignableSubmissionOptions} submissionOptions The submission options.
 * @returns The RTL render result.
 */
const renderField = (submissionOptions: IAssignableSubmissionOptions) =>
  render(
    <Formik initialValues={{ submissionId: null }} validateOnChange={false} validateOnBlur={false} onSubmit={vi.fn()}>
      {(formikProps) => (
        <>
          <AssignableSubmissionAutocomplete submissionOptions={submissionOptions} />
          <output data-testid="form-values">{JSON.stringify(formikProps.values)}</output>
        </>
      )}
    </Formik>
  );

describe('AssignableSubmissionAutocomplete', () => {
  it("lists the server's results as given, whatever text is typed", () => {
    const submissionOptions = buildSubmissionOptions();
    renderField(submissionOptions);

    const field = screen.getByRole('combobox', { name: /Submission/ });
    // The field keeps typed text only while it has focus.
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'zzz' } });

    expect(field).toHaveValue('zzz');
    expect(submissionOptions.onSearch).toHaveBeenLastCalledWith('zzz');
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      '12 Moose 2025Wolf Survey / 2024',
      '13 Moose 2026No series'
    ]);
  });

  it('stores the id of the chosen submission, reports the selection and ends the search', () => {
    const submissionOptions = buildSubmissionOptions();
    renderField(submissionOptions);

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submission/ }));
    fireEvent.click(screen.getByRole('option', { name: /13 Moose 2026/ }));

    expect(screen.getByTestId('form-values').textContent).toBe('{"submissionId":13}');
    expect(screen.getByRole('combobox', { name: /Submission/ })).toHaveValue('13 Moose 2026');
    expect(submissionOptions.onSelect).toHaveBeenCalledTimes(1);
    expect(submissionOptions.onSelect).toHaveBeenCalledWith(unfiledOption);
    expect(submissionOptions.onSearch).toHaveBeenLastCalledWith('');
  });

  it('clears the choice and the search from the clear button', () => {
    const submissionOptions = buildSubmissionOptions();
    renderField(submissionOptions);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submission/ }));
    fireEvent.click(screen.getByRole('option', { name: /13 Moose 2026/ }));

    fireEvent.click(screen.getByTitle('Clear'));

    expect(screen.getByTestId('form-values').textContent).toBe('{}');
    expect(submissionOptions.onSelect).toHaveBeenLastCalledWith(null);
    expect(submissionOptions.onSearch).toHaveBeenLastCalledWith('');
  });

  it('ends the search when the field is left without a choice', () => {
    const submissionOptions = buildSubmissionOptions();
    renderField(submissionOptions);
    const field = screen.getByRole('combobox', { name: /Submission/ });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'moo' } });

    fireEvent.blur(field);

    expect(field).toHaveValue('');
    expect(submissionOptions.onSearch).toHaveBeenLastCalledWith('');
  });

  it('says the list could not be loaded and shows the message of a failed search', () => {
    renderField(buildSubmissionOptions({ options: [], searchOptions: [], error: 'Series not found' }));

    fireEvent.mouseDown(screen.getByRole('combobox', { name: /Submission/ }));

    expect(screen.getByText('Unable to load submissions')).toBeVisible();
    expect(screen.getByRole('alert').textContent).toBe('Series not found');
  });
});
