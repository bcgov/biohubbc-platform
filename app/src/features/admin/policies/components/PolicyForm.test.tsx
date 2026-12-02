import { screen } from '@testing-library/react';
import { Formik } from 'formik';
import { PolicyStatus } from 'interfaces/usePoliciesApi.interface';
import { render } from 'test-helpers/test-utils';
import { PolicyForm } from './PolicyForm';
import { IPolicyFormValues } from './PolicyForm.interface';

const initialValues: IPolicyFormValues = {
  name: 'Moose telemetry request',
  description: 'Policy of a data request',
  status: PolicyStatus.REVIEWED
};

const renderForm = (props: { isStatusDisabled?: boolean }) => {
  return render(
    <Formik initialValues={initialValues} onSubmit={vi.fn()}>
      <PolicyForm {...props} />
    </Formik>
  );
};

describe('AC11 — the policy page', () => {
  it('AC11 — disables the Status input when isStatusDisabled is set', () => {
    // Verifies: the Edit dialog cannot change the status of a data request's policy.

    // Step 1: Render the form with the status locked
    renderForm({ isStatusDisabled: true });

    // Step 2: The Status input is disabled; the other fields stay editable
    expect(screen.getByRole('combobox', { name: /Status/ })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /Policy Name/ })).toBeEnabled();
  });

  it('AC11 — leaves the Status input enabled without isStatusDisabled', () => {
    // Verifies: other policies keep an editable status in the Edit dialog.

    // Step 1: Render the form without the prop
    renderForm({});

    // Step 2: The Status input is enabled
    expect(screen.getByRole('combobox', { name: /Status/ })).toBeEnabled();
  });
});
