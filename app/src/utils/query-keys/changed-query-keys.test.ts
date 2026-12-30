import { createTestQueryClient } from 'test-helpers/query-client';
import { refreshChangedQueries } from 'utils/query-client';
import { changedQueryKeys } from './changed-query-keys';
import { downloadQueryKeys } from './download-query-keys';
import { searchQueryKeys } from './search-query-keys';
import { seriesQueryKeys } from './series-query-keys';
import { submissionQueryKeys } from './submission-query-keys';
import { tagQueryKeys } from './tag-query-keys';
import { teamQueryKeys } from './team-query-keys';
import { ticketQueryKeys } from './ticket-query-keys';
import { userQueryKeys } from './user-query-keys';

describe('changedQueryKeys', () => {
  it.each([
    ['team membership', changedQueryKeys.teamMembership],
    ['team', changedQueryKeys.team],
    ['team assignment', changedQueryKeys.teamPolicy],
    ['policy', changedQueryKeys.policy],
    ['policy detail', changedQueryKeys.policyListings],
    ['user roles', changedQueryKeys.systemUser],
    ['security rule', changedQueryKeys.securityRule]
  ] as const)(
    'discards permission-sensitive reads after a %s change without dropping search metadata',
    async (_label, keys) => {
      const client = createTestQueryClient();
      const reads = [
        searchQueryKeys.featureCount('observation', undefined, null),
        searchQueryKeys.featureResults('observation', undefined, null, { limit: 10 }),
        submissionQueryKeys.featureDetail(2),
        submissionQueryKeys.featureProperties(2, { page: 1, limit: 10 }),
        downloadQueryKeys.detail('download'),
        ticketQueryKeys.detail('user', 'ticket'),
        seriesQueryKeys.userList({ page: 1, limit: 10 }),
        seriesQueryKeys.userDetail(3)
      ];
      for (const key of reads) {
        client.setQueryData(key, 'old access');
      }
      const metadata = searchQueryKeys.propertyOptions('', []);
      client.setQueryData(metadata, 'property definitions');

      await refreshChangedQueries(client, keys());

      for (const key of reads) {
        expect(client.getQueryData(key)).toBeUndefined();
      }
      expect(client.getQueryData(metadata)).toBe('property definitions');
      client.clear();
    }
  );

  it('refreshes the teams tables and every access-scoped read, series included, after a team membership change', () => {
    expect(changedQueryKeys.teamMembership()).toEqual([
      teamQueryKeys.lists(),
      searchQueryKeys.features(),
      ['submission'],
      ['download'],
      ticketQueryKeys.all('user'),
      ['series']
    ]);
  });

  it("refreshes the administrative contributor pages, the Portal's contributor reads, series and submissions after a contributor change", () => {
    expect(changedQueryKeys.contributor()).toEqual([
      ['administration', 'contributors'],
      ['contributor'],
      ['series'],
      ['submission']
    ]);
  });

  it('refreshes the user reads, the contributor reads and the access-scoped reads after a user change', () => {
    expect(changedQueryKeys.systemUser()).toEqual([
      userQueryKeys.lists(),
      userQueryKeys.availableAll(),
      userQueryKeys.selfAll(),
      ['contributor'],
      searchQueryKeys.features(),
      ['submission'],
      ['download'],
      ticketQueryKeys.all('user'),
      ['series']
    ]);
  });

  it('discards keyword summaries as well as feature searches after upload approval', async () => {
    const client = createTestQueryClient();
    const reads = [
      searchQueryKeys.keywordSummary('bear'),
      searchQueryKeys.keywordSummary(''),
      searchQueryKeys.featureCount('observation', undefined, null)
    ];
    for (const key of reads) {
      client.setQueryData(key, 'before publication');
    }
    await refreshChangedQueries(client, changedQueryKeys.uploadDecision('ticket'));
    for (const key of reads) {
      expect(client.getQueryData(key)).toBeUndefined();
    }
    client.clear();
  });

  it('refreshes the ticket, submissions, searches and series after an upload decision', () => {
    expect(changedQueryKeys.uploadDecision('ticket')).toEqual([
      ticketQueryKeys.detail('admin', 'ticket'),
      ticketQueryKeys.detail('user', 'ticket'),
      ['submission'],
      searchQueryKeys.features(),
      searchQueryKeys.keyword(),
      ['series']
    ]);
  });

  it('refreshes the submission, features, feature searches and series after its security changes', () => {
    expect(changedQueryKeys.submissionSecurity(5)).toEqual([
      submissionQueryKeys.submission(5),
      submissionQueryKeys.allFeatures(),
      searchQueryKeys.features(),
      ['series']
    ]);
  });

  it('discards a public series page and the searches limited to the series after an upload decision', async () => {
    const client = createTestQueryClient();
    const reads = [
      seriesQueryKeys.publicDetail(7),
      searchQueryKeys.featureCount('survey', undefined, null, 7),
      searchQueryKeys.featureResults('survey', undefined, null, { limit: 10 }, 7)
    ];
    for (const key of reads) {
      client.setQueryData(key, 'before publication');
    }

    await refreshChangedQueries(client, changedQueryKeys.uploadDecision('ticket'));

    expect(reads.map((key) => client.getQueryData(key))).toEqual([undefined, undefined, undefined]);
    client.clear();
  });

  it("refreshes only the changed tag's rules after a rule is created or enabled, and ticket tags after an edit or delete", async () => {
    const client = createTestQueryClient();
    const page = { page: 1, limit: 10 };
    const changedRules = tagQueryKeys.ruleList('tag-1', page);
    const changedRule = tagQueryKeys.ruleDetail('tag-1', 'rule-1');
    const otherRules = tagQueryKeys.ruleList('tag-2', page);
    const ticketTags = ticketQueryKeys.tags('ticket-1');
    const reads = [changedRules, changedRule, otherRules, ticketTags];
    const seed = () => reads.forEach((key) => client.setQueryData(key, 'old'));

    seed();
    await refreshChangedQueries(client, changedQueryKeys.tagRule('tag-1'));

    expect(client.getQueryData(changedRules)).toBeUndefined();
    expect(client.getQueryData(changedRule)).toBeUndefined();
    expect(client.getQueryData(otherRules)).toBe('old');
    expect(client.getQueryData(ticketTags)).toBe('old');

    seed();
    await refreshChangedQueries(client, changedQueryKeys.tagRuleApplied('tag-1'));

    expect(client.getQueryData(changedRules)).toBeUndefined();
    expect(client.getQueryData(otherRules)).toBe('old');
    expect(client.getQueryData(ticketTags)).toBeUndefined();
    client.clear();
  });

  it('refreshes every series query and the teams lists after a series is created, and leaves other resources alone', async () => {
    expect(changedQueryKeys.series()).toEqual([['series'], ['team', 'list']]);

    const client = createTestQueryClient();
    const page = { keyword: '', page: 1, limit: 10 };
    const rootList = seriesQueryKeys.adminList(null, page);
    const subseriesList = seriesQueryKeys.adminList(7, page);
    const submissionList = submissionQueryKeys.adminLists();
    for (const key of [rootList, subseriesList, submissionList]) {
      client.setQueryData(key, 'old');
    }

    await refreshChangedQueries(client, changedQueryKeys.series());

    expect([rootList, subseriesList, submissionList].map((key) => client.getQueryData(key))).toEqual([
      undefined,
      undefined,
      'old'
    ]);
    client.clear();
  });

  it('refreshes every series query, feature search and public feature detail after a submission is filed in, moved between or taken out of a series', async () => {
    expect(changedQueryKeys.seriesSubmission()).toEqual([
      ['series'],
      searchQueryKeys.features(),
      submissionQueryKeys.allFeatures()
    ]);

    const client = createTestQueryClient();
    const page = { page: 1, limit: 10 };
    const changedKeys = [
      seriesQueryKeys.adminDetail(3),
      seriesQueryKeys.adminList(3, page),
      seriesQueryKeys.adminSubmissions(3, page),
      seriesQueryKeys.assignableSubmissions(3, 'moose'),
      seriesQueryKeys.submissionSeries(12),
      seriesQueryKeys.publicDetail(3),
      searchQueryKeys.featureCount('survey', undefined, null, 3)
    ];
    const submissionKey = submissionQueryKeys.record(12);
    for (const key of [...changedKeys, submissionKey]) {
      client.setQueryData(key, 'old');
    }

    await refreshChangedQueries(client, changedQueryKeys.seriesSubmission());

    expect(changedKeys.map((key) => client.getQueryData(key))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    ]);
    expect(client.getQueryData(submissionKey)).toBe('old');
    client.clear();
  });

  it("discards the public feature details and keeps the team's copy after a submission changes series", async () => {
    const client = createTestQueryClient();
    const publicDetail = submissionQueryKeys.featureDetail(2);
    const teamDetail = submissionQueryKeys.submissionFeatureDetail(1, 2);
    client.setQueryData(publicDetail, 'old series path');
    client.setQueryData(teamDetail, 'no series path');

    await refreshChangedQueries(client, changedQueryKeys.seriesSubmission());

    expect(client.getQueryData(publicDetail)).toBeUndefined();
    expect(client.getQueryData(teamDetail)).toBe('no series path');
    client.clear();
  });

  it('refreshes the submission, series and ticket lists after a submission is created', async () => {
    expect(changedQueryKeys.submissionCreated()).toEqual([
      ['submission'],
      ['series'],
      ['ticket', 'admin', 'list'],
      ['ticket', 'user', 'list']
    ]);

    const client = createTestQueryClient();
    const page = { page: 1, limit: 10 };
    const seriesKeys = [
      seriesQueryKeys.adminList(null, page),
      seriesQueryKeys.adminSubmissions(3, page),
      seriesQueryKeys.assignableSubmissions(3, '')
    ];
    for (const key of seriesKeys) {
      client.setQueryData(key, 'old');
    }

    await refreshChangedQueries(client, changedQueryKeys.submissionCreated());

    expect(seriesKeys.map((key) => client.getQueryData(key))).toEqual([undefined, undefined, undefined]);
    client.clear();
  });
});
