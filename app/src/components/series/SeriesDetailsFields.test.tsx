import { Formik } from 'formik';
import { fireEvent, render, screen } from 'test-helpers/test-utils';
import { SeriesDetailsFields } from './SeriesDetailsFields';

describe('SeriesDetailsFields', () => {
  it('stores a required name and an optional description, each limited to the length the API accepts', () => {
    render(
      <Formik initialValues={{ name: '', description: '' }} onSubmit={vi.fn()}>
        {({ values }) => (
          <>
            <SeriesDetailsFields />
            <output data-testid="form-values">{JSON.stringify(values)}</output>
          </>
        )}
      </Formik>
    );
    const nameField = screen.getByRole('textbox', { name: /Name/ });
    const descriptionField = screen.getByRole('textbox', { name: /Description/ });

    expect(nameField).toBeRequired();
    expect(nameField).toHaveAttribute('maxlength', '200');
    expect(descriptionField).not.toBeRequired();
    expect(descriptionField).toHaveAttribute('maxlength', '3000');

    fireEvent.change(nameField, { target: { value: 'Moose' } });
    fireEvent.change(descriptionField, { target: { value: 'Moose surveys' } });

    expect(JSON.parse(screen.getByTestId('form-values').textContent ?? '')).toEqual({
      name: 'Moose',
      description: 'Moose surveys'
    });
  });
});
