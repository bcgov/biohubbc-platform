import { DialogContextProvider } from 'contexts/dialogContext';
import { useApi } from 'hooks/useApi';
import { SearchFeatureResponse } from 'interfaces/useSearchApi.interface';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { createMockSearchFeature } from 'test-helpers/search-result-helpers';
import { fireEvent, render, screen, waitFor, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { SeriesFeaturesSection } from './SeriesFeaturesSection';

vi.mock('hooks/useApi', () => ({ useApi: vi.fn() }));

/** The feature types in an order that differs from the search page's, which lists telemetry before surveys. */
const codes = {
  feature_type_with_properties: [
    { feature_type: { name: 'animal', display_name: 'Animal' }, properties: [] },
    { feature_type: { name: 'survey', display_name: 'Survey' }, properties: [] },
    { feature_type: { name: 'telemetry', display_name: 'Telemetry' }, properties: [] }
  ]
};

const searchResponse: SearchFeatureResponse = {
  features: [{ ...createMockSearchFeature(501, 'telemetry', false), properties: { device: 'Collar 501' } }],
  properties: [
    {
      feature_property_id: 101,
      name: 'device',
      display_name: 'Device',
      description: null,
      type_name: 'string',
      calculated_value: false,
      allow_multiple: false
    }
  ],
  has_inaccessible_secured_features: true,
  pagination: {
    limit: 10,
    sort: 'relevancy_score',
    order: 'desc',
    next_cursor: 'NextPage',
    previous_cursor: null
  }
};

/**
 * Shows the current location.
 *
 * @returns {JSX.Element} The path and query string.
 */
const LocationProbe = () => {
  const { pathname, search } = useLocation();
  return <div data-testid="location">{`${pathname}${search}`}</div>;
};

/**
 * Renders the section of series 7 at a location, beside a stand-in for the feature page.
 *
 * @param {string} [initialPath] The location to start at.
 * @returns The RTL render result.
 */
const renderSection = (initialPath = '/series/7') =>
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/series/:seriesId" element={<SeriesFeaturesSection seriesId={7} />} />
        <Route path="/feature/:submissionFeatureId" element={<div>Feature page</div>} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
    { wrapper: DialogContextProvider }
  );

/**
 * Reads the name of the selected feature-type tab, once the tabs have loaded.
 *
 * @returns {Promise<string | null>} The selected tab's text.
 */
const findSelectedTab = async () => (await screen.findByRole('tab', { selected: true })).textContent;

describe('SeriesFeaturesSection', () => {
  const getAllCodeSets = vi.fn();
  const searchFeatures = vi.fn();
  const countFeatures = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getAllCodeSets.mockResolvedValue(codes);
    searchFeatures.mockResolvedValue(searchResponse);
    countFeatures.mockResolvedValue({ total: 1 });
    (useApi as Mock).mockReturnValue({ codes: { getAllCodeSets }, search: { searchFeatures, countFeatures } });
  });

  it("offers a tab for every active feature type in the search page's order, and selects the first", async () => {
    renderSection();

    expect((await screen.findAllByRole('tab')).map((tab) => tab.textContent)).toEqual([
      'Telemetry',
      'Surveys',
      'Animal'
    ]);
    expect(await findSelectedTab()).toBe('Telemetry');
  });

  it('lists and counts the features of the selected type within the series', async () => {
    renderSection();

    expect(await screen.findByText('Collar 501')).toBeVisible();
    expect(await screen.findByRole('heading', { level: 2, name: 'Features (1)' })).toBeVisible();
    expect(searchFeatures.mock.calls).toEqual([
      ['telemetry', null, expect.any(Object), { signal: expect.any(AbortSignal), seriesId: 7 }]
    ]);
    expect(countFeatures.mock.calls).toEqual([['telemetry', null, { signal: expect.any(AbortSignal), seriesId: 7 }]]);
  });

  it('selects the feature type named in the URL', async () => {
    renderSection('/series/7?feature_type=survey');

    expect(await findSelectedTab()).toBe('Surveys');
    await waitFor(() => expect(searchFeatures.mock.calls.map(([featureType]) => featureType)).toEqual(['survey']));
  });

  it('selects the first tab for a feature type the codes do not list', async () => {
    renderSection('/series/7?feature_type=unknown');

    expect(await findSelectedTab()).toBe('Telemetry');
    await waitFor(() => expect(searchFeatures.mock.calls.map(([featureType]) => featureType)).toEqual(['telemetry']));
  });

  it('keeps the selected tab in the URL with the sort, and returns to the first page when the tab changes', async () => {
    renderSection('/series/7?feature_type=telemetry&cursor=ABC&sort=create_date');

    fireEvent.click(await screen.findByRole('tab', { name: 'Surveys' }));

    expect(screen.getByTestId('location').textContent).toBe('/series/7?feature_type=survey&sort=create_date');
    expect(await findSelectedTab()).toBe('Surveys');
    await waitFor(() => expect(searchFeatures).toHaveBeenCalledTimes(2));
    expect(searchFeatures.mock.lastCall?.[0]).toBe('survey');
    expect(searchFeatures.mock.lastCall?.[2]).toEqual({ limit: 10, sort: 'create_date' });
  });

  it('pages within the selected tab', async () => {
    renderSection('/series/7?feature_type=telemetry');
    const next = screen.getByRole('button', { name: 'Go to next page' });
    await waitFor(() => expect(next).toBeEnabled());

    fireEvent.click(next);

    expect(screen.getByTestId('location').textContent).toBe('/series/7?feature_type=telemetry&cursor=NextPage');
    await waitFor(() => expect(searchFeatures.mock.lastCall?.[2]).toMatchObject({ cursor: 'NextPage' }));
  });

  it('sorts from the first page of the selected tab', async () => {
    renderSection('/series/7?feature_type=telemetry&cursor=ABC');
    await screen.findByText('Collar 501');

    fireEvent.click(screen.getByRole('button', { name: 'Date' }));

    expect(screen.getByTestId('location').textContent).toBe(
      '/series/7?feature_type=telemetry&sort=create_date&order=desc'
    );
    await waitFor(() =>
      expect(searchFeatures.mock.lastCall?.[2]).toEqual({ limit: 10, sort: 'create_date', order: 'desc' })
    );
  });

  it('opens a feature at its public page with no query string', async () => {
    renderSection('/series/7?feature_type=telemetry');

    fireEvent.click(await screen.findByText('Collar 501'));

    expect(screen.getByTestId('location').textContent).toBe('/feature/501');
  });

  it('offers sorting and paging of the table as its only controls', async () => {
    renderSection();
    await screen.findByText('Collar 501');

    const gridButtons = within(screen.getByRole('grid')).queryAllByRole('button');
    const controls = screen
      .getAllByRole('button')
      .filter((button) => !gridButtons.includes(button))
      .map((button) => button.getAttribute('aria-label') ?? button.textContent);

    expect(controls).toEqual(['Relevance', 'Date', 'Go to previous page', 'Go to next page']);
  });

  it('says so when the series has no features of the selected type', async () => {
    searchFeatures.mockResolvedValue({ ...searchResponse, features: [] });
    countFeatures.mockResolvedValue({ total: 0 });
    renderSection();

    expect(await screen.findByText('No results found')).toBeVisible();
    expect(await screen.findByRole('heading', { level: 2, name: 'Features (0)' })).toBeVisible();
  });

  it('shows the table skeleton, without searching, while the feature types load', () => {
    getAllCodeSets.mockReturnValue(new Promise(() => undefined));
    const { container } = renderSection();

    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0);
    expect(searchFeatures).toHaveBeenCalledTimes(0);
    expect(countFeatures).toHaveBeenCalledTimes(0);
  });

  it('reports feature types that fail to load, and ends the table skeleton', async () => {
    getAllCodeSets.mockRejectedValue({ status: 500, message: 'Database unavailable' });
    const { container } = renderSection();

    expect(await screen.findByText('Failed to load feature types')).toBeVisible();
    expect(screen.getByText('Database unavailable')).toBeVisible();
    expect(screen.getByText('No results found')).toBeInTheDocument();
    expect(container.querySelectorAll('.MuiSkeleton-root')).toHaveLength(0);
  });
});
