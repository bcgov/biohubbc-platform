import { ISeriesOption } from 'interfaces/useSeriesApi.interface';
import { fireEvent, render, screen, waitFor } from 'test-helpers/test-utils';
import { SeriesAutocomplete } from './SeriesAutocomplete';

const mocks = vi.hoisted(() => ({ searchSeries: vi.fn() }));
vi.mock('hooks/useApi', () => ({ useApi: () => ({ series: { searchSeries: mocks.searchSeries } }) }));

const series: ISeriesOption[] = [
  { series_id: 1, name: 'Moose Monitoring', path: [{ series_id: 1, name: 'Moose Monitoring' }] },
  {
    series_id: 2,
    name: '2025',
    path: [
      { series_id: 1, name: 'Moose Monitoring' },
      { series_id: 2, name: '2025' }
    ]
  },
  {
    series_id: 4,
    name: '2025',
    path: [
      { series_id: 3, name: 'Wolf Survey' },
      { series_id: 4, name: '2025' }
    ]
  }
];

/**
 * Finds the series field.
 *
 * @returns {HTMLElement} The field's text input.
 */
const getField = () => screen.getByRole('combobox', { name: 'Series' });

/**
 * Types into the series field. The field keeps typed text only while it has focus.
 *
 * @param {string} text The text to type.
 */
const typeInField = (text: string) => {
  fireEvent.focus(getField());
  fireEvent.change(getField(), { target: { value: text } });
};

/**
 * Reads the listed series.
 *
 * @returns {(string | null)[]} The text of each option.
 */
const readOptions = () => screen.queryAllByRole('option').map((option) => option.textContent);

describe('SeriesAutocomplete', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // A search for "wolf" returns a series whose path does not hold the text, as only the server decides what matches.
    mocks.searchSeries.mockImplementation(async ({ keyword }: { keyword: string }) => ({
      series: keyword === 'wolf' ? [series[0]] : series
    }));
  });

  it('lists each series by its full path', async () => {
    render(<SeriesAutocomplete clientId="" value={null} onChange={vi.fn()} />);

    fireEvent.mouseDown(getField());

    await waitFor(() =>
      expect(readOptions()).toEqual(['Moose Monitoring', 'Moose Monitoring / 2025', 'Wolf Survey / 2025'])
    );
  });

  it('reports the series the user chooses', async () => {
    const onChange = vi.fn();
    render(<SeriesAutocomplete clientId="" value={null} onChange={onChange} />);

    fireEvent.mouseDown(getField());
    fireEvent.click(await screen.findByRole('option', { name: 'Moose Monitoring / 2025' }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(series[1]);
  });

  it('reports null when the user clears the field', () => {
    const onChange = vi.fn();
    render(<SeriesAutocomplete clientId="" value={series[1]} onChange={onChange} />);

    fireEvent.click(screen.getByTitle('Clear'));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('shows the chosen series by its path and lists every series when opened', async () => {
    render(<SeriesAutocomplete clientId="sims" value={series[1]} onChange={vi.fn()} />);

    expect(getField()).toHaveValue('Moose Monitoring / 2025');

    fireEvent.mouseDown(getField());

    await waitFor(() =>
      expect(readOptions()).toEqual(['Moose Monitoring', 'Moose Monitoring / 2025', 'Wolf Survey / 2025'])
    );
    expect(mocks.searchSeries.mock.calls.map(([search]) => search)).toEqual([{ clientId: 'sims', keyword: '' }]);
  });

  it("searches the contributor's series with what is typed and lists the results as returned", async () => {
    render(<SeriesAutocomplete clientId="sims-svc-4464" value={null} onChange={vi.fn()} />);

    typeInField('wolf');

    await waitFor(() =>
      expect(mocks.searchSeries).toHaveBeenLastCalledWith(
        { clientId: 'sims-svc-4464', keyword: 'wolf' },
        { signal: expect.any(AbortSignal) }
      )
    );
    await waitFor(() => expect(readOptions()).toEqual(['Moose Monitoring']));
  });

  it('keeps what is typed while a series is selected', async () => {
    render(<SeriesAutocomplete clientId="" value={series[1]} onChange={vi.fn()} />);

    typeInField('wolf');

    await waitFor(() => expect(readOptions()).toEqual(['Moose Monitoring']));
    expect(getField()).toHaveValue('wolf');
  });

  it('empties the field and lists every series again when it is left without a choice', async () => {
    render(<SeriesAutocomplete clientId="" value={null} onChange={vi.fn()} />);
    typeInField('wolf');
    await waitFor(() => expect(readOptions()).toEqual(['Moose Monitoring']));

    fireEvent.blur(getField());
    expect(getField()).toHaveValue('');
    fireEvent.mouseDown(getField());

    await waitFor(() =>
      expect(readOptions()).toEqual(['Moose Monitoring', 'Moose Monitoring / 2025', 'Wolf Survey / 2025'])
    );
  });

  it('empties the field when the chosen series is cleared from outside', async () => {
    const { rerender } = render(<SeriesAutocomplete clientId="" value={series[1]} onChange={vi.fn()} />);
    expect(getField()).toHaveValue('Moose Monitoring / 2025');

    rerender(<SeriesAutocomplete clientId="" value={null} onChange={vi.fn()} />);

    await waitFor(() => expect(getField()).toHaveValue(''));
  });

  it('shows the message of a failed search in place of the list', async () => {
    mocks.searchSeries.mockRejectedValue(new Error('Access Denied'));
    render(<SeriesAutocomplete clientId="sims" value={null} onChange={vi.fn()} />);

    fireEvent.mouseDown(getField());

    expect(await screen.findByText('Access Denied')).toBeVisible();
  });

  it('says so when the contributor has no series', async () => {
    mocks.searchSeries.mockResolvedValue({ series: [] });
    render(<SeriesAutocomplete clientId="" value={null} onChange={vi.fn()} />);

    fireEvent.mouseDown(getField());

    expect(await screen.findByText('No series found')).toBeVisible();
  });
});
