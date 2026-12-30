import { QUERY_KEY_ROOT } from 'constants/query-keys';

/**
 * Key prefix of every contributor query the Portal makes.
 *
 * @returns The contributor key prefix.
 */
const all = () => [QUERY_KEY_ROOT.CONTRIBUTOR] as const;

/**
 * Key of the contributors the signed-in user is a member of.
 *
 * @returns The user's contributors key.
 */
const mine = () => [...all(), 'mine'] as const;

/**
 * Key of the members of one contributor who can be named as submitters.
 *
 * @param {string} clientId The contributor's client id.
 * @returns The contributor submitters key.
 */
const submitters = (clientId: string) => [...all(), 'submitters', clientId] as const;

/**
 * Query keys for the contributor reads of the Portal, ordered from broad to narrow so that each prefix names the set of
 * queries a change invalidates. The administrative contributor pages keep their keys under
 * `['administration', 'contributors']`.
 */
export const contributorQueryKeys = { all, mine, submitters };
