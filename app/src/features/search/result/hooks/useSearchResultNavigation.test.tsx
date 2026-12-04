import { renderHook } from 'test-helpers/test-utils';
import { useSearchResultNavigation } from './useSearchResultNavigation';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  search: ''
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('react-router');
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
    useLocation: () => ({ search: mocks.search })
  };
});

describe('useSearchResultNavigation', () => {
  beforeEach(() => {
    mocks.navigate.mockReset();
    mocks.search = '';
  });

  describe('handleResultClick', () => {
    it('carries the originating search to the feature detail page', () => {
      const { result } = renderHook(() => useSearchResultNavigation([], '?expr=AbC&cursor=XyZ&feature_type=survey'));

      result.current.handleResultClick({ submission_feature_id: 42 });

      expect(mocks.navigate).toHaveBeenCalledWith('/feature/42?expr=AbC&cursor=XyZ&feature_type=survey');
    });

    it('navigates without a query string when none is active', () => {
      const { result } = renderHook(() => useSearchResultNavigation([], ''));

      result.current.handleResultClick({ submission_feature_id: 42 });

      expect(mocks.navigate).toHaveBeenCalledWith('/feature/42');
    });
  });
});
