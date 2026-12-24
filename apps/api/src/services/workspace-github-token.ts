/**
 * Mint a GitHub installation token for a workspace's repository.
 *
 * One operation for every caller that hands GitHub access to a workspace: the credential helper
 * (`POST /api/workspaces/:id/git-token`) and one `exec_with_secrets` job. It is two steps because
 * the credential helper may stop after the first, when it only needs proof of access.
 *
 * It takes plain ids and never a request or MCP type, so another SAM operation can call it. Every
 * mint re-checks the owner's current access to the exact repository. A refusal is an error with a
 * reason; there is no older or broader token to fall back to.
 */
import { eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { AppError, errors } from '../middleware/error';
import { assertRepositoryAccess } from '../routes/projects/_helpers';
import { IoTimeoutError } from './fetch-timeout';
import {
  getInstallationPermissions,
  getInstallationToken,
  getUserInstallationRepositories,
  GitHubInstallationTokenError,
} from './github-app';
import {
  GitHubCliPolicyError,
  readOnlyGitHubPermissions,
  resolveProfileGitHubTokenOptions,
} from './github-cli-policy';
import { getExternalInstallationId } from './github-installation-ids';
import { backfillProjectGithubRepoId } from './github-repo-id-backfill';
import { getGitHubUserAccessTokenForOwner } from './github-user-access-token';

type Db = ReturnType<typeof drizzle<typeof schema>>;

/** Why no token was issued, named by what someone has to do about it (rule 72). */
export type GitHubTokenRefusal =
  | 'not_github_repository'
  | 'app_not_installed'
  | 'owner_sign_in_required'
  | 'repository_access_revoked'
  | 'profile_policy_no_write'
  | 'profile_policy_invalid'
  | 'github_refused'
  | 'github_unavailable'
  | 'internal_error';

/** An AppError whose status and message are the credential helper's existing contract. */
class GitHubTokenRefusedError extends AppError {
  constructor(
    readonly refusal: GitHubTokenRefusal,
    base: AppError
  ) {
    super(base.statusCode, base.error, base.message);
  }
}

const refuse = (refusal: GitHubTokenRefusal, base: AppError) =>
  new GitHubTokenRefusedError(refusal, base);

const REFUSAL_BY_ERROR_CODE: Partial<Record<string, GitHubTokenRefusal>> = {
  GITHUB_APP_NOT_CONFIGURED: 'app_not_installed',
  // GitHub also sends rate limits as 403, which otherwise means no access.
  GITHUB_RATE_LIMITED: 'github_unavailable',
};

const isUnavailable = (status: number) => status === 429 || status >= 500;

/** Name the refusal for an error thrown by either step. */
export function gitHubTokenRefusal(err: unknown): GitHubTokenRefusal {
  if (err instanceof GitHubTokenRefusedError) return err.refusal;
  if (err instanceof IoTimeoutError) return 'github_unavailable';
  if (err instanceof GitHubInstallationTokenError) {
    if (err.status === 404) return 'app_not_installed';
    return isUnavailable(err.status) ? 'github_unavailable' : 'github_refused';
  }
  if (!(err instanceof AppError)) return 'internal_error';
  const byCode = REFUSAL_BY_ERROR_CODE[err.error];
  if (byCode) return byCode;
  if (err.statusCode === 401) return 'owner_sign_in_required';
  // The repository check answers 403 or 404 when the owner cannot see the repository.
  if (err.statusCode === 403 || err.statusCode === 404) return 'repository_access_revoked';
  return isUnavailable(err.statusCode) ? 'github_unavailable' : 'internal_error';
}

/** What a refusal log may say about its cause: never a message, which can quote GitHub's answer. */
export function gitHubTokenRefusalCause(err: unknown): Record<string, string | number> {
  if (err instanceof AppError) return { errorCode: err.error, status: err.statusCode };
  if (err instanceof GitHubInstallationTokenError)
    return { errorName: err.name, status: err.status };
  return { errorName: err instanceof Error ? err.name : typeof err };
}

export interface WorkspaceGitHubRepository {
  env: Env;
  db: Db;
  workspaceId: string;
  projectId: string | null;
  userId: string;
  /** `github_installations.id`, not GitHub's own id. */
  installationId: string | null;
  repository: string | null;
  githubRepoId: number | null;
}

export interface WorkspaceGitHubGrant extends WorkspaceGitHubRepository {
  repository: string;
  externalInstallationId: string;
  verifiedRepoId: number;
}

/** Prove that the workspace owner can still reach the repository through this installation. */
export async function authorizeWorkspaceGitHubRepository(
  input: WorkspaceGitHubRepository
): Promise<WorkspaceGitHubGrant> {
  const { env, db, workspaceId, projectId, userId, repository } = input;
  if (!input.installationId) {
    throw refuse('app_not_installed', errors.notFound('Workspace has no GitHub installation'));
  }
  if (!repository) {
    throw refuse(
      'not_github_repository',
      errors.forbidden('GitHub repository is not verified for this workspace')
    );
  }

  const [installation] = await db
    .select({
      installationId: schema.githubInstallations.installationId,
      externalInstallationId: schema.githubInstallations.externalInstallationId,
      userId: schema.githubInstallations.userId,
    })
    .from(schema.githubInstallations)
    .where(eq(schema.githubInstallations.id, input.installationId))
    .limit(1);
  if (!installation) {
    log.warn('workspace_git_token_installation_owner_mismatch', {
      workspaceId,
      projectId,
      installationRowId: input.installationId,
      expectedUserId: userId,
      action: 'rejected',
    });
    throw refuse('app_not_installed', errors.notFound('GitHub installation'));
  }
  if (installation.userId !== userId) {
    log.info('workspace_git_token_project_installation_shared', {
      workspaceId,
      projectId,
      installationRowId: input.installationId,
      workspaceUserId: userId,
      installationOwnerUserId: installation.userId,
      action: 'allowed_after_user_access_verification',
    });
  }

  const accessToken = await getGitHubUserAccessTokenForOwner(env, userId, 'workspace-git-token');
  if (!accessToken) {
    log.warn('workspace_git_token_user_access_missing', {
      workspaceId,
      projectId,
      userId,
      action: 'rejected',
    });
    throw refuse('owner_sign_in_required', errors.forbidden('GitHub user token unavailable'));
  }

  // Every git and gh credential exchange lands here, so pass env to use the
  // pagination hint (GITHUB_REPO_ACCESS_CACHE_TTL_SECONDS). Every exchange
  // still verifies current user access against GitHub; hints never grant access.
  const externalInstallationId = getExternalInstallationId(installation);
  const verifiedRepo = await assertRepositoryAccess(
    accessToken,
    externalInstallationId,
    repository,
    userId,
    'project-access',
    env
  );
  if (input.githubRepoId !== null && verifiedRepo.id !== input.githubRepoId) {
    log.warn('workspace_git_token_repo_id_drift', {
      workspaceId,
      projectId,
      userId,
      expectedRepoId: input.githubRepoId,
      verifiedRepoId: verifiedRepo.id,
      action: 'rejected',
    });
    throw refuse(
      'repository_access_revoked',
      errors.forbidden('GitHub repository access has changed; repository ID no longer matches')
    );
  }
  return { ...input, repository, externalInstallationId, verifiedRepoId: verifiedRepo.id };
}

/**
 * Resolve numeric repository IDs for a project's additional Repository Access
 * entries, re-verifying user∩app access at the token-mint boundary. Stored rows
 * whose access has been revoked (or whose installation no longer exposes them)
 * are dropped from the scope — an unselected/inaccessible repo simply never makes
 * it into the minted token's `repository_ids`, so it fails clearly downstream.
 * Failure to fetch the accessible set returns the empty set rather than throwing,
 * so the primary-repo token still mints (additional repos degrade, never break
 * the primary clone).
 */
async function resolveAdditionalRepositoryIds(input: {
  env: Env;
  db: Db;
  workspaceId: string;
  projectId: string;
  userId: string;
  externalInstallationId: string;
}): Promise<number[]> {
  const rows = await input.db
    .select({
      repository: schema.projectGithubRepositories.repository,
      githubRepoId: schema.projectGithubRepositories.githubRepoId,
    })
    .from(schema.projectGithubRepositories)
    .where(eq(schema.projectGithubRepositories.projectId, input.projectId));
  if (rows.length === 0) {
    return [];
  }

  const accessToken = await getGitHubUserAccessTokenForOwner(
    input.env,
    input.userId,
    'workspace-git-token'
  );
  if (!accessToken) {
    log.warn('workspace_git_token_additional_repos_user_access_missing', {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      userId: input.userId,
      action: 'additional_repos_skipped',
    });
    return [];
  }

  let accessibleById: Map<string, number>;
  try {
    const repositories = await getUserInstallationRepositories(
      accessToken,
      input.externalInstallationId,
      {
        flow: 'project-access',
        userId: input.userId,
        installationId: input.externalInstallationId,
      }
    );
    accessibleById = new Map(repositories.map((r) => [r.fullName.toLowerCase(), r.id]));
  } catch (err) {
    log.warn('workspace_git_token_additional_repos_unavailable', {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      userId: input.userId,
      error: err instanceof Error ? err.message : String(err),
      action: 'additional_repos_skipped',
    });
    return [];
  }

  const ids: number[] = [];
  for (const row of rows) {
    const accessibleId = accessibleById.get(row.repository.toLowerCase());
    if (accessibleId === undefined) {
      log.warn('workspace_git_token_additional_repo_access_revoked', {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        userId: input.userId,
        repository: row.repository,
        action: 'excluded_from_scope',
      });
      continue;
    }
    // Prefer the live, rename-stable id from the accessible set. Stored ids can
    // drift if the repo was deleted/recreated; the live id is authoritative.
    ids.push(accessibleId);
  }
  return ids;
}

export interface MintGitHubTokenOptions {
  /** The profile whose GitHub CLI policy limits this token. */
  profileId: string | null;
  /**
   * `read`: everything the App was granted, lowered to read and limited by the profile.
   * `write`: what the profile allows, refused when it allows no write.
   * `profile`: what the profile allows, whatever that is.
   */
  access: 'read' | 'write' | 'profile';
  /** Replace a cached token that would expire sooner than this. */
  minRemainingSeconds?: number;
  /** Re-checks that the caller may still act, right before each step that writes or mints. */
  assertCurrent?: () => Promise<void>;
}

/** Mint the token for a repository `authorizeWorkspaceGitHubRepository` just approved. */
export async function mintAuthorizedGitHubToken(
  grant: WorkspaceGitHubGrant,
  options: MintGitHubTokenOptions
): Promise<{ token: string; expiresAt: string }> {
  const { env, db, workspaceId, projectId, userId, externalInstallationId } = grant;

  // Lazy self-heal: projects created before the numeric repo id was captured have none.
  // Persist it so later scoping survives a rename; the verified id is used either way.
  let githubRepoId = grant.githubRepoId;
  if (!githubRepoId && projectId) {
    await options.assertCurrent?.();
    const backfill = await backfillProjectGithubRepoId(db, env, {
      projectId,
      repository: grant.repository,
      externalInstallationId,
    });
    githubRepoId = backfill.githubRepoId;
  }
  githubRepoId ||= grant.verifiedRepoId;

  let policy;
  try {
    policy = await resolveProfileGitHubTokenOptions(db, {
      profileId: options.profileId,
      projectId,
      userId,
      githubRepoId,
    });
  } catch (err) {
    if (err instanceof GitHubCliPolicyError) {
      throw refuse(
        'profile_policy_invalid',
        errors.forbidden('GitHub CLI policy prevents token minting')
      );
    }
    throw err;
  }
  const allowed = policy?.permissions;
  if (options.access === 'write' && allowed && !Object.values(allowed).includes('write')) {
    throw refuse(
      'profile_policy_no_write',
      errors.forbidden('GitHub CLI policy does not allow write access')
    );
  }

  // Additional Repository Access: same-installation repos selected in Project
  // Settings. Re-verified at this boundary; revoked/inaccessible entries are
  // dropped from the scope. Primary repo is always included implicitly.
  const additionalRepoIds = projectId
    ? await resolveAdditionalRepositoryIds({
        env,
        db,
        workspaceId,
        projectId,
        userId,
        externalInstallationId,
      })
    : [];
  const repositoryIds = [githubRepoId, ...additionalRepoIds.filter((id) => id !== githubRepoId)];
  const mint = async (permissions: Record<string, string> | undefined) => {
    await options.assertCurrent?.();
    return getInstallationToken(
      externalInstallationId,
      env,
      { ...(permissions ? { permissions } : {}), repositoryIds },
      options.minRemainingSeconds
    );
  };
  if (options.access !== 'read') return mint(allowed);

  const readPermissions = async (refresh: boolean) => {
    const permissions = readOnlyGitHubPermissions(
      await getInstallationPermissions(externalInstallationId, env, refresh),
      allowed
    );
    // Never send an empty list: a request that names no permission can mean all of them.
    if (Object.keys(permissions).length === 0) {
      throw refuse('github_refused', errors.forbidden('GitHub App has no readable permission'));
    }
    return permissions;
  };
  try {
    return await mint(await readPermissions(false));
  } catch (err) {
    // 422: the App lost a permission since the grant was cached. Ask again once with a fresh copy.
    if (!(err instanceof GitHubInstallationTokenError) || err.status !== 422) throw err;
    return mint(await readPermissions(true));
  }
}

/**
 * Authorize and mint for a running workspace, reading what both steps need. A chat opened without
 * a profile (`profileId` null) is limited by the workspace's, so it can never get more GitHub
 * access than the workspace's own credential helper gives it.
 */
export async function mintWorkspaceGitHubToken(
  env: Env,
  db: Db,
  input: { workspaceId: string } & MintGitHubTokenOptions
): Promise<{ token: string; expiresAt: string }> {
  const [row] = await db
    .select({
      projectId: schema.workspaces.projectId,
      userId: schema.workspaces.userId,
      installationId: schema.workspaces.installationId,
      agentProfileHint: schema.workspaces.agentProfileHint,
      repoProvider: schema.projects.repoProvider,
      repository: schema.projects.repository,
      githubRepoId: schema.projects.githubRepoId,
    })
    .from(schema.workspaces)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.workspaces.projectId))
    .where(eq(schema.workspaces.id, input.workspaceId))
    .limit(1);
  if (!row || (row.repoProvider || 'github') !== 'github') {
    throw refuse(
      'not_github_repository',
      errors.badRequest('This project’s repository is not on GitHub')
    );
  }
  const grant = await authorizeWorkspaceGitHubRepository({
    env,
    db,
    workspaceId: input.workspaceId,
    ...row,
  });
  return mintAuthorizedGitHubToken(grant, {
    ...input,
    profileId: input.profileId ?? row.agentProfileHint,
  });
}
