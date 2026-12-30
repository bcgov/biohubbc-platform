import { fireEvent, render } from 'test-helpers/test-utils';
import { ExpressionBuilderPredicateTokenDate } from './ExpressionBuilderPredicateTokenDate';

describe('ExpressionBuilderPredicateTokenDate', () => {
  it.each([
    { stored: '14:30:00-07', shown: '14:30:00' },
    { stored: '14:30:00+05:30', shown: '14:30:00' },
    { stored: '14:30:00Z', shown: '14:30:00' },
    { stored: '14:30:15.123456-07', shown: '14:30:15.123' },
    { stored: '14:30', shown: '14:30' }
  ])('shows the stored time $stored as $shown', ({ stored, shown }) => {
    // Verifies: a time input blanks a value that has a UTC offset, which is how the API returns a stored time

    // Step 1: Render a time condition holding the stored value
    const { getByLabelText } = render(
      <ExpressionBuilderPredicateTokenDate operator="OnTime" value={{ time_value: stored }} onChange={vi.fn()} />
    );

    // Step 2: Assert the time is visible
    expect(getByLabelText('Time')).toHaveValue(shown);
  });

  it('keeps the stored time, with its offset, when only the date changes', () => {
    // Verifies: the offset is hidden from the input, not removed from the condition

    // Step 1: Render a date and time condition holding a stored value
    const onChange = vi.fn();
    const { getByLabelText } = render(
      <ExpressionBuilderPredicateTokenDate
        operator="Before"
        value={{ date_value: '2026-01-01', time_value: '14:30:00-07' }}
        onChange={onChange}
      />
    );

    // Step 2: Change the date only
    fireEvent.change(getByLabelText('Date'), { target: { value: '2026-02-02' } });

    // Step 3: Assert the time was passed on unchanged
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ date_value: '2026-02-02', time_value: '14:30:00-07' });
  });
});
