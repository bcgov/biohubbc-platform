import { useApi } from 'hooks/useApi';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render, within } from 'test-helpers/test-utils';
import { Mock } from 'vitest';
import { SubmissionFeaturePage } from './SubmissionFeaturePage';

vi.mock('../../../../hooks/useApi');

const mockUseApi = useApi as Mock;

const mockGetSubmissionFeatureById = vi.fn();
const mockGetSubmissionFeatureProperties = vi.fn();

const mockFeature = {
  submission_feature_id: 10,
  uuid: 'feat-uuid-1',
  urn: 'urn:test:1',
  create_date: '2026-01-02T12:00:00.000Z',
  submission_id: 1,
  feature_type_id: 100,
  feature_type_name: 'observation',
  contributor_name: 'SIMS',
  source_id: null,
  successor_submission_feature_id: null,
  terminal_submission_feature_id: 10,
  data: { species_name: 'Wolf', count: '5' },
  secured: false,
  security_reasons: []
};

const mockSeriesPath = [
  { series_id: 1, name: 'Moose Monitoring' },
  { series_id: 2, name: '2025' },
  { series_id: 3, name: 'Winter' }
];

const renderPage = (initialPath = '/feature/10') =>
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/feature/:submissionFeatureId" element={<SubmissionFeaturePage />} />
        <Route path="/page-not-found" element={<div>Page Not Found</div>} />
      </Routes>
    </MemoryRouter>
  );

describe('SubmissionFeaturePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockUseApi.mockReturnValue({
      features: {
        getSubmissionFeatureById: mockGetSubmissionFeatureById,
        getSubmissionFeatureProperties: mockGetSubmissionFeatureProperties
      }
    });

    mockGetSubmissionFeatureById.mockResolvedValue({
      feature: mockFeature
    });

    mockGetSubmissionFeatureProperties.mockResolvedValue({
      properties: [
        { id: 'string:1', property: 'species name', value: 'Wolf' },
        { id: 'number:1', property: 'count', value: '5' },
        {
          id: 'taxon:1',
          property: 'focal species',
          value: { taxon_id: 180543, tsn: 180543, rank: 'Species', label: 'Ursus americanus' }
        }
      ],
      pagination: { total: 3, current_page: 1, last_page: 1, per_page: 10 }
    });
  });

  it('renders the indexed feature property rows', async () => {
    const { findByText } = renderPage();

    expect(await findByText('Properties')).toBeVisible();
    expect(await findByText('Wolf')).toBeVisible();
    expect(await findByText('5')).toBeVisible();
    expect(mockGetSubmissionFeatureById).toHaveBeenCalledWith(10, { signal: expect.any(AbortSignal) });
    expect(mockGetSubmissionFeatureProperties).toHaveBeenCalledWith(10, expect.any(Object), {
      signal: expect.any(AbortSignal)
    });
  });

  it('leads the breadcrumb from search to the feature without naming or linking its submission', async () => {
    const { findByRole } = renderPage('/feature/10?keywords=wolf');

    const breadcrumb = await findByRole('navigation', { name: 'breadcrumb' });
    expect(breadcrumb).toHaveTextContent('Search/Observation');
    expect(
      within(breadcrumb)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href'))
    ).toEqual(['/search/?keywords=wolf']);
  });

  it('returns to the originating search even when its feature type differs from the displayed feature', async () => {
    const { findByRole } = renderPage('/feature/10?expr=AbC&cursor=XyZ&feature_type=survey');

    const searchLink = await findByRole('link', { name: 'Search' });
    expect(searchLink).toHaveAttribute('href', '/search/survey?expr=AbC&cursor=XyZ');
  });

  it('leads the breadcrumb from search through each series of the path to the feature type', async () => {
    mockGetSubmissionFeatureById.mockResolvedValue({ feature: mockFeature, series_path: mockSeriesPath });

    const { findByRole } = renderPage('/feature/10?keywords=wolf');

    const breadcrumb = await findByRole('navigation', { name: 'breadcrumb' });
    expect(
      within(breadcrumb)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual(['Search', 'Moose Monitoring', '2025', 'Winter', 'Observation']);
    expect(
      within(breadcrumb)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')])
    ).toEqual([
      ['Search', '/search/?keywords=wolf'],
      ['Moose Monitoring', '/series/1'],
      ['2025', '/series/2'],
      ['Winter', '/series/3']
    ]);
  });

  it('returns to the originating search from a feature that has a series path', async () => {
    mockGetSubmissionFeatureById.mockResolvedValue({ feature: mockFeature, series_path: mockSeriesPath });

    const { findByRole, getByRole } = renderPage('/feature/10?expr=AbC&cursor=XyZ&feature_type=survey');

    expect(await findByRole('link', { name: 'Search' })).toHaveAttribute('href', '/search/survey?expr=AbC&cursor=XyZ');
    expect(getByRole('link', { name: 'Winter' })).toHaveAttribute('href', '/series/3');
  });

  it.each([
    ['null', null],
    ['empty', []]
  ])('keeps the search and feature type breadcrumb when the series path is %s', async (_label, seriesPath) => {
    mockGetSubmissionFeatureById.mockResolvedValue({ feature: mockFeature, series_path: seriesPath });

    const { findByRole } = renderPage('/feature/10?keywords=wolf');

    const breadcrumb = await findByRole('navigation', { name: 'breadcrumb' });
    expect(
      within(breadcrumb)
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual(['Search', 'Observation']);
    expect(
      within(breadcrumb)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href'))
    ).toEqual(['/search/?keywords=wolf']);
  });

  it('links a superseded feature to the public page of its current version', async () => {
    mockGetSubmissionFeatureById.mockResolvedValue({
      feature: { ...mockFeature, successor_submission_feature_id: 11, terminal_submission_feature_id: 12 }
    });

    const { findByRole } = renderPage('/feature/10?keywords=wolf');

    expect(await findByRole('link', { name: 'View the current version' })).toHaveAttribute(
      'href',
      '/feature/12?keywords=wolf'
    );
  });

  it('renders Details as the selected tab', async () => {
    const { findByRole } = renderPage();

    expect(await findByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
  });

  it('links taxon property values to the taxon page under the submission', async () => {
    const { findByRole } = renderPage('/feature/10?view=table');

    expect(await findByRole('link', { name: 'Ursus americanus' })).toHaveAttribute(
      'href',
      '/submission/1/taxon/180543?view=table'
    );
  });

  it('redirects to the not found page when a route param is not a record id', async () => {
    const { findByText } = renderPage('/feature/abc');

    expect(await findByText('Page Not Found')).toBeVisible();
    expect(mockGetSubmissionFeatureById).not.toHaveBeenCalled();
  });

  it('renders the no-data fallback when the API returns no feature', async () => {
    mockGetSubmissionFeatureById.mockResolvedValueOnce({ feature: undefined });

    const { findByText } = renderPage();

    expect(await findByText('No data available')).toBeVisible();
  });

  it('renders the feature skeleton while the feature is loading', async () => {
    mockGetSubmissionFeatureById.mockReturnValueOnce(new Promise(() => undefined));

    const { findByTestId } = renderPage();

    expect(await findByTestId('feature-skeleton')).toBeVisible();
  });

  it('shows a skeleton in place of the breadcrumbs while the feature is loading', async () => {
    mockGetSubmissionFeatureById.mockReturnValueOnce(new Promise(() => undefined));

    const { findByTestId, queryByRole } = renderPage();

    // The breadcrumb placeholder is the first skeleton of the page header.
    const skeleton = await findByTestId('feature-skeleton');
    expect(skeleton.querySelector('.MuiSkeleton-root')).toHaveStyle({ width: '220px', height: '24px' });
    expect(queryByRole('navigation', { name: 'breadcrumb' })).toBeNull();
  });

  it('renders Secured chip when feature is secured', async () => {
    mockGetSubmissionFeatureById.mockResolvedValue({
      feature: { ...mockFeature, secured: true }
    });

    const { findByText } = renderPage();

    expect(await findByText('Secured')).toBeVisible();
  });
});
