import userEvent from '@testing-library/user-event';
import { SearchPropertyResponse } from 'interfaces/useSearchApi.interface';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from 'test-helpers/test-utils';
import { ExpressionBuilder as BaseExpressionBuilder } from './ExpressionBuilder';
import { SearchExpressionBuilder as ExpressionBuilder } from './SearchExpressionBuilder';
import { useExpressionBuilderProperties } from './hooks/useExpressionBuilderProperties';

const searchPropertiesMock = vi.hoisted(() => vi.fn());
const searchTaxonMock = vi.hoisted(() => vi.fn());
const searchSpeciesMock = vi.hoisted(() => vi.fn());
const setSnackbarMock = vi.hoisted(() => vi.fn());
let user: ReturnType<typeof userEvent.setup>;
const expressionBuilderInteractionTimeout = 20000;
const expectSignal = { signal: expect.any(AbortSignal) };

vi.setConfig({ testTimeout: expressionBuilderInteractionTimeout });

const setupUser = () =>
  userEvent.setup({
    advanceTimers: async (delay) => {
      if (vi.isFakeTimers()) {
        vi.advanceTimersByTime(delay);
        return;
      }

      await new Promise((resolve) => globalThis.setTimeout(resolve, delay));
    }
  });

vi.mock('hooks/useApi', () => ({
  useApi: () => ({
    search: {
      searchProperties: searchPropertiesMock,
      searchTaxon: searchTaxonMock
    },
    taxonomy: {
      searchSpecies: searchSpeciesMock
    }
  })
}));

vi.mock('hooks/useContext', () => ({
  useDialogContext: () => ({
    setSnackbar: setSnackbarMock
  })
}));

const emptySearchPropertyResponse: SearchPropertyResponse = {
  properties: {
    string: [],
    paragraph: [],
    number: [],
    boolean: [],
    datetime: [],
    taxon: [],
    spatial: [],
    code: []
  },
  pagination: {
    total: 0,
    per_page: 25,
    current_page: 1,
    last_page: 1,
    sort: undefined,
    order: undefined
  }
};

const defaultSearchPropertyResponse: SearchPropertyResponse = {
  properties: {
    string: [
      {
        feature_property_id: 1,
        property_name: 'species_name',
        property_display_name: 'Species name',
        feature_property_type: 'string',
        operators: ['Equals', 'ILike', 'Exists'],
        relevancy_score: 5
      }
    ],
    paragraph: [],
    number: [
      {
        feature_property_id: 2,
        property_name: 'elevation',
        property_display_name: 'Elevation',
        feature_property_type: 'number',
        operators: ['GreaterThan', 'Exists'],
        relevancy_score: 4
      }
    ],
    boolean: [],
    datetime: [],
    taxon: [],
    spatial: [],
    code: []
  },
  pagination: {
    total: 2,
    per_page: 25,
    current_page: 1,
    last_page: 1,
    sort: undefined,
    order: undefined
  }
};

const flushAsyncUpdates = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const openCombobox = async (combobox: HTMLElement) => {
  await waitFor(() => {
    fireEvent.mouseDown(combobox);
    fireEvent.keyDown(combobox, { key: 'ArrowDown' });

    expect(screen.getByRole('listbox')).toBeVisible();
  });

  return screen.getByRole('listbox');
};

const selectOption = async (combobox: HTMLElement, optionName: string) => {
  const listbox = await openCombobox(combobox);
  fireEvent.click(await within(listbox).findByRole('option', { name: optionName }));

  await waitFor(() => expect(combobox).toHaveValue(optionName));
};

const addPropertyFilter = async (optionName: string) => {
  searchPropertiesMock.mockResolvedValue(defaultSearchPropertyResponse);

  let propertyInputs = screen.getAllByRole('combobox', { name: 'Property' }) as HTMLInputElement[];
  let searchInput = propertyInputs.find((input) => input.value === '');

  if (!searchInput) {
    await user.click(screen.getByRole('button', { name: /add filter/i }));
    propertyInputs = screen.getAllByRole('combobox', { name: 'Property' }) as HTMLInputElement[];
    searchInput = propertyInputs[propertyInputs.length - 1];
  }

  await flushAsyncUpdates();
  fireEvent.change(searchInput, { target: { value: '' } });
  const listbox = await openCombobox(searchInput);
  fireEvent.click(await within(listbox).findByRole('option', { name: optionName }));

  await waitFor(() => expect(searchInput).toHaveValue(optionName));
};

describe('ExpressionBuilder', () => {
  beforeEach(() => {
    user = setupUser();
    searchPropertiesMock.mockReset();
    searchTaxonMock.mockReset();
    searchSpeciesMock.mockReset();
    setSnackbarMock.mockReset();
    searchPropertiesMock.mockResolvedValue(defaultSearchPropertyResponse);
    searchTaxonMock.mockResolvedValue({
      taxonomy: [],
      pagination: { total: 0, per_page: 25, current_page: 1, last_page: 1 }
    });
    searchSpeciesMock.mockResolvedValue({ searchResponse: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not load property search metadata when rendering read-only', async () => {
    render(
      <BaseExpressionBuilder
        readOnly
        value={{
          type: 'expression',
          operator: 'AND',
          clauses: [
            {
              type: 'predicate',
              feature_property_id: 1,
              blueprint_feature_type_property_id: null,
              operator: 'Equals',
              value: 'sensitive'
            }
          ]
        }}
      />
    );

    await flushAsyncUpdates();

    expect(searchPropertiesMock).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('Property #1')).toBeVisible();
  });

  it('applies one valid condition as a serialized expression tree', async () => {
    const onApply = vi.fn();
    render(<ExpressionBuilder onApply={onApply} />);

    expect(screen.queryByRole('button', { name: /remove group/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /root match mode/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /apply/i })).toBeEnabled();

    await addPropertyFilter('Species name');

    const operatorSelect = screen.getByRole('combobox', { name: 'Operator' });
    expect(screen.getByLabelText('Value')).toHaveAttribute('placeholder', 'Value');
    await selectOption(operatorSelect, 'contains, case-insensitive');
    await user.type(screen.getByLabelText('Value'), 'wolf');
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 1,
          blueprint_feature_type_property_id: null,
          operator: 'ILike',
          value: 'wolf'
        }
      ]
    });
  });

  it('selects taxon predicate values from local taxonomy search as numeric TSNs', async () => {
    const onApply = vi.fn();

    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [
          {
            feature_property_id: 7,
            property_name: 'taxon_id',
            property_display_name: 'Taxonomic identifier',
            feature_property_type: 'taxon',
            operators: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
            relevancy_score: 5
          }
        ],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });
    searchTaxonMock.mockResolvedValue({
      taxonomy: [
        {
          taxon_id: 12,
          itis_tsn: 180701,
          itis_scientific_name: 'Ovis canadensis',
          common_name: 'bighorn sheep',
          rank: 'Species',
          relevancy_score: 2
        }
      ],
      pagination: { total: 1, per_page: 25, current_page: 1, last_page: 1 }
    });

    render(<ExpressionBuilder onApply={onApply} />);

    await addPropertyFilter('Taxonomic identifier');
    fireEvent.change(screen.getByLabelText('Taxon'), { target: { value: '180701' } });

    expect(searchTaxonMock).not.toHaveBeenCalled();
    expect(searchSpeciesMock).not.toHaveBeenCalled();
    await waitFor(() => expect(searchTaxonMock).toHaveBeenCalledTimes(1));
    expect(searchTaxonMock).toHaveBeenLastCalledWith({ keyword: '180701' }, { page: 1, limit: 25 }, expectSignal);
    expect(searchSpeciesMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Taxon')).toHaveValue('180701');
    fireEvent.click(await screen.findByRole('option', { name: 'Ovis canadensis' }));
    expect(screen.getByLabelText('Taxon')).toHaveValue('Ovis canadensis');
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 7,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 180701
        }
      ]
    });
  });

  it('preserves selected taxon predicate values when changing between value operators', async () => {
    const onApply = vi.fn();

    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [
          {
            feature_property_id: 7,
            property_name: 'taxon_id',
            property_display_name: 'Taxonomic identifier',
            feature_property_type: 'taxon',
            operators: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
            relevancy_score: 5
          }
        ],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });
    searchTaxonMock.mockResolvedValue({
      taxonomy: [
        {
          taxon_id: 12,
          itis_tsn: 180701,
          itis_scientific_name: 'Ovis canadensis',
          common_name: 'bighorn sheep',
          rank: 'Species',
          relevancy_score: 2
        }
      ],
      pagination: { total: 1, per_page: 25, current_page: 1, last_page: 1 }
    });

    render(<ExpressionBuilder onApply={onApply} />);

    await addPropertyFilter('Taxonomic identifier');
    fireEvent.change(screen.getByLabelText('Taxon'), { target: { value: '180701' } });

    await waitFor(() => expect(searchTaxonMock).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('option', { name: 'Ovis canadensis' }));

    await selectOption(screen.getByRole('combobox', { name: 'Operator' }), 'descends from');

    expect(screen.getByLabelText('Taxon')).toHaveValue('Ovis canadensis');
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 7,
          blueprint_feature_type_property_id: null,
          operator: 'DescendsFrom',
          value: 180701
        }
      ]
    });
  });

  it('converts preserved scalar values to the selected property value type', async () => {
    const onApply = vi.fn();

    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [
          {
            feature_property_id: 15,
            property_name: 'device_key',
            property_display_name: 'Device Key',
            feature_property_type: 'string',
            operators: ['Equals', 'ILike', 'Exists'],
            relevancy_score: 4
          }
        ],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [
          {
            feature_property_id: 7,
            property_name: 'taxon_id',
            property_display_name: 'Taxonomic identifier',
            feature_property_type: 'taxon',
            operators: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
            relevancy_score: 5
          }
        ],
        spatial: [],
        code: []
      },
      pagination: {
        total: 2,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });
    searchTaxonMock.mockResolvedValue({
      taxonomy: [],
      pagination: { total: 0, per_page: 25, current_page: 1, last_page: 1 }
    });

    render(<ExpressionBuilder onApply={onApply} />);

    await addPropertyFilter('Taxonomic identifier');
    fireEvent.change(screen.getByLabelText('Taxon'), { target: { value: '179913' } });

    await waitFor(() => expect(searchTaxonMock).toHaveBeenCalledTimes(1));
    await selectOption(screen.getByRole('combobox', { name: 'Property' }), 'Device Key');

    expect(screen.getByLabelText('Value')).toHaveValue('179913');
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 15,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: '179913'
        }
      ]
    });
  });

  it('accepts typed taxon TSNs that are not returned by local taxonomy search', async () => {
    const onApply = vi.fn();

    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [
          {
            feature_property_id: 7,
            property_name: 'taxon_id',
            property_display_name: 'Taxonomic identifier',
            feature_property_type: 'taxon',
            operators: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
            relevancy_score: 5
          }
        ],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });
    searchTaxonMock.mockResolvedValue({
      taxonomy: [],
      pagination: { total: 0, per_page: 25, current_page: 1, last_page: 0 }
    });

    render(<ExpressionBuilder onApply={onApply} />);

    await addPropertyFilter('Taxonomic identifier');
    fireEvent.change(screen.getByLabelText('Taxon'), { target: { value: '999999' } });

    await waitFor(() => expect(searchTaxonMock).toHaveBeenCalledTimes(1));
    expect(searchTaxonMock).toHaveBeenLastCalledWith({ keyword: '999999' }, { page: 1, limit: 25 }, expectSignal);
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 7,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 999999
        }
      ]
    });
  });

  it('adds an incomplete filter row from the add filter button', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: /add filter/i }));

    const propertyInputs = screen.getAllByRole('combobox', { name: 'Property' });
    const operatorInputs = screen.getAllByRole('combobox', { name: 'Operator' });
    const valueInputs = screen.getAllByLabelText('Value');

    expect(propertyInputs).toHaveLength(2);
    expect(propertyInputs[1]).toBeVisible();
    expect(operatorInputs[1]).toBeEnabled();
    expect(operatorInputs[1]).toHaveValue('equals');
    expect(valueInputs[1]).toBeEnabled();
    expect(screen.getByRole('button', { name: /apply/i })).toBeEnabled();
  });

  it('keeps an empty predicate invalid until a property is selected', async () => {
    const onApply = vi.fn();
    render(<ExpressionBuilder onApply={onApply} />);

    expect(screen.getByLabelText('Value')).toBeEnabled();

    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).not.toHaveBeenCalled();
    expect(setSnackbarMock).toHaveBeenCalledWith({
      open: true,
      snackbarMessage: 'Search filters are invalid'
    });
  });

  it('applies a null expression after all filters are removed', async () => {
    const onApply = vi.fn();
    render(<ExpressionBuilder onApply={onApply} />);

    await user.click(screen.getByRole('button', { name: /remove filter/i }));
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith(null);
    expect(setSnackbarMock).not.toHaveBeenCalled();
  });

  it('preserves a value typed before selecting a property', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await user.type(screen.getByLabelText('Value'), 'wolf');
    await addPropertyFilter('Species name');

    expect(screen.getByLabelText('Value')).toHaveValue('wolf');
  });

  it('validates invalid numeric text instead of blocking value input', async () => {
    const onApply = vi.fn();
    searchPropertiesMock.mockResolvedValue({
      ...emptySearchPropertyResponse,
      properties: {
        ...emptySearchPropertyResponse.properties,
        paragraph: [],
        number: [
          {
            feature_property_id: 3,
            property_name: 'count',
            property_display_name: 'Count',
            feature_property_type: 'number',
            operators: ['Equals'],
            relevancy_score: 1
          }
        ]
      }
    });
    render(<ExpressionBuilder onApply={onApply} />);

    await user.type(screen.getByLabelText('Value'), 'wolf');
    const propertyInput = screen.getByRole('combobox', { name: 'Property' });
    await user.click(propertyInput);
    fireEvent.change(propertyInput, { target: { value: 'Count' } });
    await user.click(await screen.findByRole('option', { name: 'Count' }));
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(screen.getByLabelText('Value')).toHaveValue('wolf');
    expect(onApply).not.toHaveBeenCalled();
    expect(setSnackbarMock).toHaveBeenCalledWith({
      open: true,
      snackbarMessage: 'Search filters are invalid'
    });
  });

  it('shows a validation snackbar when applying an invalid expression', async () => {
    const onApply = vi.fn();
    render(<ExpressionBuilder onApply={onApply} />);

    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).not.toHaveBeenCalled();
    expect(setSnackbarMock).toHaveBeenCalledWith({
      open: true,
      snackbarMessage: 'Search filters are invalid'
    });
  });

  it('hides the suggested section when there are no suggestions', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await waitFor(() => expect(searchPropertiesMock).toHaveBeenCalled());
    expect(screen.queryByText('Suggested')).not.toBeInTheDocument();
    expect(screen.getByText('Filters')).toBeVisible();
  });

  it('adds a species equals predicate from a suggested species chip', async () => {
    const onApply = vi.fn();

    searchSpeciesMock.mockResolvedValue({
      searchResponse: [{ scientificName: 'Alces alces', tsn: 180703, commonNames: ['moose'] }]
    });
    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [
          {
            feature_property_id: 3,
            property_name: 'taxon_id',
            property_display_name: 'Taxonomic identifier',
            feature_property_type: 'taxon',
            operators: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
            relevancy_score: 5
          }
        ],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });

    render(<ExpressionBuilder recommendedSearchTerm="Moose" onApply={onApply} />);

    await waitFor(() => expect(searchSpeciesMock).toHaveBeenLastCalledWith('Moose', undefined, expectSignal));
    expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'Moose' }, { page: 1, limit: 25 }, expectSignal);

    await user.click(await screen.findByText('Alces alces'));
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 3,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 180703
        }
      ]
    });
  });

  it('sets a suggested species chip as an Equals predicate on the taxon_id property using the species TSN without an extra property search when the taxon_id property is already loaded', async () => {
    const onApply = vi.fn();

    searchSpeciesMock.mockResolvedValue({
      searchResponse: [{ scientificName: 'Alces alces', tsn: 180703, commonNames: ['moose'] }]
    });
    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [
          {
            feature_property_id: 7,
            property_name: 'taxon_id',
            property_display_name: 'Taxonomic identifier',
            feature_property_type: 'taxon',
            operators: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
            relevancy_score: 5
          }
        ],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });

    render(<ExpressionBuilder recommendedSearchTerm="Moose" onApply={onApply} />);

    await screen.findByText('Alces alces');
    expect(searchPropertiesMock).toHaveBeenCalledTimes(2);
    expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'Moose' }, { page: 1, limit: 25 }, expectSignal);

    await user.click(await screen.findByText('Alces alces'));

    expect(searchPropertiesMock).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 7,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 180703
        }
      ]
    });
  });

  it('loads taxon_id on species chip click when recommended properties do not include it', async () => {
    const onApply = vi.fn();

    searchSpeciesMock.mockResolvedValue({
      searchResponse: [{ scientificName: 'Alces alces', tsn: 180703, commonNames: ['moose'] }]
    });
    searchPropertiesMock.mockResolvedValueOnce(defaultSearchPropertyResponse);
    searchPropertiesMock.mockResolvedValueOnce(defaultSearchPropertyResponse);
    searchPropertiesMock.mockResolvedValueOnce({
      properties: {
        string: [],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [
          {
            feature_property_id: 7,
            property_name: 'taxon_id',
            property_display_name: 'Taxonomic identifier',
            feature_property_type: 'taxon',
            operators: ['Equals', 'ParentOf', 'ChildOf', 'DescendsFrom', 'AscendsFrom', 'Exists'],
            relevancy_score: 5
          }
        ],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });

    render(<ExpressionBuilder recommendedSearchTerm="Moose" onApply={onApply} />);

    await screen.findByText('Alces alces');
    expect(searchPropertiesMock).toHaveBeenCalledTimes(2);
    expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'Moose' }, { page: 1, limit: 25 }, expectSignal);

    await user.click(screen.getByText('Alces alces'));
    await waitFor(() =>
      expect(searchPropertiesMock).toHaveBeenLastCalledWith(
        { keyword: 'taxon_id' },
        { page: 1, limit: 25 },
        expectSignal
      )
    );
    expect(searchPropertiesMock).toHaveBeenCalledTimes(3);

    await user.click(screen.getByText('Alces alces'));

    expect(searchPropertiesMock).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 7,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 180703
        },
        {
          type: 'predicate',
          feature_property_id: 7,
          blueprint_feature_type_property_id: null,
          operator: 'Equals',
          value: 180703
        }
      ]
    });
  });

  it('shows a snackbar when a suggested species has no taxon_id property', async () => {
    searchSpeciesMock.mockResolvedValue({
      searchResponse: [{ scientificName: 'Alces alces', tsn: 180703, commonNames: ['moose'] }]
    });
    searchPropertiesMock.mockResolvedValue(emptySearchPropertyResponse);

    render(<ExpressionBuilder recommendedSearchTerm="Moose" onApply={vi.fn()} />);

    await screen.findByText('Alces alces');
    expect(searchPropertiesMock).toHaveBeenCalledTimes(2);
    expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'Moose' }, { page: 1, limit: 25 }, expectSignal);

    await user.click(screen.getByText('Alces alces'));

    await waitFor(() =>
      expect(searchPropertiesMock).toHaveBeenLastCalledWith(
        { keyword: 'taxon_id' },
        { page: 1, limit: 25 },
        expectSignal
      )
    );
    expect(setSnackbarMock).toHaveBeenCalledWith({
      open: true,
      snackbarMessage: 'Failed to find property for Alces alces'
    });
  });

  it('adds an editable predicate token from a suggested property chip', async () => {
    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [
          {
            feature_property_id: 3,
            property_name: 'species_name',
            property_display_name: 'Species',
            feature_property_type: 'string',
            operators: ['Equals', 'ILike', 'Exists'],
            relevancy_score: 5
          }
        ],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });

    render(<ExpressionBuilder recommendedSearchTerm="species" onApply={vi.fn()} />);

    await waitFor(() =>
      expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'species' }, { page: 1, limit: 25 }, expectSignal)
    );

    await user.click(await screen.findByText('Species'));

    expect(screen.getByRole('combobox', { name: 'Property' })).toHaveValue('Species');
    expect(screen.getByRole('combobox', { name: 'Operator' })).toHaveValue('contains, case-insensitive');
    expect(screen.getByLabelText('Value')).toHaveValue('');
    expect(screen.getByLabelText('Value')).toHaveAttribute('placeholder', 'Value');
    expect(screen.getByRole('button', { name: /apply/i })).toBeEnabled();
  });

  it('does not suggest properties already present in the predicate tree', async () => {
    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [
          {
            feature_property_id: 1,
            property_name: 'species_name',
            property_display_name: 'Species name',
            feature_property_type: 'string',
            operators: ['Equals', 'ILike', 'Exists'],
            relevancy_score: 5
          }
        ],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });

    render(<ExpressionBuilder recommendedSearchTerm="species" onApply={vi.fn()} />);

    await waitFor(() =>
      expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'species' }, { page: 1, limit: 25 }, expectSignal)
    );

    await user.click(await screen.findByText('Species name'));

    expect(screen.getByRole('combobox', { name: 'Property' })).toHaveValue('Species name');
    expect(screen.queryByText('Species name')).not.toBeInTheDocument();
  });

  it('refreshes suggested filters when the recommended search term changes', async () => {
    searchSpeciesMock.mockResolvedValue({
      searchResponse: [{ scientificName: 'Alces alces', tsn: 180703, commonNames: ['moose'] }]
    });

    const { rerender } = render(<ExpressionBuilder recommendedSearchTerm="M" onApply={vi.fn()} />);

    rerender(<ExpressionBuilder recommendedSearchTerm="Mo" onApply={vi.fn()} />);
    rerender(<ExpressionBuilder recommendedSearchTerm="Moose" onApply={vi.fn()} />);

    await waitFor(() => expect(searchSpeciesMock).toHaveBeenLastCalledWith('Moose', undefined, expectSignal));

    expect(searchSpeciesMock).toHaveBeenCalledWith('M', undefined, expectSignal);
    expect(searchSpeciesMock).toHaveBeenCalledWith('Mo', undefined, expectSignal);
    expect(searchSpeciesMock).toHaveBeenCalledWith('Moose', undefined, expectSignal);
    expect(searchPropertiesMock).toHaveBeenCalledWith({}, { page: 1, limit: 25 }, expectSignal);
    expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'Moose' }, { page: 1, limit: 25 }, expectSignal);
  });

  it('keeps latest suggested property chips when an older recommendation response finishes later', async () => {
    vi.useFakeTimers();

    const createDeferred = <T,>() => {
      let resolve!: (value: T) => unknown;
      const promise = new Promise<T>((nextResolve) => {
        resolve = nextResolve;
      });

      return { promise, resolve };
    };
    const emptyPropertyResponse: SearchPropertyResponse = {
      properties: {
        string: [],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [],
        spatial: [],
        code: []
      },
      pagination: {
        total: 0,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    };
    const caribouProperties = createDeferred<typeof emptyPropertyResponse>();
    const descriptionProperties = createDeferred<typeof emptyPropertyResponse>();

    try {
      searchSpeciesMock.mockResolvedValue({ searchResponse: [] });
      searchPropertiesMock.mockImplementation((filters: { keyword?: string }) => {
        if (filters.keyword === 'caribou') {
          return caribouProperties.promise;
        }

        if (filters.keyword === 'description') {
          return descriptionProperties.promise;
        }

        return Promise.resolve(emptyPropertyResponse);
      });

      const { rerender } = render(<ExpressionBuilder recommendedSearchTerm="caribou" onApply={vi.fn()} />);

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });

      rerender(<ExpressionBuilder recommendedSearchTerm="description" onApply={vi.fn()} />);

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        descriptionProperties.resolve({
          properties: {
            ...emptyPropertyResponse.properties,
            string: [
              {
                feature_property_id: 46,
                property_name: 'description',
                property_display_name: 'Description',
                feature_property_type: 'string',
                operators: ['Equals', 'NotEquals', 'Like', 'ILike', 'StartsWith', 'EndsWith', 'Contains', 'Exists'],
                relevancy_score: 2
              }
            ]
          },
          pagination: {
            ...emptyPropertyResponse.pagination,
            total: 1
          }
        });
        await Promise.resolve();
      });

      expect(screen.getByText('Description')).toBeVisible();

      await act(async () => {
        caribouProperties.resolve(emptyPropertyResponse);
        await Promise.resolve();
      });

      expect(screen.getByText('Description')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('searches properties through the property search API', async () => {
    vi.useFakeTimers();

    searchPropertiesMock.mockResolvedValue({
      properties: {
        string: [
          {
            feature_property_id: 9,
            property_name: 'habitat_name',
            property_display_name: 'Habitat name',
            feature_property_type: 'string',
            operators: ['Equals', 'ILike', 'Exists'],
            relevancy_score: 2
          }
        ],
        paragraph: [],
        number: [],
        boolean: [],
        datetime: [],
        taxon: [],
        spatial: [],
        code: []
      },
      pagination: {
        total: 1,
        per_page: 25,
        current_page: 1,
        last_page: 1,
        sort: undefined,
        order: undefined
      }
    });

    try {
      render(<ExpressionBuilder onApply={vi.fn()} />);

      const searchInput = screen.getAllByRole('combobox', { name: 'Property' })[0];
      fireEvent.change(searchInput, { target: { value: 'habitat' } });

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(searchPropertiesMock).toHaveBeenLastCalledWith(
        { keyword: 'habitat' },
        { page: 1, limit: 25 },
        expectSignal
      );
      expect(searchPropertiesMock.mock.calls.filter(([filters]) => filters.keyword === 'habitat')).toHaveLength(1);

      vi.useRealTimers();
      const listbox = await openCombobox(searchInput);
      fireEvent.click(within(listbox).getByRole('option', { name: 'Habitat name' }));

      expect(screen.getAllByRole('combobox', { name: 'Property' })[0]).toHaveValue('Habitat name');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels pending property searches and keeps the default property options when search is cleared', async () => {
    vi.useFakeTimers();
    searchPropertiesMock.mockResolvedValue(defaultSearchPropertyResponse);

    try {
      const { result } = renderHook(() => useExpressionBuilderProperties(undefined, new Set(), true));

      await flushAsyncUpdates();

      expect(searchPropertiesMock).toHaveBeenCalledWith({}, { page: 1, limit: 25 }, expectSignal);
      expect(searchPropertiesMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(result.current.propertyOptions).toHaveLength(2);

      act(() => {
        result.current.refreshPropertyOptions('habitat');
        result.current.refreshPropertyOptions('habita');
        result.current.refreshPropertyOptions('');
        result.current.refreshPropertyOptions('');
      });

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(searchPropertiesMock).toHaveBeenCalledTimes(1);
      expect(searchPropertiesMock.mock.calls.filter(([filters]) => filters.keyword)).toHaveLength(0);
      expect(result.current.propertyOptions).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it(
    'shares property options across tokens and preserves selected labels after options refresh',
    async () => {
      const initialProperties: SearchPropertyResponse = {
        properties: {
          string: [
            {
              feature_property_id: 11,
              property_name: 'description',
              property_display_name: 'Description',
              feature_property_type: 'string',
              operators: ['Equals', 'ILike', 'Exists'],
              relevancy_score: 5
            },
            {
              feature_property_id: 12,
              property_name: 'species_name',
              property_display_name: 'Species name',
              feature_property_type: 'string',
              operators: ['Equals', 'ILike', 'Exists'],
              relevancy_score: 4
            }
          ],
          paragraph: [],
          number: [],
          boolean: [],
          datetime: [],
          taxon: [],
          spatial: [],
          code: []
        },
        pagination: {
          total: 2,
          per_page: 25,
          current_page: 1,
          last_page: 1,
          sort: undefined,
          order: undefined
        }
      };
      const habitatProperties: SearchPropertyResponse = {
        properties: {
          string: [
            {
              feature_property_id: 13,
              property_name: 'habitat_name',
              property_display_name: 'Habitat name',
              feature_property_type: 'string',
              operators: ['Equals', 'ILike', 'Exists'],
              relevancy_score: 3
            }
          ],
          paragraph: [],
          number: [],
          boolean: [],
          datetime: [],
          taxon: [],
          spatial: [],
          code: []
        },
        pagination: {
          total: 1,
          per_page: 25,
          current_page: 1,
          last_page: 1,
          sort: undefined,
          order: undefined
        }
      };

      searchPropertiesMock.mockResolvedValueOnce(initialProperties).mockResolvedValueOnce(habitatProperties);

      render(<ExpressionBuilder onApply={vi.fn()} />);

      await waitFor(() => expect(searchPropertiesMock).toHaveBeenCalledWith({}, { page: 1, limit: 25 }, expectSignal));

      let propertyInputs = screen.getAllByRole('combobox', { name: 'Property' });
      let listbox = await openCombobox(propertyInputs[0]);
      expect(within(listbox).getByRole('option', { name: 'Description' })).toBeVisible();
      expect(within(listbox).getByRole('option', { name: 'Species name' })).toBeVisible();
      fireEvent.click(within(listbox).getByRole('option', { name: 'Description' }));

      await user.click(screen.getByRole('button', { name: /add filter/i }));

      propertyInputs = screen.getAllByRole('combobox', { name: 'Property' });
      listbox = await openCombobox(propertyInputs[1]);
      expect(within(listbox).getByRole('option', { name: 'Description' })).toBeVisible();
      expect(within(listbox).getByRole('option', { name: 'Species name' })).toBeVisible();

      fireEvent.change(propertyInputs[1], { target: { value: 'habitat' } });
      await waitFor(() =>
        expect(searchPropertiesMock).toHaveBeenLastCalledWith(
          { keyword: 'habitat' },
          { page: 1, limit: 25 },
          expectSignal
        )
      );
      await waitFor(() => expect(propertyInputs[0]).toHaveValue('Description'));
      listbox = await openCombobox(propertyInputs[1]);
      fireEvent.click(within(listbox).getByRole('option', { name: 'Habitat name' }));

      propertyInputs = screen.getAllByRole('combobox', { name: 'Property' });
      expect(propertyInputs[0]).toHaveValue('Description');
      expect(propertyInputs[1]).toHaveValue('Habitat name');
    },
    expressionBuilderInteractionTimeout
  );

  it('keeps the value field enabled but omits the value when Exists is selected', async () => {
    const onApply = vi.fn();
    render(<ExpressionBuilder onApply={onApply} />);

    await addPropertyFilter('Species name');

    const operatorSelect = screen.getByRole('combobox', { name: 'Operator' });
    await selectOption(operatorSelect, 'exists');

    expect(screen.getByLabelText('Value')).toBeEnabled();
    await user.click(screen.getByRole('button', { name: /apply/i }));

    expect(onApply).toHaveBeenCalledWith({
      type: 'expression',
      operator: 'AND',
      clauses: [
        {
          type: 'predicate',
          feature_property_id: 1,
          blueprint_feature_type_property_id: null,
          operator: 'Exists'
        }
      ]
    });
  });

  describe('reopening a stored expression', () => {
    const storedPoint = { type: 'Point', coordinates: [-123, 49] };
    const storedExpression = (predicate: {
      feature_property_id: number;
      operator: 'Exists' | 'Contains';
      value?: unknown;
    }) => ({
      type: 'expression' as const,
      operator: 'AND' as const,
      clauses: [{ type: 'predicate' as const, blueprint_feature_type_property_id: null, ...predicate }]
    });

    beforeEach(() => {
      searchPropertiesMock.mockResolvedValue({
        ...defaultSearchPropertyResponse,
        properties: {
          ...defaultSearchPropertyResponse.properties,
          spatial: [
            {
              feature_property_id: 3,
              property_name: 'geometry',
              property_display_name: 'Geometry',
              feature_property_type: 'spatial',
              operators: ['Contains', 'Exists'],
              relevancy_score: 3
            }
          ]
        }
      });
    });

    it('sends a number after a stored exists condition on a number is changed to greater than', async () => {
      // Verifies: the condition takes its type from the property, not from a guess made before the property loaded

      // Step 1: Open a stored exists condition, and wait for its property
      const onChange = vi.fn();
      const expression = storedExpression({ feature_property_id: 2, operator: 'Exists' });
      render(<BaseExpressionBuilder value={expression} onChange={onChange} />);
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Property' })).toHaveValue('Elevation'));

      // Step 2: Change it to greater than 5
      await selectOption(screen.getByRole('combobox', { name: 'Operator' }), 'is greater than');
      fireEvent.change(screen.getByLabelText('Value'), { target: { value: '5' } });

      // Step 3: Assert the value sent is a number
      await waitFor(() =>
        expect(onChange.mock.lastCall?.[0].clauses[0]).toMatchObject({ operator: 'GreaterThan', value: 5 })
      );
    });

    it('sends a number for an edited condition after a later property lookup fails', async () => {
      // Verifies: a property found once keeps giving its type, instead of the guess made before it loaded

      // Step 1: Open two stored conditions, and wait for the properties
      const onChange = vi.fn();
      const condition = { type: 'predicate' as const, blueprint_feature_type_property_id: null };
      render(
        <BaseExpressionBuilder
          value={{
            type: 'expression',
            operator: 'AND',
            clauses: [
              { ...condition, feature_property_id: 1, operator: 'Equals', value: 'Moose' },
              { ...condition, feature_property_id: 2, operator: 'Exists' }
            ]
          }}
          onChange={onChange}
        />
      );
      await waitFor(() => expect(screen.getAllByRole('combobox', { name: 'Property' })[1]).toHaveValue('Elevation'));

      // Step 2: Remove one condition, and fail the lookup that follows
      searchPropertiesMock.mockRejectedValue(new Error('Network down'));
      fireEvent.click(screen.getAllByRole('button', { name: 'Remove filter' })[0]);
      await waitFor(() =>
        expect(setSnackbarMock).toHaveBeenCalledWith({
          open: true,
          snackbarMessage: 'Failed to load properties: Network down'
        })
      );

      // Step 3: Change the other to greater than 5, and assert the value sent is a number
      await selectOption(screen.getByRole('combobox', { name: 'Operator' }), 'is greater than');
      fireEvent.change(screen.getByLabelText('Value'), { target: { value: '5' } });
      await waitFor(() =>
        expect(onChange.mock.lastCall?.[0].clauses[0]).toMatchObject({ operator: 'GreaterThan', value: 5 })
      );
    });

    it('shows a condition whose property cannot be found, and keeps it', async () => {
      // Verifies: an admin sees a condition that is still stored, instead of deleting one that never loads

      // Step 1: Open a stored condition on a property the search does not return
      let resolveSearch: (response: SearchPropertyResponse) => void = () => undefined;
      searchPropertiesMock.mockReturnValue(new Promise((resolve) => (resolveSearch = resolve)));
      const onChange = vi.fn();
      const expression = storedExpression({ feature_property_id: 99, operator: 'Contains', value: 'nest' });
      render(<BaseExpressionBuilder value={expression} onChange={onChange} />);

      // Step 2: Assert it is shown as loading only until the search answers
      expect(screen.queryByText(/can't be edited here/)).toBeNull();
      await act(async () => resolveSearch(emptySearchPropertyResponse));
      await waitFor(() => expect(screen.getByText(/can't be edited here/)).toBeVisible());

      // Step 3: Assert its operator and value are shown, locked, and the condition is unchanged
      expect(screen.getByPlaceholderText('Property #99')).toBeDisabled();
      expect(screen.getByRole('combobox', { name: 'Operator' })).toHaveValue('contains');
      expect(screen.getByLabelText('Value')).toHaveValue('nest');
      expect(screen.getByLabelText('Value')).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Remove filter' })).toBeEnabled();
      expect(onChange.mock.lastCall?.[0]).toEqual(expression);
    });

    it('finds the property of a stored condition while another row is searched by keyword', async () => {
      // Verifies: a condition that is fine is never shown as one that can't be edited

      // Step 1: Load the properties a stored condition uses, with a default search that answers late
      let resolveDefault: (response: SearchPropertyResponse) => void = () => undefined;
      searchPropertiesMock.mockImplementation(({ keyword }: { keyword?: string }) =>
        keyword ? Promise.resolve(emptySearchPropertyResponse) : new Promise((resolve) => (resolveDefault = resolve))
      );
      const usedKeys = new Set(['2:']);
      const { result } = renderHook(() => useExpressionBuilderProperties(undefined, usedKeys));

      // Step 2: Search by keyword first, and assert the stored condition still counts as loading
      act(() => result.current.refreshPropertyOptions('nothing'));
      await waitFor(() =>
        expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'nothing' }, expect.anything(), expectSignal)
      );
      await flushAsyncUpdates();
      expect(result.current.isLoadingStoredProperties).toBe(true);

      // Step 3: Let the default search answer, and assert the property is found although the options lack it
      await act(async () => resolveDefault(defaultSearchPropertyResponse));
      await waitFor(() => expect(result.current.isLoadingStoredProperties).toBe(false));
      expect(result.current.propertyOptions).toEqual([]);
      expect(result.current.selectedProperties).toMatchObject([{ feature_property_id: 2, label: 'Elevation' }]);
    });

    it('finds the property of a stored condition when only the recommendations hold it', async () => {
      // Verifies: a condition that is fine is never shown as one that can't be edited

      // Step 1: Recommend the property a stored condition uses, and leave it out of the default search
      searchPropertiesMock.mockImplementation(({ keyword }: { keyword?: string }) =>
        Promise.resolve(keyword ? defaultSearchPropertyResponse : emptySearchPropertyResponse)
      );
      const usedKeys = new Set(['2:']);

      // Step 2: Load the properties, and assert the condition's one is found
      const { result } = renderHook(() => useExpressionBuilderProperties('elevation', usedKeys));
      await waitFor(() =>
        expect(result.current.selectedProperties).toMatchObject([{ feature_property_id: 2, label: 'Elevation' }])
      );
    });

    it('keeps a picked property after the options move on to another search', async () => {
      // Verifies: a condition that is fine is never shown as one that can't be edited

      // Step 1: Pick a property that only a keyword search returns
      searchPropertiesMock.mockImplementation(({ keyword }: { keyword?: string }) =>
        Promise.resolve(keyword === 'elevation' ? defaultSearchPropertyResponse : emptySearchPropertyResponse)
      );
      const { result, rerender } = renderHook(({ usedKeys }) => useExpressionBuilderProperties(undefined, usedKeys), {
        initialProps: { usedKeys: new Set<string>() }
      });
      act(() => result.current.refreshPropertyOptions('elevation'));
      await waitFor(() => expect(result.current.propertyOptions).toHaveLength(2));
      act(() => result.current.handlePropertySelected(result.current.propertyOptions[1]));
      rerender({ usedKeys: new Set(['2:']) });

      // Step 2: Search for something else, and assert the condition still has its property
      act(() => result.current.refreshPropertyOptions('nothing'));
      await waitFor(() => expect(result.current.propertyOptions).toEqual([]));
      expect(result.current.selectedProperties).toMatchObject([{ feature_property_id: 2, label: 'Elevation' }]);
    });

    it('counts a condition as loading while a changed set of properties is looked up', async () => {
      // Verifies: a condition is not shown as one that can't be edited before its property has been looked for

      // Step 1: Load one property, then hold back the lookup that follows
      let resolveNext: (response: SearchPropertyResponse) => void = () => undefined;
      searchPropertiesMock
        .mockResolvedValueOnce(emptySearchPropertyResponse)
        .mockReturnValueOnce(new Promise((resolve) => (resolveNext = resolve)));
      const { result, rerender } = renderHook(({ usedKeys }) => useExpressionBuilderProperties(undefined, usedKeys), {
        initialProps: { usedKeys: new Set(['1:']) }
      });
      await waitFor(() => expect(result.current.isLoadingStoredProperties).toBe(false));

      // Step 2: Use another property, and assert it counts as loading until the lookup answers
      rerender({ usedKeys: new Set(['1:', '2:']) });
      expect(result.current.isLoadingStoredProperties).toBe(true);
      await act(async () => resolveNext(defaultSearchPropertyResponse));
      await waitFor(() => expect(result.current.isLoadingStoredProperties).toBe(false));
      expect(result.current.selectedProperties).toHaveLength(2);
    });

    it('reports a failed lookup of stored conditions while another row is searched by keyword', async () => {
      // Verifies: an admin is told why conditions can't be edited, whatever the property picker is showing

      // Step 1: Search by keyword in one row, with a default search that fails late
      let rejectDefault: (error: Error) => void = () => undefined;
      searchPropertiesMock.mockImplementation(({ keyword }: { keyword?: string }) =>
        keyword ? Promise.resolve(defaultSearchPropertyResponse) : new Promise((_, reject) => (rejectDefault = reject))
      );
      const usedKeys = new Set(['99:']);
      const { result } = renderHook(() => useExpressionBuilderProperties(undefined, usedKeys));
      act(() => result.current.refreshPropertyOptions('elevation'));
      await waitFor(() => expect(result.current.propertyOptions).toHaveLength(2));

      // Step 2: Fail the default search, and assert the failure is shown
      await act(async () => rejectDefault(new Error('Network down')));
      await waitFor(() =>
        expect(setSnackbarMock).toHaveBeenCalledWith({
          open: true,
          snackbarMessage: 'Failed to load properties: Network down'
        })
      );
    });

    it('does not repeat an earlier search failure after a later search succeeds', async () => {
      // Verifies: a message is shown for the search that failed, once

      // Step 1: Fail the default search and one keyword search
      searchPropertiesMock.mockImplementation(({ keyword }: { keyword?: string }) =>
        keyword === 'works'
          ? Promise.resolve(emptySearchPropertyResponse)
          : Promise.reject(new Error(keyword ?? 'first'))
      );
      const usedKeys = new Set(['2:']);
      const { result } = renderHook(() => useExpressionBuilderProperties(undefined, usedKeys));
      const expectMessage = (message: string) =>
        waitFor(() =>
          expect(setSnackbarMock).toHaveBeenLastCalledWith({
            open: true,
            snackbarMessage: `Failed to load properties: ${message}`
          })
        );
      await expectMessage('first');
      act(() => result.current.refreshPropertyOptions('fails'));
      await expectMessage('fails');
      setSnackbarMock.mockClear();

      // Step 2: Search for something that succeeds, and assert no message is shown again
      act(() => result.current.refreshPropertyOptions('works'));
      await waitFor(() =>
        expect(searchPropertiesMock).toHaveBeenCalledWith({ keyword: 'works' }, expect.anything(), expectSignal)
      );
      await flushAsyncUpdates();
      expect(setSnackbarMock).not.toHaveBeenCalled();
    });

    it('shows a true or false value and a date readably when the property cannot be found', async () => {
      // Verifies: an admin can tell what a locked condition does

      // Step 1: Open a true or false condition and a date condition on properties the search does not return
      searchPropertiesMock.mockResolvedValue(emptySearchPropertyResponse);
      const condition = { type: 'predicate' as const, blueprint_feature_type_property_id: null };
      render(
        <BaseExpressionBuilder
          value={{
            type: 'expression',
            operator: 'AND',
            clauses: [
              { ...condition, feature_property_id: 98, operator: 'Equals', value: false },
              { ...condition, feature_property_id: 99, operator: 'After', value: '2024-01-02' }
            ]
          }}
          onChange={vi.fn()}
        />
      );
      await waitFor(() => expect(screen.getAllByText(/can't be edited here/)).toHaveLength(2));

      // Step 2: Assert each value is shown as it would be when editing
      expect(screen.getByDisplayValue(/^false$/i)).toBeDisabled();
      expect(screen.getByDisplayValue('2024-01-02')).toBeDisabled();
    });

    it('sends an edited shape as GeoJSON, and refuses a half-typed one', async () => {
      // Verifies: a stored contains condition on a shape is edited as a shape, not as text

      // Step 1: Open a stored contains condition, and wait for its property
      const onChange = vi.fn();
      const onValidationChange = vi.fn();
      const expression = storedExpression({ feature_property_id: 3, operator: 'Contains', value: storedPoint });
      render(<BaseExpressionBuilder value={expression} onChange={onChange} onValidationChange={onValidationChange} />);
      await waitFor(() => expect(screen.getByRole('combobox', { name: 'Property' })).toHaveValue('Geometry'));

      // Step 2: Type part of a shape, and assert it is refused
      fireEvent.change(screen.getByLabelText('Value'), { target: { value: '{"type":"Point",' } });
      await waitFor(() => expect(onValidationChange).toHaveBeenLastCalledWith(expect.any(String)));

      // Step 3: Finish it, and assert it is sent as an object
      const movedPoint = { type: 'Point', coordinates: [-124, 50] };
      fireEvent.change(screen.getByLabelText('Value'), { target: { value: JSON.stringify(movedPoint) } });
      await waitFor(() => expect(onChange.mock.lastCall?.[0].clauses[0].value).toEqual(movedPoint));
      expect(onValidationChange).toHaveBeenLastCalledWith(null);
    });
  });

  it('keeps complete filters editable with dropdown controls', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await addPropertyFilter('Species name');

    const operatorSelect = screen.getByRole('combobox', { name: 'Operator' });
    await selectOption(operatorSelect, 'contains, case-insensitive');
    await user.type(screen.getByLabelText('Value'), 'wolf');

    expect(screen.getByRole('combobox', { name: 'Property' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Operator' })).toBeVisible();
    expect(screen.getByLabelText('Value')).toHaveValue('wolf');
  });

  it('clears only the predicate value from the value input clear button', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await addPropertyFilter('Species name');
    await user.type(screen.getByLabelText('Value'), 'wolf');
    await user.click(screen.getByRole('button', { name: 'Clear value' }));

    expect(screen.getByRole('combobox', { name: 'Property' })).toHaveValue('Species name');
    expect(screen.getByRole('combobox', { name: 'Operator' })).toHaveValue('contains, case-insensitive');
    expect(screen.getByLabelText('Value')).toHaveValue('');
  });

  it(
    'groups filters by dragging one predicate onto another predicate',
    async () => {
      render(<ExpressionBuilder onApply={vi.fn()} />);

      expect(screen.queryByRole('button', { name: 'Group' })).not.toBeInTheDocument();

      await addPropertyFilter('Species name');
      await addPropertyFilter('Elevation');

      const tokens = screen.getAllByTestId('expression-filter-token');
      fireEvent.dragStart(tokens[1]);
      fireEvent.dragOver(tokens[0]);

      expect(tokens[0]).toHaveAttribute('data-drop-active', 'true');

      fireEvent.drop(tokens[0]);

      expect(screen.getByRole('button', { name: /apply/i })).toBeEnabled();
      expect(screen.getByRole('combobox', { name: /group match mode/i })).toBeVisible();
      expect(screen.queryByPlaceholderText('Search properties to add to this group...')).not.toBeInTheDocument();
    },
    expressionBuilderInteractionTimeout
  );

  it(
    'highlights the group that will receive a dragged predicate',
    async () => {
      render(<ExpressionBuilder onApply={vi.fn()} />);

      await addPropertyFilter('Species name');
      await addPropertyFilter('Elevation');

      const initialTokens = screen.getAllByTestId('expression-filter-token');
      fireEvent.dragStart(initialTokens[1]);
      fireEvent.drop(initialTokens[0]);

      await addPropertyFilter('Species name');

      const group = screen.getByTestId('expression-group-token');
      const tokens = screen.getAllByTestId('expression-filter-token');
      const rootToken = tokens[tokens.length - 1];

      expect(group).toHaveAttribute('data-drop-active', 'false');

      fireEvent.dragStart(rootToken);
      fireEvent.dragOver(group);

      expect(group).toHaveAttribute('data-drop-active', 'true');

      fireEvent.drop(group);

      expect(group).toHaveAttribute('data-drop-active', 'false');
      expect(group.querySelectorAll('[data-testid="expression-filter-token"]')).toHaveLength(3);
    },
    expressionBuilderInteractionTimeout
  );

  it(
    'moves a top-level group into another group by dragging the group handle',
    async () => {
      render(<ExpressionBuilder onApply={vi.fn()} />);

      await addPropertyFilter('Species name');
      await addPropertyFilter('Elevation');

      let tokens = screen.getAllByTestId('expression-filter-token');
      fireEvent.dragStart(tokens[1]);
      fireEvent.drop(tokens[0]);

      await addPropertyFilter('Species name');
      await addPropertyFilter('Elevation');

      tokens = screen.getAllByTestId('expression-filter-token');
      fireEvent.dragStart(tokens[tokens.length - 1]);
      fireEvent.drop(tokens[tokens.length - 2]);

      let groups = screen.getAllByTestId('expression-group-token');
      expect(groups).toHaveLength(2);

      const groupHandles = screen.getAllByLabelText('Drag group');
      fireEvent.dragStart(groupHandles[0]);
      fireEvent.dragOver(groups[1]);

      expect(groups[1]).toHaveAttribute('data-drop-active', 'true');

      fireEvent.drop(groups[1]);

      groups = screen.getAllByTestId('expression-group-token');
      expect(groups).toHaveLength(2);
      expect(groups.some((group) => group.querySelector('[data-testid="expression-group-token"]'))).toBe(true);
    },
    expressionBuilderInteractionTimeout
  );

  it('moves a grouped predicate out to the root surface when dropped outside a group', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await addPropertyFilter('Species name');
    await addPropertyFilter('Elevation');

    const initialTokens = screen.getAllByTestId('expression-filter-token');
    fireEvent.dragStart(initialTokens[1]);
    fireEvent.drop(initialTokens[0]);

    const surface = screen.getByTestId('expression-input-surface');
    const clauseStack = screen.getByTestId('expression-clause-stack');
    const group = screen.getByTestId('expression-group-token');
    const groupedToken = group.querySelector('[data-testid="expression-filter-token"]');

    expect(groupedToken).not.toBeNull();
    expect(group.querySelectorAll('[data-testid="expression-filter-token"]')).toHaveLength(2);

    fireEvent.dragStart(groupedToken as Element);
    fireEvent.dragOver(surface);

    expect(surface).toBeVisible();
    expect(screen.getByTestId('expression-builder')).toHaveAttribute('data-root-drop-active', 'true');
    expect(clauseStack).toHaveAttribute('data-drop-active', 'true');
    expect(clauseStack).not.toContainElement(screen.getByRole('button', { name: /add filter/i }));

    fireEvent.drop(surface);

    expect(screen.getByTestId('expression-group-token')).toBeVisible();
    expect(screen.getAllByTestId('expression-filter-token')).toHaveLength(2);
  });

  it('moves a grouped predicate to the root when dropped anywhere in the builder popper', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await addPropertyFilter('Species name');
    await addPropertyFilter('Elevation');

    const initialTokens = screen.getAllByTestId('expression-filter-token');
    fireEvent.dragStart(initialTokens[1]);
    fireEvent.drop(initialTokens[0]);

    const builder = screen.getByTestId('expression-builder');
    const clauseStack = screen.getByTestId('expression-clause-stack');
    const group = screen.getByTestId('expression-group-token');
    const groupedToken = group.querySelector('[data-testid="expression-filter-token"]');

    expect(groupedToken).not.toBeNull();

    fireEvent.dragStart(groupedToken as Element);
    fireEvent.dragOver(builder);

    expect(builder).toHaveAttribute('data-root-drop-active', 'true');
    expect(clauseStack).toHaveAttribute('data-drop-active', 'true');

    fireEvent.drop(builder);

    expect(screen.getByTestId('expression-group-token')).toBeVisible();
    expect(screen.getAllByTestId('expression-filter-token')).toHaveLength(2);
  });

  it(
    'moves a nested group to the root when dropped anywhere in the builder popper',
    async () => {
      render(<ExpressionBuilder onApply={vi.fn()} />);

      await addPropertyFilter('Species name');
      await addPropertyFilter('Elevation');

      let tokens = screen.getAllByTestId('expression-filter-token');
      fireEvent.dragStart(tokens[1]);
      fireEvent.drop(tokens[0]);

      await addPropertyFilter('Species name');
      await addPropertyFilter('Elevation');

      tokens = screen.getAllByTestId('expression-filter-token');
      fireEvent.dragStart(tokens[tokens.length - 1]);
      fireEvent.drop(tokens[tokens.length - 2]);

      let groups = screen.getAllByTestId('expression-group-token');
      const groupHandles = screen.getAllByLabelText('Drag group');

      fireEvent.dragStart(groupHandles[0]);
      fireEvent.drop(groups[1]);

      groups = screen.getAllByTestId('expression-group-token');
      expect(groups.some((group) => group.querySelector('[data-testid="expression-group-token"]'))).toBe(true);

      const builder = screen.getByTestId('expression-builder');
      const clauseStack = screen.getByTestId('expression-clause-stack');
      fireEvent.dragStart(screen.getAllByLabelText('Drag group')[1]);
      fireEvent.dragOver(builder);

      expect(builder).toHaveAttribute('data-root-drop-active', 'true');
      expect(clauseStack).toHaveAttribute('data-drop-active', 'true');

      fireEvent.drop(builder);

      groups = screen.getAllByTestId('expression-group-token');
      expect(groups).toHaveLength(2);
      expect(groups.some((group) => group.querySelector('[data-testid="expression-group-token"]'))).toBe(false);
    },
    expressionBuilderInteractionTimeout
  );

  it('keeps a group when removing a predicate leaves that group with one child', async () => {
    render(<ExpressionBuilder onApply={vi.fn()} />);

    await addPropertyFilter('Species name');
    await addPropertyFilter('Elevation');

    const initialTokens = screen.getAllByTestId('expression-filter-token');
    fireEvent.dragStart(initialTokens[1]);
    fireEvent.drop(initialTokens[0]);

    const group = screen.getByTestId('expression-group-token');
    const removeFilterButton = group.querySelector('[aria-label="Remove filter"]');
    expect(removeFilterButton).not.toBeNull();
    await user.click(removeFilterButton as Element);

    expect(screen.getByTestId('expression-group-token')).toBeVisible();
    expect(screen.getAllByTestId('expression-filter-token')).toHaveLength(1);
  });
});
