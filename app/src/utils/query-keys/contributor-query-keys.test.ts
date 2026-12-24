import { contributorQueryKeys } from './contributor-query-keys';

describe('contributorQueryKeys', () => {
  it('nests each key under the contributor root', () => {
    expect(contributorQueryKeys.all()).toEqual(['contributor']);
    expect(contributorQueryKeys.mine()).toEqual(['contributor', 'mine']);
    expect(contributorQueryKeys.submitters('SIMS')).toEqual(['contributor', 'submitters', 'SIMS']);
  });
});
