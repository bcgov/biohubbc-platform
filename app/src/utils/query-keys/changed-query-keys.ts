import { QUERY_KEY_ROOT } from 'constants/query-keys';
import { ITicketReference } from 'interfaces/useTicketsApi.interface';
import { contributorQueryKeys } from './contributor-query-keys';
import { searchQueryKeys } from './search-query-keys';
import { seriesQueryKeys } from './series-query-keys';
import { submissionQueryKeys } from './submission-query-keys';
import { teamPolicyQueryKeys } from './team-policy-query-keys';
import { teamQueryKeys } from './team-query-keys';
import { ticketQueryKeys } from './ticket-query-keys';
import { userQueryKeys } from './user-query-keys';
import { downloadQueryKeys } from './download-query-keys';
import { policyQueryKeys } from './policy-query-keys';
import { boardQueryKeys } from './board-query-keys';
import { tagQueryKeys } from './tag-query-keys';

/**
 * A ticket's detail through either scope's endpoints: what a change to its timeline, assignees, references or data
 * requests makes out of date. The lists show only its slug, subject, priority, status and created date.
 *
 * @param {string} ticketId The ticket that changed.
 * @returns The keys to refresh.
 */
const ticketDetail = (ticketId: string) => [
  ticketQueryKeys.detail('admin', ticketId),
  ticketQueryKeys.detail('user', ticketId)
];

/**
 * Every cached copy of a ticket: its detail, and the lists that show its status, subject and priority. A change to
 * any of those fields, or the ticket's removal, makes all of them out of date.
 *
 * @param {string} ticketId The ticket that changed.
 * @returns The keys to refresh.
 */
const ticket = (ticketId: string) => [
  ...ticketDetail(ticketId),
  ticketQueryKeys.lists('admin'),
  ticketQueryKeys.lists('user')
];

/**
 * The detail of both tickets a reference links, since each lists the reference.
 *
 * @param {Pick<ITicketReference, 'source_ticket_id' | 'target_ticket_id'>} reference The reference that changed.
 * @returns The keys to refresh.
 */
const ticketReference = (reference: Pick<ITicketReference, 'source_ticket_id' | 'target_ticket_id'>) => [
  ...ticketDetail(reference.source_ticket_id),
  ...ticketDetail(reference.target_ticket_id)
];

/**
 * The ticket lists, which a new ticket joins whether an administrator, a data request or a submission created it.
 *
 * @returns The keys to refresh.
 */
const ticketLists = () => [ticketQueryKeys.lists('admin'), ticketQueryKeys.lists('user')];

/**
 * Every ticket's detail. A ticket's timeline shows the current state of the data requests (policies) and upload
 * reviews it links to, so a change to one of those makes any ticket out of date.
 *
 * @returns The keys to refresh.
 */
const ticketDetails = () => [ticketQueryKeys.details('admin'), ticketQueryKeys.details('user')];

/**
 * Reads whose visibility or security state depends on the viewer's current roles and team access. Team membership also
 * decides which series the Portal lists and opens.
 *
 * @returns The permission-sensitive query prefixes to refresh after an access change.
 */
const access = () => [
  searchQueryKeys.features(),
  [QUERY_KEY_ROOT.SUBMISSION],
  [QUERY_KEY_ROOT.DOWNLOAD],
  ticketQueryKeys.all('user'),
  [QUERY_KEY_ROOT.SERIES]
];

/**
 * Policies, assignments and permission-sensitive reads affected by policy changes. A data request is a policy.
 *
 * @returns The keys to refresh.
 */
const policy = () => [[QUERY_KEY_ROOT.POLICY], teamPolicyQueryKeys.lists(), ...access()];

/**
 * The copies of a policy outside its own page: the policies and assignments tables, and the ticket timelines that show
 * the status of the data requests (policies) they link to, and permission-sensitive reads.
 *
 * @returns The keys to refresh.
 */
const policyListings = () => [policyQueryKeys.lists(), teamPolicyQueryKeys.lists(), ...ticketDetails(), ...access()];

/**
 * A ticket's data request: the ticket's detail, and the policy pages, since a data request is a policy.
 *
 * @param {string} ticketId The ticket the data request belongs to.
 * @returns The keys to refresh.
 */
const dataRequest = (ticketId: string) => [...ticketDetail(ticketId), ...policy()];

/**
 * Teams, assignments, policy teams and permission-sensitive reads affected by membership or team changes.
 *
 * @returns The keys to refresh.
 */
const team = () => [[QUERY_KEY_ROOT.TEAM], teamPolicyQueryKeys.lists(), [QUERY_KEY_ROOT.POLICY], ...access()];

/**
 * Team assignments, policy teams and reads affected by the access those assignments grant.
 *
 * @returns The keys to refresh.
 */
const teamPolicy = () => [teamPolicyQueryKeys.lists(), [QUERY_KEY_ROOT.POLICY], ...access()];

/**
 * Security categories, rules, review rules and reads whose visibility depends on active security rules.
 *
 * @returns The keys to refresh.
 */
const securityRule = () => [
  [QUERY_KEY_ROOT.SECURITY],
  [QUERY_KEY_ROOT.SUBMISSION_UPLOAD],
  [QUERY_KEY_ROOT.SUBMISSION_UPLOAD_REVIEW],
  ...access()
];

/**
 * A review's status, which ticket timelines and the administrative submission and upload lists show.
 *
 * @returns The keys to refresh.
 */
const reviewStatus = () => [...ticketDetails(), submissionQueryKeys.adminLists()];

/**
 * A decision on a submission upload, which changes the timeline of the ticket it belongs to, the submission everywhere
 * it is listed, what feature searches can find, and which series are public and which subseries a public series page
 * lists.
 *
 * @param {string} ticketId The ticket the upload belongs to.
 * @returns The keys to refresh.
 */
const uploadDecision = (ticketId: string) => [
  ...ticketDetail(ticketId),
  [QUERY_KEY_ROOT.SUBMISSION],
  searchQueryKeys.features(),
  searchQueryKeys.keyword(),
  seriesQueryKeys.all()
];

/**
 * A submission's features, whose security the rules applied in a review change. Securing or opening features can also
 * change whether the submission's series is public.
 *
 * @param {number} submissionId The submission reviewed.
 * @returns The keys to refresh.
 */
const submissionSecurity = (submissionId: number) => [
  submissionQueryKeys.submission(submissionId),
  submissionQueryKeys.allFeatures(),
  searchQueryKeys.features(),
  seriesQueryKeys.all()
];

/**
 * A new submission, which joins the submission lists and opens a ticket, and which may be filed in a series: the series
 * lists, which count each series' submissions, the submission list of its series, and the search for submissions to file.
 *
 * @returns The keys to refresh.
 */
const submissionCreated = () => [[QUERY_KEY_ROOT.SUBMISSION], seriesQueryKeys.all(), ...ticketLists()];

/**
 * The system users list, the user pickers that search it, the signed-in user's own record, whose roles decide which
 * pages they can open when the changed user is them, and the submitter options of the series dialog, which show each
 * member's name and leave out ended users.
 *
 * @returns The keys to refresh.
 */
const systemUser = () => [
  userQueryKeys.lists(),
  userQueryKeys.availableAll(),
  userQueryKeys.selfAll(),
  contributorQueryKeys.all(),
  ...access()
];

/**
 * A contributor or one of its memberships created, changed or ended: the administrative contributor pages, the
 * Portal's reads of the signed-in user's own contributors and of a contributor's members, and the series and submission
 * lists and pages, which show the client id of the contributor each series or submission belongs to.
 *
 * @returns The keys to refresh.
 */
const contributor = () => [
  ['administration', 'contributors'],
  contributorQueryKeys.all(),
  seriesQueryKeys.all(),
  [QUERY_KEY_ROOT.SUBMISSION]
];

/**
 * The teams tables, which show each team's member count, and reads whose visibility depends on membership.
 *
 * @returns The keys to refresh.
 */
const teamMembership = () => [teamQueryKeys.lists(), ...access()];

/**
 * The downloads lists, which a new download joins.
 *
 * @returns The keys to refresh.
 */
const download = () => [downloadQueryKeys.lists()];

/**
 * The places a new export is listed: the downloads lists, which show each download's exports, and its version's
 * exports table. The download and version records do not carry exports.
 *
 * @param {string} downloadId The download exported.
 * @param {string} downloadVersionId The version exported.
 * @returns The keys to refresh.
 */
const downloadExport = (downloadId: string, downloadVersionId: string) => [
  downloadQueryKeys.lists(),
  downloadQueryKeys.versionExportsAll(downloadId, downloadVersionId)
];

/**
 * A decision on a download version linked to a ticket (a data release), which changes the timeline of the ticket it
 * belongs to and everything cached for its download: the decision each version reports, and which versions its users
 * can reach.
 *
 * @param {string} ticketId The ticket the version is linked to.
 * @param {string} downloadId The version's download.
 * @returns The keys to refresh.
 */
const downloadVersionDecision = (ticketId: string, downloadId: string) => [
  ...ticketDetail(ticketId),
  downloadQueryKeys.download(downloadId)
];

/**
 * A ticket's tags, which the administrative ticket lists, boards included, show as chips.
 *
 * @returns The keys to refresh.
 */
const ticketTags = () => [ticketQueryKeys.lists('admin')];

/**
 * A ticket put on, moved on, or taken off a board: the administrative ticket lists, which include each board's
 * tickets.
 *
 * @returns The keys to refresh.
 */
const boardTicket = () => [ticketQueryKeys.lists('admin')];

/**
 * A tag's name, color or removal: the tag lists and pickers, every ticket's tags and tag history, and the
 * administrative ticket lists' chips.
 *
 * @returns The keys to refresh.
 */
const tag = () => [tagQueryKeys.all(), ticketQueryKeys.tagsAll(), ticketQueryKeys.lists('admin')];

/**
 * A tag rule's creation or enabled state: its tag's rule list and details. Rules do not apply to existing tickets, so
 * no ticket changes.
 *
 * @param {string} tagId The tag the rule applies.
 * @returns The keys to refresh.
 */
const tagRule = (tagId: string) => [tagQueryKeys.rules(tagId)];

/**
 * A tag rule's edit or removal, which changes the tags it applied: its tag's rule list and details, every ticket's
 * tags and tag history, which name the rule that applied a tag, and, because deleting a rule may remove the tags it
 * applied, the administrative ticket lists that show them.
 *
 * @param {string} tagId The tag the rule applies.
 * @returns The keys to refresh.
 */
const tagRuleApplied = (tagId: string) => [...tagRule(tagId), ticketQueryKeys.tagsAll(), ...ticketTags()];

/**
 * A board's details or removal: the board list and detail, and the board's ticket list.
 *
 * @returns The keys to refresh.
 */
const board = () => [boardQueryKeys.all(), ticketQueryKeys.lists('admin')];

/**
 * A tag linked to or unlinked from a board: the tag lists, which list a board's tags, and, because linking a tag puts
 * the tickets that have it on the board and unlinking it takes them off, the board's ticket list.
 *
 * @returns The keys to refresh.
 */
const boardTag = () => [tagQueryKeys.all(), ticketQueryKeys.lists('admin')];

/**
 * A board swimlane's creation, edit or removal: the board's detail and swimlane list, which list its lanes, and the
 * board's ticket list, which groups its tickets by lane.
 *
 * @param {string} boardId The lane's board.
 * @returns The keys to refresh.
 */
const boardSwimlane = (boardId: string) => [
  boardQueryKeys.detail(boardId),
  boardQueryKeys.swimlanesAll(boardId),
  ticketQueryKeys.lists('admin')
];

/**
 * A new series: any series list or picker can gain a row, and a list can show a new subseries count.
 *
 * The series comes with its own team, which joins the teams lists.
 *
 * @returns The keys to refresh.
 */
const series = () => [seriesQueryKeys.all(), teamQueryKeys.lists()];

/**
 * A submission filed in, moved between or taken out of a series: the series lists, which count each series'
 * submissions, the submission list of each series, the search for submissions to file, which shows the series each is
 * in, the series shown on the submission's own page, the public series pages, what a feature search limited to a
 * series finds, and the public feature details, which carry the series path of each feature's submission.
 *
 * @returns The keys to refresh.
 */
const seriesSubmission = () => [seriesQueryKeys.all(), searchQueryKeys.features(), submissionQueryKeys.allFeatures()];

/**
 * The cached queries each kind of change makes out of date, beyond the query the change is written to. Pass them to
 * `refreshChangedQueries`; this module is the one place that records which pages show which data.
 */
export const changedQueryKeys = {
  ticketDetail,
  ticket,
  ticketReference,
  ticketLists,
  ticketDetails,
  policy,
  policyListings,
  dataRequest,
  team,
  teamPolicy,
  securityRule,
  reviewStatus,
  uploadDecision,
  submissionSecurity,
  submissionCreated,
  systemUser,
  contributor,
  teamMembership,
  download,
  downloadExport,
  downloadVersionDecision,
  ticketTags,
  boardTicket,
  tag,
  tagRule,
  tagRuleApplied,
  board,
  boardTag,
  boardSwimlane,
  series,
  seriesSubmission
};
