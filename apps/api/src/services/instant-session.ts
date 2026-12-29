import { recordWorkStartIdeaLink } from '@simple-agent-manager/operations';
import type { AgentProfileRuntime, TaskAttachment, TaskMode } from '@simple-agent-manager/shared';
import {
  CHAT_CONTEXT_SUMMARY_SOURCE,
  DEFAULT_TASK_TITLE_MAX_LENGTH,
} from '@simple-agent-manager/shared';
import { eq } from 'drizzle-orm';
import { type drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { operationDeps } from '../operation-ports';
import { explicitRuntimeAdapterSnapshot } from './canonical-vm-allocation';
import { capacityPlacementSnapshotDbValues } from './capacity-placement-snapshot';
import { keepChatAttachments } from './chat-attachments';
import { continueInstantSessionLaunch } from './instant-session-launch';
import { signCurrentNodeCallbackToken } from './jwt';
import { type AgentSessionOverrides } from './node-agent';
import { createNodeRecord } from './nodes';
import * as projectDataService from './project-data';
import { truncateTitle } from './task-title';
import { requireVmAgentContainer } from './vm-agent-container';
import { ensureWorkspaceBranchOnRemote, logWorkspaceBranchResult } from './workspace-branch';
import { resolveWorkspaceGitSource } from './workspace-git-source';
export { continueInstantSessionLaunch } from './instant-session-launch';

type Db = ReturnType<typeof drizzle<typeof schema>>;

export interface LaunchInstantSessionInput {
  taskId: string;
  /** Session identity the task row already carries; omitted, the session gets a new one. */
  chatSessionId?: string | null;
  /** Server-reserved message identity for an accepted SAM dispatch. */
  initialMessageId?: string;
  /** Server-only admission fence, rechecked before allocation and physical launch. */
  assertLaunchAllowed?: () => Promise<void>;
  project: schema.Project;
  userId: string;
  initialPrompt: string;
  historicalContext?: string | null;
  displayMessage?: string | null;
  contextSummary?: string | null;
  agentType: string;
  agentProfileId?: string | null;
  skillId?: string | null;
  branch?: string | null;
  workspaceName?: string | null;
  taskMode?: TaskMode;
  attachments?: TaskAttachment[];
  overrides?: AgentSessionOverrides;
  /**
   * An already-validated open idea this session starts from. `acceptInstantSession`
   * records the session → idea link before it returns, which is before
   * `continueInstantSessionLaunch` gives the agent its first prompt. A failure here
   * fails acceptance: an unlinked chat working on an idea is invisible afterwards.
   */
  sourceIdeaId?: string | null;
}

export interface LaunchInstantSessionResult {
  taskId: string;
  runtime: AgentProfileRuntime;
  nodeId: string;
  workspaceId: string;
  projectId: string;
  chatSessionId: string;
  agentSessionId: string;
  acpSessionId: string;
  agentType: string;
  containerId: string;
  processId: string;
  workspaceUrl: string;
  timings: {
    totalDurationMs: number;
    preContainerDurationMs: number;
    containerLaunchDurationMs: number;
    /** @deprecated backward-compat alias for totalDurationMs; prefer totalDurationMs. */
    setupDurationMs: number;
    /** @deprecated backward-compat alias for containerLaunchDurationMs; prefer containerLaunchDurationMs. */
    installDurationMs: number;
    agentReadyDurationMs: number;
    workspaceCreateDurationMs: number;
    acpSessionCreateDurationMs: number;
    acpSessionStartDurationMs: number;
  };
}

export interface AcceptedInstantSession {
  taskId: string;
  runtime: AgentProfileRuntime;
  nodeId: string;
  workspaceId: string;
  projectId: string;
  chatSessionId: string;
  agentType: string;
  containerId: string;
  workspaceUrl: string;
  branch: string;
  workspaceName: string;
  workspaceDir: string;
  nodeCallbackToken: string;
  startedAt: number;
  gitSource: Awaited<ReturnType<typeof resolveWorkspaceGitSource>>;
}

function normalizeWorkspaceName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith('.git') ? value.slice(0, -4) : value;
}

function isRepositoryDirectoryChar(char: string): boolean {
  return /^[a-zA-Z0-9._-]$/.test(char);
}

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

function toSafeRepositoryDirectoryName(value: string): string {
  return trimDashes(
    [...value].map((char) => (isRepositoryDirectoryChar(char) ? char : '-')).join('')
  );
}

function lastNonEmptyPathSegment(value: string): string {
  const parts = value.split('/');
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const segment = parts[index];
    if (segment) {
      return segment;
    }
  }
  return '';
}

function getWorkspaceName(input: LaunchInstantSessionInput): string {
  const requested = input.workspaceName?.trim();
  if (requested) return requested;
  const source = input.displayMessage?.trim() || input.initialPrompt;
  return truncateTitle(source, DEFAULT_TASK_TITLE_MAX_LENGTH) || 'Instant Chat';
}

function repositoryDirectoryName(repository: string): string {
  let repo = repository.trim();
  if (!repo) return 'workspace';

  if (repo.includes('://')) {
    try {
      repo = new URL(repo).pathname;
    } catch {
      // Fall back to path splitting below.
    }
  }

  const rawName = stripGitSuffix(repo ? lastNonEmptyPathSegment(repo) : '').trim();
  const safeName = toSafeRepositoryDirectoryName(rawName);
  return safeName || 'workspace';
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 1 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function containerWorkspaceBaseDir(env: Env): string {
  const configured = stripTrailingSlashes(
    (env.CF_CONTAINER_WORKSPACE_BASE_DIR || env.SANDBOX_WORKSPACE_BASE_DIR)?.trim() ?? ''
  );
  return configured || '/workspaces';
}

function containerWorkspaceDir(env: Env, repository: string): string {
  const baseDir = containerWorkspaceBaseDir(env);
  const repoDir = repositoryDirectoryName(repository);
  return baseDir === '/' ? `/${repoDir}` : `${baseDir}/${repoDir}`;
}

export async function launchInstantSession(
  db: Db,
  env: Env,
  input: LaunchInstantSessionInput
): Promise<LaunchInstantSessionResult> {
  const accepted = await acceptInstantSession(db, env, input);
  return continueInstantSessionLaunch(db, env, input, accepted);
}

/**
 * Thrown when the checkout branch is confirmed absent from the remote and could
 * not be created. Provisioning stops here rather than launching a container that
 * is certain to fail its clone.
 */
export class InstantBranchUnavailableError extends Error {
  constructor(
    readonly branch: string,
    readonly reason: string
  ) {
    super(
      // JSON-quote the branch: it can be a caller-supplied string, and this
      // message reaches logs and MCP responses, so control characters must not
      // pass through raw.
      `Branch ${JSON.stringify(branch)} does not exist on the remote and could not be created: ` +
        `${reason}. Push the branch, or dispatch without an explicit branch to work on a new one.`
    );
    this.name = 'InstantBranchUnavailableError';
  }
}

async function ensureInstantCheckoutBranch(
  env: Env,
  input: LaunchInstantSessionInput,
  branch: string,
  defaultBranch: string
): Promise<void> {
  const result = await ensureWorkspaceBranchOnRemote(env, {
    projectId: input.project.id,
    repository: input.project.repository,
    repoProvider: input.project.repoProvider,
    installationId: input.project.installationId,
    userId: input.userId,
    branch,
    baseBranch: defaultBranch,
    ...(input.assertLaunchAllowed ? { beforeRemoteWrite: input.assertLaunchAllowed } : {}),
  });

  logWorkspaceBranchResult('instant_session.ensure_branch', result, {
    taskId: input.taskId,
    projectId: input.project.id,
    branch,
    defaultBranch,
  });

  // Only `missing` is positive evidence that the clone will fail. `unknown` and
  // `skipped` mean the check could not run, so we must not convert launches that
  // work today into hard failures.
  if (result.status === 'missing') {
    throw new InstantBranchUnavailableError(branch, result.reason);
  }
}

export async function acceptInstantSession(
  db: Db,
  env: Env,
  input: LaunchInstantSessionInput
): Promise<AcceptedInstantSession> {
  requireVmAgentContainer(env);

  const startedAt = Date.now();
  const defaultBranch = input.project.defaultBranch || 'main';
  const branch = input.branch?.trim() || defaultBranch;
  const workspaceName = getWorkspaceName(input);

  // The standalone agent clones with a bare `git clone --branch <branch>` and
  // has no base-branch fallback, so a branch that is not on the remote is a
  // guaranteed exit-128 failure — after a container has already been allocated.
  // MCP dispatch hands us a freshly generated `sam/<slug>-<suffix>` output
  // branch, which by definition has never been pushed. Create it up front (the
  // same guard the VM runtime has had since 2026-06-02) so the clone, the
  // snapshot-restore re-clone, and the eventual push all resolve the same ref.
  await ensureInstantCheckoutBranch(env, input, branch, defaultBranch);

  const gitSource = await resolveWorkspaceGitSource(db, input.project);
  const capacityPlacementSnapshot = explicitRuntimeAdapterSnapshot({
    runtime: 'cf-container',
    workloadRole: 'workspace',
    providerInstanceType: 'cf-container',
  });

  await input.assertLaunchAllowed?.();
  const node = await createNodeRecord(env, {
    userId: input.userId,
    credentialAttributionUserId: input.userId,
    credentialAttributionSource: 'platform',
    name: `${workspaceName} Node`,
    vmSize: 'standard-1',
    vmLocation: 'cf-container',
    cloudProvider: 'cloudflare',
    providerInstanceType: 'cf-container',
    heartbeatStaleAfterSeconds: env.NODE_HEARTBEAT_STALE_SECONDS
      ? Number.parseInt(env.NODE_HEARTBEAT_STALE_SECONDS, 10)
      : 180,
    runtime: 'cf-container',
    capacityPlacementSnapshot,
  });

  const nodeId = node.id;
  const workspaceId = ulid();
  const now = new Date().toISOString();
  await db.insert(schema.workspaces).values({
    id: workspaceId,
    nodeId,
    projectId: input.project.id,
    userId: input.userId,
    installationId: input.project.installationId ?? undefined,
    name: workspaceName,
    displayName: workspaceName,
    normalizedDisplayName: normalizeWorkspaceName(workspaceName),
    repository: input.project.repository,
    branch,
    status: 'creating',
    vmSize: 'standard-1',
    vmLocation: 'cf-container',
    ...capacityPlacementSnapshotDbValues(capacityPlacementSnapshot),
    workspaceProfile: 'lightweight',
    agentProfileHint: input.agentProfileId ?? null,
    creatingStartedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  const chatSessionId = await projectDataService.createSession(
    env,
    input.project.id,
    workspaceId,
    workspaceName,
    input.taskId,
    input.userId,
    input.chatSessionId ?? null
  );
  await db
    .update(schema.tasks)
    .set({ chatSessionId, workspaceId, autoProvisionedNodeId: nodeId, updatedAt: now })
    .where(eq(schema.tasks.id, input.taskId));
  if (input.contextSummary) {
    await projectDataService.persistMessage(
      env,
      input.project.id,
      chatSessionId,
      'system',
      input.contextSummary,
      { source: CHAT_CONTEXT_SUMMARY_SOURCE }
    );
  }
  // Kept for the life of the chat so the person can open them again, and before the message
  // exists so a card never reads a file that is not there yet. It never throws.
  await keepChatAttachments(env, {
    projectId: input.project.id,
    sessionId: chatSessionId,
    uploaderUserId: input.userId,
    attachments: input.attachments ?? [],
  });
  await projectDataService.persistMessage(
    env,
    input.project.id,
    chatSessionId,
    'user',
    input.displayMessage ?? input.initialPrompt,
    // The chat shows a card for each file from this, as it does for a follow-up's.
    input.attachments?.length ? { attachments: input.attachments } : null,
    ...(input.initialMessageId ? ([input.initialMessageId] as const) : ([] as const))
  );
  await db
    .update(schema.workspaces)
    .set({ chatSessionId, updatedAt: now })
    .where(eq(schema.workspaces.id, workspaceId));

  if (input.sourceIdeaId) {
    try {
      await recordWorkStartIdeaLink(operationDeps(env), input.project.id, {
        ideaId: input.sourceIdeaId,
        sessionId: chatSessionId,
        taskMode: input.taskMode ?? 'conversation',
      });
    } catch (error) {
      // Both callers mark the task failed when acceptance throws, and
      // `continueInstantSessionLaunch` never runs afterwards — so the chat session created a
      // few lines above would stay active with no agent that could ever attach to it. The VM
      // branch of `submitTaskImplementation` stops its session on the same failure; stopping
      // this one keeps the two runtimes alike rather than leaving a live, empty conversation.
      // Best-effort on purpose: the original failure is what the caller must see.
      await projectDataService.stopSession(env, input.project.id, chatSessionId).catch((e) => {
        log.error('instant_session.orphaned_session_stop_failed', {
          projectId: input.project.id,
          taskId: input.taskId,
          sessionId: chatSessionId,
          error: String(e),
        });
      });
      throw error;
    }
  }

  const containerId = node.id.toLowerCase();
  const nodeCallbackToken = await signCurrentNodeCallbackToken(node.id, env);
  const workspaceDir = containerWorkspaceDir(env, input.project.repository);

  return {
    taskId: input.taskId,
    runtime: 'cf-container',
    nodeId,
    workspaceId,
    projectId: input.project.id,
    chatSessionId,
    agentType: input.agentType,
    containerId,
    workspaceUrl: `https://ws-${workspaceId.toLowerCase()}.${env.BASE_DOMAIN}`,
    branch,
    workspaceName,
    workspaceDir,
    nodeCallbackToken,
    startedAt,
    gitSource,
  };
}
