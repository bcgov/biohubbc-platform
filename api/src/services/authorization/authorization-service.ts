import { SYSTEM_ROLE } from '../../constants/roles';
import { IDBConnection } from '../../database/db';
import { SystemUserExtended, isSystemUserInactive } from '../../models/system-user';
import { getUserGuid } from '../../utils/keycloak-utils';
import { ContributorService } from '../contributor-service';
import { DBService } from '../db-service';
import { DownloadService } from '../download/download-service';
import { UploadService } from '../upload/upload-service';
import { UserService } from '../user-service';
import { TeamAuthorizationService } from './team-authorization-service';

export enum AuthorizeOperator {
  AND = 'and',
  OR = 'or'
}

/**
 * Authorization rule that checks if a user's system role matches at least one of the required system roles.
 *
 * @export
 * @interface AuthorizeBySystemRoles
 */
export interface AuthorizeBySystemRoles {
  validSystemRoles: SYSTEM_ROLE[];
  discriminator: 'SystemRole';
}

/**
 * Authorization rule that checks if a user is a known and active user of the system.
 *
 * @export
 * @interface AuthorizeBySystemUser
 */
export interface AuthorizeBySystemUser {
  discriminator: 'SystemUser';
}

/**
 * Authorization rule that checks UUID access for an unclaimed download or linked-team access for a claimed download.
 */
export interface AuthorizeByDownload {
  discriminator: 'Download';
  downloadId: string;
}

/** Authorization rule for upload completion by its creator with owning-contributor access. */
export interface AuthorizeByUpload {
  discriminator: 'Upload';
  uploadId: string;
}

/**
 * Team-scoped entity reference used by Team authorization checks.
 *
 * @export
 */
export type TeamAuthorizationEntity =
  | {
      entity: 'ticket';
      ticketId: string;
    }
  | {
      entity: 'data_request';
      dataRequestId: string;
    }
  | {
      entity: 'submission_upload';
      submissionUploadId: string;
    }
  | {
      entity: 'submission';
      submissionId: number;
    }
  | {
      entity: 'submission';
      submissionUuid: string;
    };

export type AuthorizeByTeam = TeamAuthorizationEntity & {
  discriminator: 'Team';
};

/**
 * Authorization rule that checks policy/security-scope access to a submission feature.
 *
 * Unlike `Team` (a pure team-membership check), feature access is granted when the feature is open
 * or when the user has access through the feature's security policy. Anonymous requests are allowed
 * to reach this check (they can still read unsecured features).
 *
 * @export
 * @interface AuthorizeByPolicy
 */
export interface AuthorizeByPolicy {
  discriminator: 'Policy';
  submissionFeatureId: number;
}

/**
 * Authorization rule that requires active membership in the contributor identified by clientId.
 *
 * @export
 * @interface AuthorizeByContributor
 */
export interface AuthorizeByContributor {
  discriminator: 'Contributor';
  clientId: string;
}

/**
 * Authorization rule that requires the feature to belong to the submission and one of the caller's teams to hold a
 * policy grant whose URN matches the feature, at any lifecycle stage.
 *
 * Unlike `Policy`, it does not read `submission_feature_closure`, so it also authorizes unreviewed and superseded
 * features, and it never admits anonymous callers. It serves the submission's own feature routes, after a rule
 * that the caller can read the submission.
 *
 * @export
 * @interface AuthorizeBySubmissionFeatureGrant
 */
export interface AuthorizeBySubmissionFeatureGrant {
  discriminator: 'SubmissionFeatureGrant';
  submissionId: number;
  submissionFeatureId: number;
}

export type AuthorizeRule =
  | AuthorizeBySystemRoles
  | AuthorizeBySystemUser
  | AuthorizeByDownload
  | AuthorizeByUpload
  | AuthorizeByContributor
  | AuthorizeByTeam
  | AuthorizeByPolicy
  | AuthorizeBySubmissionFeatureGrant;

export type AuthorizeConfigOr = {
  [AuthorizeOperator.AND]?: never;
  [AuthorizeOperator.OR]: AuthorizeRule[];
};

export type AuthorizeConfigAnd = {
  [AuthorizeOperator.AND]: AuthorizeRule[];
  [AuthorizeOperator.OR]?: never;
};

export type AuthorizationScheme = AuthorizeConfigAnd | AuthorizeConfigOr;

export class AuthorizationService extends DBService {
  _contributorService: ContributorService;
  _uploadService: UploadService;
  _userService = new UserService(this.connection);
  _downloadService = new DownloadService(this.connection);
  _systemUser: SystemUserExtended | undefined = undefined;
  _keycloakToken: object | undefined = undefined;
  _contributorId: number | undefined = undefined;

  constructor(connection: IDBConnection, init?: { systemUser?: SystemUserExtended; keycloakToken?: object }) {
    super(connection);
    this._contributorService = new ContributorService(connection);
    this._uploadService = new UploadService(connection);

    this._systemUser = init?.systemUser;
    this._keycloakToken = init?.keycloakToken;
  }

  get systemUser(): SystemUserExtended | undefined {
    return this._systemUser;
  }

  get contributorId(): number | undefined {
    return this._contributorId;
  }

  /**
   * Execute the `authorizationScheme` against the current user, and return `true` if they have access, `false` otherwise.
   *
   * @param {AuthorizationScheme} authorizationScheme
   * @return {*}  {Promise<boolean>} `true` if the `authorizationScheme` indicates the user has access, `false` otherwise.
   */
  async executeAuthorizationScheme(authorizationScheme: AuthorizationScheme): Promise<boolean> {
    if (authorizationScheme.and) {
      return (await this.executeAuthorizeConfig(authorizationScheme.and)).every((item) => item);
    } else {
      return (await this.executeAuthorizeConfig(authorizationScheme.or)).some((item) => item);
    }
  }

  /**
   * Execute an array of `AuthorizeRule`, returning an array of boolean results.
   *
   * @param {AuthorizeRule[]} authorizeRules
   * @return {*}  {Promise<boolean[]>}
   */
  async executeAuthorizeConfig(authorizeRules: AuthorizeRule[]): Promise<boolean[]> {
    // Finish all work on the shared connection before the caller can roll back or release it.
    const results = await Promise.allSettled(
      authorizeRules.map(async (authorizeRule) => {
        switch (authorizeRule.discriminator) {
          case 'SystemRole':
            return this.authorizeBySystemRole(authorizeRule);
          case 'SystemUser':
            return this.authorizeBySystemUser();
          case 'Download':
            return this.authorizeByDownload(authorizeRule);
          case 'Upload':
            return this.authorizeByUpload(authorizeRule);
          case 'Contributor':
            return this.authorizeByContributor(authorizeRule);
          case 'Team':
            return this.authorizeByTeam(authorizeRule);
          case 'Policy':
            return this.authorizeByPolicy(authorizeRule);
          case 'SubmissionFeatureGrant':
            return this.authorizeBySubmissionFeatureGrant(authorizeRule);
        }
      })
    );

    return results.map((result) => {
      if (result.status === 'rejected') {
        throw result.reason;
      }
      return result.value;
    });
  }

  /**
   * Check if the user has the system administrator role.
   *
   * @return {*}  {boolean} `true` if the user is a system administrator, `false` otherwise.
   */
  async authorizeSystemAdministrator(): Promise<boolean> {
    const systemUserObject = await this.getCachedSystemUser();

    if (!systemUserObject) {
      // Cannot verify user roles (unknown or soft-deleted user)
      return false;
    }

    return systemUserObject.role_names.includes(SYSTEM_ROLE.SYSTEM_ADMIN);
  }

  /**
   * Check that the user has at least one of the valid system roles specified in `authorizeSystemRoles.validSystemRoles`.
   *
   * @param {AuthorizeBySystemRoles} authorizeSystemRoles
   * @return {*}  {boolean} `true` if the user has at least one valid system role role, or no valid system roles are
   * specified; `false` otherwise.
   */
  async authorizeBySystemRole(authorizeSystemRoles: AuthorizeBySystemRoles): Promise<boolean> {
    if (!authorizeSystemRoles) {
      // Cannot verify user roles
      return false;
    }

    const systemUserObject = await this.getCachedSystemUser();

    if (!systemUserObject) {
      // Cannot verify user roles (unknown or soft-deleted user)
      return false;
    }

    // Check if the user has at least 1 of the valid roles
    return AuthorizationService.hasAtLeastOneValidValue(
      authorizeSystemRoles.validSystemRoles,
      systemUserObject?.role_names
    );
  }

  /**
   * Check if the user is a valid system user.
   *
   * @returns {Promise<boolean>} Resolves with `true` if the user is a valid system user, otherwise `false`.
   */
  async authorizeBySystemUser(): Promise<boolean> {
    const user = await this.getCachedSystemUser();

    return !!user; // true if user exists, false otherwise
  }

  /**
   * Check whether the current request can access a download.
   *
   * Unclaimed downloads are accessible by UUID. Claimed downloads require the current user to
   * belong to a linked team. Anonymous requests are allowed to reach this check.
   *
   * @param {AuthorizeByDownload} authorizeRule
   * @returns {Promise<boolean>}
   */
  async authorizeByDownload(authorizeRule: AuthorizeByDownload): Promise<boolean> {
    if (!authorizeRule) {
      return false;
    }

    const user = await this.getCachedSystemUser();

    return this._downloadService.isUserAuthorizedForDownload(authorizeRule.downloadId, user?.system_user_id ?? null);
  }

  /**
   * Check whether the user is authorized to access a team-scoped entity.
   *
   * @param {AuthorizeByTeam} authorizeRule
   * @returns {Promise<boolean>}
   */
  async authorizeByTeam(authorizeRule: AuthorizeByTeam): Promise<boolean> {
    if (!authorizeRule) {
      return false;
    }

    const user = await this.getCachedSystemUser();
    if (!user) {
      return false;
    }

    const teamAuthorizationService = new TeamAuthorizationService(this.connection);
    return teamAuthorizationService.isUserAuthorizedForTeamEntity(user.system_user_id, authorizeRule);
  }

  /**
   * Check whether the current request is authorized to access a submission feature.
   *
   * Access is granted when the feature is open, or when the authenticated user has access through
   * the feature's security policy. Anonymous requests are permitted to reach this check (they can
   * still read unsecured features), so the (possibly `null`) system user id is passed through.
   *
   * @param {AuthorizeByPolicy} authorizeRule
   * @returns {Promise<boolean>}
   */
  async authorizeByPolicy(authorizeRule: AuthorizeByPolicy): Promise<boolean> {
    if (!authorizeRule) {
      return false;
    }

    const user = await this.getCachedSystemUser();

    const teamAuthorizationService = new TeamAuthorizationService(this.connection);

    return teamAuthorizationService.isSubmissionFeatureAccessibleToUser(
      user?.system_user_id ?? null,
      authorizeRule.submissionFeatureId
    );
  }

  /**
   * Check whether a feature belongs to a submission and one of the current user's teams holds a policy grant whose URN
   * matches the feature.
   *
   * @param {AuthorizeBySubmissionFeatureGrant} authorizeRule
   * @returns {Promise<boolean>} `true` if an authenticated user holds a matching grant.
   */
  async authorizeBySubmissionFeatureGrant(authorizeRule: AuthorizeBySubmissionFeatureGrant): Promise<boolean> {
    if (!authorizeRule) {
      return false;
    }

    const user = await this.getCachedSystemUser();
    if (!user) {
      return false;
    }

    const teamAuthorizationService = new TeamAuthorizationService(this.connection);

    return teamAuthorizationService.isSubmissionFeatureGrantedToUser(
      user.system_user_id,
      authorizeRule.submissionId,
      authorizeRule.submissionFeatureId
    );
  }

  /**
   * Private helper method to fetch and cache the system user object.
   *
   * Returns `null` for an unknown or soft-deleted (inactive) user, including a cached or constructor-injected one.
   *
   * @returns {Promise<SystemUserExtended | null>} Resolves with the system user object, or `null` if not found or
   * inactive.
   */
  async getCachedSystemUser(): Promise<SystemUserExtended | null> {
    if (this._systemUser) {
      if (isSystemUserInactive(this._systemUser)) {
        this._systemUser = undefined;
        return null;
      }

      return this._systemUser;
    }

    const user = await this.getSystemUserObject(); // fetch from DB or service
    if (user && isSystemUserInactive(user)) {
      this._systemUser = undefined;
      return null;
    }

    this._systemUser = user ?? undefined;
    return user;
  }

  /**
   * Authorize upload completion for its creator with owning-contributor access.
   *
   * @param {AuthorizeByUpload} authorizeRule Upload session being completed.
   * @returns {Promise<boolean>} Whether the creator has active contributor membership.
   * @throws {HTTP403} If the upload is unavailable or belongs to another creator, including for administrators.
   */
  async authorizeByUpload(authorizeRule: AuthorizeByUpload): Promise<boolean> {
    const user = await this.getCachedSystemUser();
    if (!user) {
      return false;
    }
    return this._uploadService.isUserAuthorizedForUploadCompletion(authorizeRule.uploadId, user.system_user_id);
  }

  /**
   * Check active membership in the specified contributor and retain its ID for submission attribution.
   *
   * @param {AuthorizeByContributor} authorizeRule Required contributor client ID.
   * @return {Promise<boolean>} Whether the authenticated caller has contributor access.
   * @throws If the contributor is invalid, unavailable, or unauthorized.
   * @memberof AuthorizationService
   */
  async authorizeByContributor(authorizeRule: AuthorizeByContributor): Promise<boolean> {
    if (!this._keycloakToken) {
      return false;
    }
    const user = await this.getCachedSystemUser();
    if (!user) {
      return false;
    }
    this._contributorId = await this._contributorService.resolveAuthorizedContributorId(
      authorizeRule.clientId,
      user.system_user_id
    );
    return true;
  }

  /**
   * Compares an array of incoming values against an array of valid values.
   *
   * @param {(string | string[])} validValues valid values to match against
   * @param {(string | string[])} incomingValues incoming values to check against the valid values
   * @return {*} {boolean} true if the incomingValues has at least 1 of the validValues or no valid values are
   * specified, false otherwise
   */
  static hasAtLeastOneValidValue = function (
    validValues: string | string[],
    incomingValues: string | string[]
  ): boolean {
    if (!validValues || !validValues.length) {
      return true;
    }

    if (!Array.isArray(validValues)) {
      validValues = [validValues];
    }

    if (!Array.isArray(incomingValues)) {
      incomingValues = [incomingValues];
    }

    for (const validRole of validValues) {
      if (incomingValues.includes(validRole)) {
        return true;
      }
    }

    return false;
  };

  async getSystemUserObject(): Promise<SystemUserExtended | null> {
    let systemUserWithRoles;

    try {
      systemUserWithRoles = await this.getSystemUserWithRoles();
    } catch {
      return null;
    }

    if (!systemUserWithRoles) {
      return null;
    }

    if (isSystemUserInactive(systemUserWithRoles)) {
      // Soft-deleted (revoked) users are treated as if they do not exist for all authorization rules
      return null;
    }

    return systemUserWithRoles;
  }

  /**
   * Finds a single user based on their keycloak token information.
   *
   * @return {*}  {(Promise<SystemUserExtended | null>)}
   */
  async getSystemUserWithRoles(): Promise<SystemUserExtended | null> {
    if (!this._keycloakToken) {
      return null;
    }

    const userGuid = getUserGuid(this._keycloakToken);

    if (!userGuid) {
      return null;
    }

    return this._userService.getUserByGuid(userGuid);
  }
}
