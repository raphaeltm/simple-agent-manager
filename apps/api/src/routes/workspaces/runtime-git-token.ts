import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { errors } from '../../middleware/error';
import { hasProjectCapability } from '../../middleware/project-auth';
import {
  createArtifactsRuntimeToken,
  resolveArtifactsBackend,
} from '../../services/artifacts/backend';
import { validInternalRemote } from '../../services/artifacts/internal-remote';
import {
  getProjectGitLabRepository,
  requireGitLabUserAccessTokenResultForOwner,
  verifyGitLabProjectAccess,
} from '../../services/gitlab';
import { boundArtifactsRepositoryHost } from '../../services/workspace-git-source';
import {
  authorizeWorkspaceGitHubRepository,
  mintAuthorizedGitHubToken,
} from '../../services/workspace-github-token';
import {
  assertWorkspaceAcceptsCallback,
  assertWorkspaceCallbackIdentityCurrent,
  verifyWorkspaceCallbackAuth,
  workspaceCallbackIdentityFields,
} from './_helpers';
import { callbackJsonWithJit } from './runtime-callback-response';
const runtimeRoutes = new Hono<{ Bindings: Env }>();
runtimeRoutes.post('/:id/git-token', async (c) => {
  const workspaceId = c.req.param('id');
  await verifyWorkspaceCallbackAuth(c, workspaceId);

  const db = drizzle(c.env.DATABASE, { schema });

  // Look up workspace → project to determine repo provider
  const workspaceRows = await db
    .select({
      ...workspaceCallbackIdentityFields,
      installationId: schema.workspaces.installationId,
      agentProfileHint: schema.workspaces.agentProfileHint,
    })
    .from(schema.workspaces)
    .leftJoin(schema.nodes, eq(schema.nodes.id, schema.workspaces.nodeId))
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);

  const workspace = await assertWorkspaceAcceptsCallback(
    c.env,
    workspaceRows[0],
    workspaceId,
    'git_token'
  );

  // Look up the project to check repoProvider
  let repoProvider = 'github';
  let internalGitUrl: string | null = null;
  let artifactsRepoId: string | null = null;
  let githubRepoId: number | null = null;
  let repositoryName: string | null = null;
  if (workspace.projectId) {
    const projectRows = await db
      .select({
        repoProvider: schema.projects.repoProvider,
        artifactsRepoId: schema.projects.artifactsRepoId,
        internalGitUrl: schema.projects.internalGitUrl,
        githubRepoId: schema.projects.githubRepoId,
        repository: schema.projects.repository,
      })
      .from(schema.projects)
      .where(eq(schema.projects.id, workspace.projectId))
      .limit(1);

    const project = projectRows[0];
    if (project) {
      repoProvider = project.repoProvider || 'github';
      artifactsRepoId = project.artifactsRepoId;
      internalGitUrl = project.internalGitUrl;
      githubRepoId = project.githubRepoId;
      repositoryName = project.repository;
    }
  }

  const target = c.req.query('target');
  const internal = target === 'internal';
  if (
    target !== undefined &&
    (!internal ||
      !workspace.projectId ||
      !['github', 'gitlab'].includes(repoProvider) ||
      !artifactsRepoId ||
      !internalGitUrl ||
      !validInternalRemote(internalGitUrl, artifactsRepoId) ||
      c.req.query('remote') !== internalGitUrl)
  ) {
    throw errors.forbidden('Invalid internal Git destination');
  }

  // An external project must pass its normal source authorization first.
  // Never send that provider's credential for a secondary destination.
  const artifactsCredential = async () => {
    // ─── Artifacts token ──────────────────────────────────────────────
    if (c.env.ARTIFACTS_ENABLED !== 'true') {
      throw errors.forbidden('Artifacts provider is not enabled');
    }
    const artifacts = resolveArtifactsBackend(c.env);
    if (!artifacts || !artifactsRepoId) {
      throw errors.internal('Artifacts binding or repo ID missing');
    }

    // Clamp the token TTL to a sane range: a negative/zero/NaN or excessively
    // large configured value must not mint a token that never expires (or expires
    // instantly). Default 1h; hard cap 24h.
    const rawTtl = Number.parseInt(c.env.ARTIFACTS_TOKEN_TTL_SECONDS || '', 10);
    const ttl = Number.isFinite(rawTtl) && rawTtl > 0 && rawTtl <= 86400 ? rawTtl : 3600;
    // Use requested scope or default to 'write' (agents need push access)
    const requestedScope = c.req.query('scope') === 'read' ? ('read' as const) : ('write' as const);
    const repo = await artifacts.get(artifactsRepoId);
    if (
      internal &&
      (!workspace.projectId ||
        !(await hasProjectCapability(db, workspace.projectId, workspace.userId, 'workspace:write')))
    ) {
      throw errors.forbidden('Internal Git requires project write access');
    }
    await assertWorkspaceCallbackIdentityCurrent(c.env, workspace, 'git_token');
    const tokenResult = await createArtifactsRuntimeToken(c.env, repo, requestedScope, ttl, {
      userId: workspace.userId,
      workspaceId: workspace.workspaceId,
      callbackGeneration: workspace.callbackGeneration ?? null,
    });

    // Strip ?expires= suffix from token for git credential use
    const tokenSecret = tokenResult.plaintext.split('?expires=')[0] || tokenResult.plaintext;

    // Prefer the stored project.repository as the clone URL: it is `created.remote`
    // captured at project creation and is exactly what the VM agent cloned, so its
    // host is guaranteed to match what git requests from the credential helper. The
    // Artifacts binding's `get().remote` has been observed to come back empty on
    // staging (unlike `create().remote`); when that happens an empty cloneUrl makes
    // the VM agent default the credential host to github.com, which then fails to
    // match the real Artifacts host and returns no credential (git fetch/push break).
    const cloneUrl = (internal ? internalGitUrl : repositoryName) || repo.remote || '';
    if (!repo.remote) {
      log.warn('workspace_git_token.artifacts_remote_empty', {
        workspaceId: workspace.workspaceId,
        projectId: workspace.projectId,
        artifactsRepoId,
        usedStoredRepository: !!repositoryName,
        action: 'fell_back_to_stored_repository',
      });
    }
    if (!cloneUrl) {
      log.error('workspace_git_token.artifacts_clone_url_missing', {
        workspaceId: workspace.workspaceId,
        projectId: workspace.projectId,
        artifactsRepoId,
        action: 'clone_url_empty',
      });
    }

    return callbackJsonWithJit(c, workspace, 'git_token', {
      ...(internal ? { provider: 'artifacts' } : {}),
      token: tokenSecret,
      expiresAt: tokenResult.expiresAt ?? tokenResult.expires_at,
      cloneUrl,
      // The VM agent's credential helper answers with username "x" only for Cloudflare Artifacts
      // hosts it knows by name. For a bound self-hosted host, name it here so a refresh presents
      // the same username the clone used. Cloudflare responses are unchanged.
      ...(boundArtifactsRepositoryHost(cloneUrl) ? { username: 'x' } : {}),
    });
  };
  if (repoProvider === 'artifacts') return artifactsCredential();

  if (repoProvider === 'gitlab') {
    if (!workspace.projectId) {
      throw errors.forbidden('GitLab workspace has no project');
    }
    const metadata = await getProjectGitLabRepository(db, workspace.projectId);
    if (!metadata) {
      throw errors.forbidden('GitLab repository metadata is missing');
    }
    if (metadata.userId !== workspace.userId) {
      // The stored GitLab repo binding belongs to a different user than the
      // workspace owner — vending the owner's OAuth token against another
      // user's binding would cross a tenant boundary. Fail closed.
      log.error('workspace_git_token.gitlab_user_mismatch', {
        workspaceId: workspace.workspaceId,
        projectId: workspace.projectId,
        workspaceUserId: workspace.userId,
        metadataUserId: metadata.userId,
        action: 'rejected',
      });
      throw errors.forbidden('GitLab repository is not linked for this workspace owner');
    }
    await assertWorkspaceCallbackIdentityCurrent(c.env, workspace, 'git_token');
    const tokenResult = await requireGitLabUserAccessTokenResultForOwner(
      c.env,
      workspace.userId,
      'workspace-git-token'
    );
    const verified = await verifyGitLabProjectAccess(
      c.env,
      tokenResult.accessToken,
      metadata.gitlabProjectId
    );
    if (
      verified.host !== metadata.host ||
      verified.gitlabProjectId !== metadata.gitlabProjectId ||
      verified.pathWithNamespace !== metadata.pathWithNamespace
    ) {
      throw errors.forbidden('GitLab repository access has changed; repository no longer matches');
    }

    if (internal) return artifactsCredential();
    return callbackJsonWithJit(c, workspace, 'git_token', {
      provider: 'gitlab',
      token: tokenResult.accessToken,
      expiresAt: tokenResult.accessTokenExpiresAt,
      cloneUrl: metadata.httpUrlToRepo,
      host: metadata.host,
      username: 'oauth2',
      repositoryPath: metadata.pathWithNamespace,
    });
  }

  // ─── GitHub token (existing flow) ──────────────────────────────────
  // The shared operation exec_with_secrets also mints through. This route serves the ambient
  // credential helper, so it uses the workspace's profile hint and whatever that profile allows.
  const grant = await authorizeWorkspaceGitHubRepository({
    env: c.env,
    db,
    workspaceId: workspace.workspaceId,
    projectId: workspace.projectId,
    userId: workspace.userId,
    installationId: workspace.installationId,
    repository: repositoryName,
    githubRepoId,
  });
  if (internal) return artifactsCredential();
  const token = await mintAuthorizedGitHubToken(grant, {
    profileId: workspace.agentProfileHint,
    access: 'profile',
    assertCurrent: async () => {
      await assertWorkspaceCallbackIdentityCurrent(c.env, workspace, 'git_token');
    },
  });
  return callbackJsonWithJit(c, workspace, 'git_token', {
    token: token.token,
    expiresAt: token.expiresAt,
  });
});

export { runtimeRoutes as gitTokenRoutes };
